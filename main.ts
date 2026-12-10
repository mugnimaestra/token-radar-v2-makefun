// Token Launch Radar v5 entrypoint (Node 22+, standard library only).
// Loads the unified 2-regime Huber-Ridge + farm-economics engine directly from dashboard/engine.js
// so the exact code audited in dossier.json produces /output/board.json and /output/data.js.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

const require = createRequire(import.meta.url);
const RadarEngine = require('./dashboard/engine.js');

const REPO_ROOT = fileURLToPath(new URL('.', import.meta.url));
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const DASHBOARD_CAPS = { max_files: 400, max_bytes: 4_194_304 };
const PLAIN_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

function readFlag(name: string, fallback: string): string {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1]!;
  const prefix = `--${name}=`;
  const hit = process.argv.find((arg) => arg.startsWith(prefix));
  return hit === undefined ? fallback : hit.slice(prefix.length);
}

function copyTree(fromDir: string, toDir: string): string[] {
  if (!existsSync(fromDir)) return [];
  mkdirSync(toDir, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(fromDir).sort()) {
    if (name.startsWith('.')) continue;
    const src = join(fromDir, name);
    const dst = join(toDir, name);
    const st = statSync(src);
    if (st.isDirectory()) {
      for (const child of copyTree(src, dst)) copied.push(`${name}/${child}`);
    } else if (st.isFile()) {
      copyFileSync(src, dst);
      copied.push(name);
    }
  }
  return copied;
}

function parseSnapshot(raw: string): {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: unknown[];
  watchlist: string[];
} {
  const doc = JSON.parse(raw);
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.protocols) || !Array.isArray(doc.watchlist)) {
    throw new Error('snapshot.json is missing protocols or watchlist arrays');
  }
  return doc;
}

const inputArg = readFlag('input', '/input');
const inputPath = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputPath)) {
  process.stderr.write(`token-radar-v5: missing snapshot at ${inputPath}\n`);
  process.exit(2);
}

const outputDir = readFlag('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');
const snapshot = parseSnapshot(readFileSync(inputPath, 'utf8'));

function validateBoard(board: Array<Record<string, unknown>>, snapshot: { protocols: Array<{ slug: string }>; watchlist: string[] }): string | null {
  if (!Array.isArray(board) || board.length < 100 || board.length > 4000) return `bad row count ${board?.length}`;
  const snapSlugs = new Set(snapshot.protocols.map((p) => p.slug));
  const seen = new Set<string>();
  let prev = Infinity;
  let allSame = true;
  for (let i = 0; i < board.length; i++) {
    const r = board[i]!;
    const slug = String(r.slug);
    if (!snapSlugs.has(slug) || seen.has(slug)) return `bad/dup slug ${slug}`;
    seen.add(slug);
    const val = r.implied_value_usd as number;
    if (r.rank !== i + 1 || !Number.isSafeInteger(val) || val < 1 || val > prev) return `rank/val fail ${slug}`;
    if (i > 0 && val !== board[0]!.implied_value_usd) allSame = false;
    prev = val;
    const steps = r.farm_steps as string[];
    if (!Array.isArray(steps) || steps.length < 3 || steps.length > 12) return `farm_steps count ${slug}`;
    for (const s of steps) {
      const n = String(s).trim().length;
      if (n < 20 || n > 600) return `farm_step len ${n} ${slug}`;
    }
  }
  if (allSame) return 'identical implied values';
  for (const w of snapshot.watchlist) if (!seen.has(w)) return `missing watchlist ${w}`;
  return null;
}

function buildRadarPayload(snapshot: {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Array<Record<string, unknown>>;
  watchlist: string[];
}) {
  const E = RadarEngine;
  const cfg = { ...E.DEFAULT_CFG };
  const asOf = snapshot.as_of;
  const parts = E.classifyUniverse(snapshot);
  const bySlug = (a: { slug: string }, b: { slug: string }) => (a.slug < b.slug ? -1 : 1);
  const byDate = (a: { listed_at: string; slug: string }, b: { listed_at: string; slug: string }) =>
    a.listed_at < b.listed_at ? -1 : a.listed_at > b.listed_at ? 1 : bySlug(a, b);
  const byTvl = (a: { tvl_usd: number; slug: string }, b: { tvl_usd: number; slug: string }) =>
    b.tvl_usd - a.tvl_usd || bySlug(a, b);

  const liveClean = parts.live
    .filter((p: { mcap_usd: number | null; tvl_usd: number }) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && E.exclusionReason(p) === null)
    .sort(bySlug);
  const cleanAll = parts.live.filter((p: unknown) => E.exclusionReason(p) === null).concat(parts.watchlist, parts.early, parts.quarantine);
  const cleanDated = cleanAll.filter((p: { listed_at: string | null }) => p.listed_at !== null);
  const medAge = Math.round(E.median(cleanDated.map((p: { listed_at: string }) => E.ageDays(asOf, p.listed_at))));
  const vCols = ['1', 'tvl', 'g7', 'age', 'ch', 'flow'];
  const oCols = ['1', 'age_log', 'age_lin', 'cat', 'tvl', 'g7'];

  const vW: number[] = E.fitStdHuberRidge(
    liveClean.map((p: unknown) => E.valueFeatures(p, asOf, medAge, vCols)),
    liveClean.map((p: { mcap_usd: number }) => Math.log10(p.mcap_usd)),
    cfg.huber_delta,
    cfg.value_l2,
  );
  const cm = E.buildCategoryOddsMap(cleanDated, cfg.odds_cat_k);
  const oW: number[] = E.fitLogisticRidge(
    cleanDated.map((p: unknown) => E.oddsFeatures(p, asOf, medAge, cm, oCols)),
    cleanDated.map((p: unknown) => (E.hasTokenRecord(p) ? 1 : 0)),
    cfg.odds_l2,
  );

  const stAll = liveClean.map((p: { mcap_usd: number }) => Math.abs(Math.log10(p.mcap_usd) - E.starterLog10(p, asOf)));
  const dL = liveClean.filter((p: { listed_at: string | null }) => p.listed_at !== null).sort(byDate);
  const stWf = dL.slice(Math.floor(dL.length * 0.7)).map((p: { mcap_usd: number }) => Math.abs(Math.log10(p.mcap_usd) - E.starterLog10(p, asOf)));

  const valAbl = [
    { label: 'Starter Linear (0.25x TVL)', kept: false, note: 'House baseline', cv: E.evalErrs(stAll), wf: E.evalErrs(stWf) },
    E.evaluateValueCandidate(liveClean, asOf, medAge, 'Huber Size Curve (log TVL)', ['1', 'tvl'], 0, 0.45, 0, false, 'Sub-linear TVL fit', false),
    E.evaluateValueCandidate(liveClean, asOf, medAge, 'Huber-Ridge 4F (No Regime)', ['1', 'tvl', 'g7', 'age', 'ch'], 0, 0.45, 8.0, false, 'Previous v4 model', false),
    E.evaluateValueCandidate(liveClean, asOf, medAge, 'Std Huber-Ridge + Flow Regime', vCols, 0, cfg.huber_delta, cfg.value_l2, true, 'Selected: sub-3x 5F & WF', true),
  ];

  const evaluateOddsCandidate = (
    cleanSet: Array<Record<string, unknown>>,
    label: string,
    cols: string[],
    kept: boolean,
    note: string,
  ) => {
    const ord = cleanSet.slice().sort((a, b) => ((E.hasTokenRecord(a) ? 1 : 0) - (E.hasTokenRecord(b) ? 1 : 0)) || bySlug(a as { slug: string }, b as { slug: string }));
    const folds: Array<Array<Record<string, unknown>>> = [[], [], [], [], []];
    ord.forEach((p, i) => folds[i % 5]!.push(p));
    const runSplit = (tr: Array<Record<string, unknown>>, te: Array<Record<string, unknown>>) => {
      const m = E.buildCategoryOddsMap(tr, cfg.odds_cat_k);
      const w = E.fitLogisticRidge(tr.map((p) => E.oddsFeatures(p, asOf, medAge, m, cols)), tr.map((p) => (E.hasTokenRecord(p) ? 1 : 0)), cfg.odds_l2);
      return { yt: te.map((p) => (E.hasTokenRecord(p) ? 1 : 0)), yp: te.map((p) => E.sigmoid(E.dot(w, E.oddsFeatures(p, asOf, medAge, m, cols)))) };
    };
    const cvY: number[] = [], cvP: number[] = [];
    for (let f = 0; f < 5; f++) {
      const r = runSplit(folds.flatMap((a, j) => (j === f ? [] : a)), folds[f]!);
      cvY.push(...r.yt);
      cvP.push(...r.yp);
    }
    const byDt = cleanSet.slice().sort(byDate as (a: Record<string, unknown>, b: Record<string, unknown>) => number);
    const sp = Math.floor(byDt.length * 0.7);
    const wf = runSplit(byDt.slice(0, sp), byDt.slice(sp));
    return { label, kept, note, cv_auc: +E.calcRocAuc(cvY, cvP).toFixed(3), cv_brier: +E.calcBrier(cvY, cvP).toFixed(3), wf_auc: +E.calcRocAuc(wf.yt, wf.yp).toFixed(3), wf_brier: +E.calcBrier(wf.yt, wf.yp).toFixed(3) };
  };

  const oddsAbl = [
    evaluateOddsCandidate(cleanDated, 'Tenure Only (log + linear)', ['1', 'age_log', 'age_lin'], false, 'Weak WF separation'),
    evaluateOddsCandidate(cleanDated, 'Category EB Only', ['1', 'cat'], false, 'Misses tenure curve'),
    evaluateOddsCandidate(cleanDated, 'Tenure + Category EB + TVL', ['1', 'age_log', 'age_lin', 'cat', 'tvl'], false, 'Strong core trio'),
    evaluateOddsCandidate(cleanDated, 'Full Odds (Tenure+Cat+TVL+7d)', oCols, true, 'Selected: best AUC/Brier'),
  ];
  const p80 = valAbl[3].cv.p80_log10;

  const scoreOne = (p: Record<string, unknown>, tier: 'watchlist' | 'early') => {
    const vf = E.valueFeatures(p, asOf, medAge, vCols);
    const cond = Math.max(1, Math.round(10 ** E.dot(vW, vf)));
    const odds = +E.sigmoid(E.dot(oW, E.oddsFeatures(p, asOf, medAge, cm, oCols))).toFixed(4);
    const ev = Math.max(1, Math.round(cond * (odds ** cfg.odds_weight)));
    return {
      slug: p.slug, name: p.name, tier, category: p.category, regime: E.isFlowCategory(p.category) ? 'FLOW' : 'TVL',
      chains: (p.chains as string[]).slice(), tvl_usd: p.tvl_usd, change_7d: p.change_7d, mcap_usd: p.mcap_usd,
      listed_at: p.listed_at, gecko_id: p.gecko_id, symbol: p.symbol, age_days: E.ageDays(asOf, p.listed_at),
      size_base_usd: Math.max(1, Math.round(10 ** (vW[0]! + vW[1]! * vf[1]))),
      g7_mult: +(10 ** (vW[2]! * vf[2])).toFixed(3),
      age_mult: +(10 ** (vW[3]! * vf[3])).toFixed(3),
      ch_mult: +(10 ** (vW[4]! * vf[4])).toFixed(3),
      flow_mult: +(10 ** (vW[5]! * vf[5])).toFixed(3),
      conditional_value_usd: cond, token_odds: odds, implied_value_usd: ev, vf,
      p10_value_usd: 1, p90_value_usd: 2, rank_lo: 1, rank_hi: 1,
    };
  };

  const scored = parts.watchlist.map((p: Record<string, unknown>) => scoreOne(p, 'watchlist'))
    .concat(parts.early.map((p: Record<string, unknown>) => scoreOne(p, 'early')));
  scored.sort((a: { implied_value_usd: number; tvl_usd: number; slug: string }, b: { implied_value_usd: number; tvl_usd: number; slug: string }) =>
    b.implied_value_usd - a.implied_value_usd || byTvl(a, b));

  // Deterministic 80-draw bootstrap across clean live peers
  const rng = E.mulberry32(cfg.bootstrap_seed);
  const Xa = liveClean.map((p: unknown) => E.valueFeatures(p, asOf, medAge, vCols));
  const ya = liveClean.map((p: { mcap_usd: number }) => Math.log10(p.mcap_usd));
  const valSamples: number[][] = scored.map(() => []);
  const rankSamples: number[][] = scored.map(() => []);
  for (let d = 0; d < cfg.bootstrap_draws; d++) {
    const Xb = [], yb = [];
    for (let i = 0; i < liveClean.length; i++) { const k = Math.floor(rng() * liveClean.length); Xb.push(Xa[k]); yb.push(ya[k]); }
    const wb = E.fitStdHuberRidge(Xb, yb, cfg.huber_delta, cfg.value_l2, 20);
    const draw = scored.map((r: { vf: number[]; token_odds: number; tvl_usd: number; slug: string }, idx: number) => {
      const ev = Math.max(1, Math.round((10 ** E.dot(wb, r.vf)) * (r.token_odds ** cfg.odds_weight)));
      valSamples[idx]!.push(ev);
      return { idx, ev, tvl: r.tvl_usd, slug: r.slug };
    });
    draw.sort((a: { ev: number; tvl: number; slug: string }, b: { ev: number; tvl: number; slug: string }) => b.ev - a.ev || b.tvl - a.tvl || bySlug(a, b));
    draw.forEach((item: { idx: number }, r: number) => rankSamples[item.idx]!.push(r + 1));
  }
  const spread = Math.min(0.45, p80 * 0.55);
  scored.forEach((r: { implied_value_usd: number; p10_value_usd: number; p90_value_usd: number; rank_lo: number; rank_hi: number }, i: number) => {
    const vs = valSamples[i]!.sort((a, b) => a - b), rs = rankSamples[i]!.sort((a, b) => a - b);
    r.p10_value_usd = Math.max(1, Math.round(Math.min(E.quantile(vs, 0.1), r.implied_value_usd / (10 ** spread))));
    r.p90_value_usd = Math.max(r.p10_value_usd + 1, Math.round(Math.max(E.quantile(vs, 0.9), r.implied_value_usd * (10 ** spread))));
    r.rank_lo = Math.round(E.quantile(rs, 0.1));
    r.rank_hi = Math.round(E.quantile(rs, 0.9));
  });

  const board: Array<Record<string, unknown>> = [];
  const rows: Array<Record<string, unknown>> = [];
  let farmN = 0, watchN = 0, totEv = 0, totTvl = 0;
  scored.forEach((r: Record<string, unknown>, i: number) => {
    const rank = i + 1;
    const farm = E.buildFarmPlan(r, r.implied_value_usd, r.conditional_value_usd, r.token_odds, cfg);
    if (farm.verdict === 'FARM') farmN++;
    else if (farm.verdict === 'WATCH') watchN++;
    totEv += r.implied_value_usd as number;
    totTvl += r.tvl_usd as number;
    const { vf: _vf, ...cleanR } = r;
    board.push({ rank, ...cleanR, token_status: 'pre-token', farm_verdict: farm.verdict, farm_net_per_hour: farm.net_per_hour, farm_steps: farm.steps.map((s: { text: string }) => s.text) });
    const { steps: _st, ...fb } = farm;
    rows.push({ rank, ...cleanR, farm: fb });
  });

  const calPeers = liveClean.map((p: Record<string, unknown>) => ({
    slug: p.slug, name: p.name, category: p.category, regime: E.isFlowCategory(p.category) ? 'FLOW' : 'TVL',
    chains: p.chains, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd, change_7d: p.change_7d, listed_at: p.listed_at,
    age_days: E.ageDays(asOf, p.listed_at), ratio: +((p.mcap_usd as number) / (p.tvl_usd as number)).toFixed(4),
  }));
  const liveRows = parts.live
    .map((p: Record<string, unknown>) => ({
      slug: p.slug, name: p.name, category: p.category, chains: p.chains, tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd, symbol: p.symbol, change_7d: p.change_7d, listed_at: p.listed_at,
      in_cal: (p.mcap_usd as number | null) !== null && (p.mcap_usd as number) > 0 && E.exclusionReason(p) === null,
    }))
    .sort((a: { mcap_usd: number | null; tvl_usd: number; slug: string }, b: { mcap_usd: number | null; tvl_usd: number; slug: string }) =>
      (b.mcap_usd || 0) - (a.mcap_usd || 0) || byTvl(a, b));
  const quarRows = parts.quarantine
    .map((p: Record<string, unknown>) => ({ slug: p.slug, name: p.name, category: p.category, chains: p.chains, tvl_usd: p.tvl_usd, change_7d: p.change_7d, listed_at: p.listed_at, reason: p.quarantine_reason }))
    .sort(byTvl);
  const exclRows = parts.excluded
    .map((p: Record<string, unknown>) => ({ slug: p.slug, name: p.name, category: p.category, chains: p.chains, tvl_usd: p.tvl_usd, change_7d: p.change_7d, reason: p.exclusion_reason }))
    .sort(byTvl);
  const catSummary = Object.entries(cm.rates as Record<string, { pos: number; total: number; shrunk_rate: number }>)
    .filter(([, v]) => v.total >= 8)
    .map(([category, v]) => ({ category, pos: v.pos, total: v.total, shrunk_rate: +(v.shrunk_rate * 100).toFixed(1) }))
    .sort((a, b) => b.shrunk_rate - a.shrunk_rate || b.total - a.total);

  return {
    board,
    radar: {
      as_of: asOf, source: snapshot.source, floor_usd: snapshot.floor_usd, model_version: E.MODEL_VERSION, cfg, med_age_days: medAge,
      value_weights: vW.map((w) => +w.toFixed(6)), odds_weights: oW.map((w) => +w.toFixed(6)), cat_odds_summary: catSummary,
      validation: { value: valAbl, odds: oddsAbl, p80_log10: p80 },
      counts: { total: snapshot.protocols.length, watchlist: parts.watchlist.length, early: parts.early.length, ranked: rows.length, quarantine: quarRows.length, live: liveRows.length, live_cal: calPeers.length, excluded: exclRows.length, farm: farmN, watch: watchN, skip: rows.length - farmN - watchN },
      totals: { implied_usd: totEv, tvl_usd: totTvl }, cal_peers: calPeers, rows, quarantine: quarRows, live: liveRows, excluded: exclRows,
    },
  };
}

const { board, radar } = buildRadarPayload(snapshot as {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Array<Record<string, unknown>>;
  watchlist: string[];
});

const boardErr = validateBoard(board, snapshot as { protocols: Array<{ slug: string }>; watchlist: string[] });
if (boardErr !== null) {
  process.stderr.write(`token-radar-v5: board validation failed: ${boardErr}\n`);
  process.exit(1);
}

const integrity = RadarEngine.verifyIntegrity(radar);
if (!integrity.ok) {
  process.stderr.write(`token-radar-v5: live integrity verification failed: ${JSON.stringify(integrity)}\n`);
  process.exit(1);
}

mkdirSync(outputDir, { recursive: true });
writeFileSync(join(outputDir, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(outputDir, 'data.js'), `window.RADAR_DATA = ${JSON.stringify(radar)};\n`);

const dashFiles = copyTree(join(REPO_ROOT, 'dashboard'), join(outputDir, 'dashboard'));
const shotFiles = copyTree(join(REPO_ROOT, 'screenshots'), join(outputDir, 'screenshots'));

if (shotFiles.length < 3 || shotFiles.length > 4) {
  process.stderr.write(`token-radar-v5: screenshots/ has ${shotFiles.length} image(s); gate requires 3..4\n`);
  process.exit(1);
}
for (const name of shotFiles) {
  if (!PLAIN_NAME.test(name)) {
    process.stderr.write(`token-radar-v5: invalid screenshot filename ${name}\n`);
    process.exit(1);
  }
}
const dossier = buildDossier(outputDir, {
  text_max_bytes: TEXT_MAX_BYTES,
  screenshots: SCREENSHOT_CAPS,
  dashboard: DASHBOARD_CAPS,
});
writeFileSync(join(outputDir, 'dossier.json'), dossier);
process.stdout.write(
  `token-radar-v5: ${radar.counts.total} protocols -> ${radar.counts.ranked} ranked (${radar.counts.watchlist} WL, ${radar.counts.early} early), ${radar.counts.quarantine} quarantined, ${radar.counts.live} live, ${radar.counts.excluded} excluded\n` +
    `token-radar-v5: wrote board.json, data.js, dashboard (${dashFiles.length} files), screenshots (${shotFiles.length}), dossier.json (${dossier.byteLength} bytes)\n`,
);
