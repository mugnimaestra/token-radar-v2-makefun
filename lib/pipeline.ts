// Offline build pipeline for Token Launch Radar v2.
// Imports all core modeling and farm-economics math from dashboard/engine.js so the
// exact functions audited in dossier.json drive board.json and data.js.

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const E = require('../dashboard/engine.js');

export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

function calcRocAuc(yTrue: number[], yProb: number[]): number {
  const pairs = yProb.map((p, i) => [p, yTrue[i]] as [number, number]).sort((a, b) => a[0] - b[0]);
  const nPos = yTrue.reduce((a, y) => a + (y === 1 ? 1 : 0), 0);
  const nNeg = yTrue.length - nPos;
  if (!nPos || !nNeg) return 0.5;
  let rs = 0;
  for (let i = 0; i < pairs.length;) {
    let j = i;
    while (j < pairs.length && pairs[j]![0] === pairs[i]![0]) j++;
    const avg = (i + 1 + j) / 2;
    for (let k = i; k < j; k++) if (pairs[k]![1] === 1) rs += avg;
    i = j;
  }
  return (rs - (nPos * (nPos + 1)) / 2) / (nPos * nNeg);
}

function calcBrier(yt: number[], yp: number[]): number {
  return yt.reduce((s, y, i) => s + (y - yp[i]!) ** 2, 0) / Math.max(1, yt.length);
}

function starterBaselineLog10(p: SnapshotProtocol, asOf: string): number {
  const gm = 1 + (E.clamp(p.change_7d === null ? 0 : p.change_7d, -60, 120) / 100) * 0.5;
  const a = E.ageDays(asOf, p.listed_at);
  const mm = 0.6 + (Math.min(a === null ? 365 : a, 1095) / 1095) * 0.4;
  return Math.log10(Math.max(1, p.tvl_usd * 0.25 * gm * mm));
}

function evalErrorStats(errs: number[]) {
  const s = errs.slice().sort((a, b) => a - b);
  const mean = errs.reduce((a, b) => a + b, 0) / Math.max(1, errs.length);
  return {
    med_x: Number((10 ** E.quantile(s, 0.5)).toFixed(2)),
    geom_x: Number((10 ** mean).toFixed(2)),
    within_3x: Number(((errs.filter((e) => 10 ** e <= 3).length / Math.max(1, errs.length)) * 100).toFixed(1)),
    p80_log10: Number(E.quantile(s, 0.8).toFixed(3)),
  };
}

function evaluateValueCandidate(
  liveClean: SnapshotProtocol[],
  asOf: string,
  medAgeDays: number,
  label: string,
  cols: string[],
  catK: number,
  delta: number,
  l2: number,
  kept: boolean,
  note: string,
) {
  const ord = liveClean.slice().sort((a, b) => ((a.mcap_usd || 0) - (b.mcap_usd || 0)) || (a.slug < b.slug ? -1 : 1));
  const folds: SnapshotProtocol[][] = [[], [], [], [], []];
  ord.forEach((p, i) => folds[i % 5]!.push(p));

  const runSplit = (tr: SnapshotProtocol[], te: SnapshotProtocol[]): number[] => {
    const Xtr = tr.map((p) => E.valueFeatures(p, asOf, medAgeDays, cols));
    const ytr = tr.map((p) => Math.log10(p.mcap_usd!));
    const w = E.fitHuberRidge(Xtr, ytr, delta, l2);
    const catAdj: Record<string, number> = {};
    if (catK > 0) {
      const byC: Record<string, number[]> = {};
      tr.forEach((p, i) => {
        const c = p.category || 'Other';
        (byC[c] = byC[c] || []).push(ytr[i]! - E.dot(w, Xtr[i]!));
      });
      for (const [c, rs] of Object.entries(byC)) catAdj[c] = (rs.length / (rs.length + catK)) * E.median(rs);
    }
    return te.map((p) =>
      Math.abs(Math.log10(p.mcap_usd!) - (E.dot(w, E.valueFeatures(p, asOf, medAgeDays, cols)) + (catAdj[p.category || 'Other'] || 0))),
    );
  };

  const cvErrs: number[] = [];
  for (let f = 0; f < 5; f++) cvErrs.push(...runSplit(folds.flatMap((arr, j) => (j === f ? [] : arr)), folds[f]!));
  const dated = liveClean
    .filter((p) => p.listed_at !== null)
    .sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : a.slug < b.slug ? -1 : 1));
  const sp = Math.floor(dated.length * 0.7);
  return { label, kept, note, cv: evalErrorStats(cvErrs), wf: evalErrorStats(runSplit(dated.slice(0, sp), dated.slice(sp))) };
}

function evaluateOddsCandidate(
  cleanDated: SnapshotProtocol[],
  asOf: string,
  medAgeDays: number,
  label: string,
  cols: string[],
  catK: number,
  l2: number,
  kept: boolean,
  note: string,
) {
  const ord = cleanDated
    .slice()
    .sort((a, b) => ((E.hasTokenRecord(a) ? 1 : 0) - (E.hasTokenRecord(b) ? 1 : 0)) || (a.slug < b.slug ? -1 : 1));
  const folds: SnapshotProtocol[][] = [[], [], [], [], []];
  ord.forEach((p, i) => folds[i % 5]!.push(p));

  const runSplit = (tr: SnapshotProtocol[], te: SnapshotProtocol[]) => {
    const cm = E.buildCategoryOddsMap(tr, catK);
    const w = E.fitLogisticRidge(
      tr.map((p) => E.oddsFeatures(p, asOf, medAgeDays, cm, cols)),
      tr.map((p) => (E.hasTokenRecord(p) ? 1 : 0)),
      l2,
    );
    return {
      yt: te.map((p) => (E.hasTokenRecord(p) ? 1 : 0)),
      yp: te.map((p) => E.sigmoid(E.dot(w, E.oddsFeatures(p, asOf, medAgeDays, cm, cols)))),
    };
  };

  const cvYt: number[] = [], cvYp: number[] = [];
  for (let f = 0; f < 5; f++) {
    const r = runSplit(folds.flatMap((arr, j) => (j === f ? [] : arr)), folds[f]!);
    cvYt.push(...r.yt);
    cvYp.push(...r.yp);
  }
  const byDate = cleanDated
    .slice()
    .sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : a.slug < b.slug ? -1 : 1));
  const sp = Math.floor(byDate.length * 0.7);
  const wf = runSplit(byDate.slice(0, sp), byDate.slice(sp));
  return {
    label, kept, note,
    cv_auc: Number(calcRocAuc(cvYt, cvYp).toFixed(3)),
    cv_brier: Number(calcBrier(cvYt, cvYp).toFixed(3)),
    wf_auc: Number(calcRocAuc(wf.yt, wf.yp).toFixed(3)),
    wf_brier: Number(calcBrier(wf.yt, wf.yp).toFixed(3)),
  };
}

export function buildRadar(snapshot: Snapshot) {
  const cfg = { ...E.DEFAULT_CFG };
  const asOf = snapshot.as_of;
  const parts = E.classifyUniverse(snapshot);
  const liveClean: SnapshotProtocol[] = parts.live
    .filter((p: SnapshotProtocol) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && E.exclusionReason(p) === null)
    .sort((a: SnapshotProtocol, b: SnapshotProtocol) => (a.slug < b.slug ? -1 : 1));
  const cleanAll: SnapshotProtocol[] = parts.live
    .filter((p: SnapshotProtocol) => E.exclusionReason(p) === null)
    .concat(parts.watchlist, parts.early, parts.quarantine);
  const cleanDated = cleanAll.filter((p) => p.listed_at !== null);
  const medAgeDays = Math.round(E.median(cleanDated.map((p) => E.ageDays(asOf, p.listed_at))));

  const valueCols = ['1', 'tvl', 'g7', 'age', 'ch'];
  const oddsCols = ['1', 'age', 'cat', 'tvl', 'g7'];
  const valueWeights: number[] = E.fitHuberRidge(
    liveClean.map((p) => E.valueFeatures(p, asOf, medAgeDays, valueCols)),
    liveClean.map((p) => Math.log10(p.mcap_usd!)),
    cfg.huber_delta,
    cfg.value_l2,
  );
  const catMap = E.buildCategoryOddsMap(cleanDated, cfg.odds_cat_k);
  const oddsWeights: number[] = E.fitLogisticRidge(
    cleanDated.map((p) => E.oddsFeatures(p, asOf, medAgeDays, catMap, oddsCols)),
    cleanDated.map((p) => (E.hasTokenRecord(p) ? 1 : 0)),
    cfg.odds_l2,
  );

  const stAll = liveClean.map((p) => Math.abs(Math.log10(p.mcap_usd!) - starterBaselineLog10(p, asOf)));
  const datedLive = liveClean
    .filter((p) => p.listed_at !== null)
    .sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : a.slug < b.slug ? -1 : 1));
  const stWf = datedLive.slice(Math.floor(datedLive.length * 0.7)).map((p) => Math.abs(Math.log10(p.mcap_usd!) - starterBaselineLog10(p, asOf)));

  const valueAblation = [
    { label: 'Starter Linear (0.25x TVL)', kept: false, note: 'House baseline', cv: evalErrorStats(stAll), wf: evalErrorStats(stWf) },
    evaluateValueCandidate(liveClean, asOf, medAgeDays, 'Huber Size Curve (log TVL)', ['1', 'tvl'], 0, cfg.huber_delta, 0, true, 'Sub-linear TVL fit'),
    evaluateValueCandidate(liveClean, asOf, medAgeDays, 'Huber TVL + Category Shrunk', ['1', 'tvl'], 10, cfg.huber_delta, 0, false, 'Rejected: hurts 5F-CV'),
    evaluateValueCandidate(liveClean, asOf, medAgeDays, 'Huber-Ridge (TVL+7d+Age+Ch)', valueCols, 0, cfg.huber_delta, cfg.value_l2, true, 'Selected: best 5F & WF'),
  ];
  const oddsAblation = [
    evaluateOddsCandidate(cleanDated, asOf, medAgeDays, 'Age Only', ['1', 'age'], cfg.odds_cat_k, cfg.odds_l2, false, 'Weak WF separation'),
    evaluateOddsCandidate(cleanDated, asOf, medAgeDays, 'Category EB Only', ['1', 'cat'], cfg.odds_cat_k, cfg.odds_l2, false, 'Misses tenure curve'),
    evaluateOddsCandidate(cleanDated, asOf, medAgeDays, 'Age + Category EB + TVL', ['1', 'age', 'cat', 'tvl'], cfg.odds_cat_k, cfg.odds_l2, false, 'Strong core trio'),
    evaluateOddsCandidate(cleanDated, asOf, medAgeDays, 'Full Odds (Age+Cat+TVL+7d)', oddsCols, cfg.odds_cat_k, cfg.odds_l2, true, 'Selected: best AUC/Brier'),
  ];
  const p80LogErr = valueAblation[3]!.cv.p80_log10;

  const scoreOne = (p: SnapshotProtocol, tier: 'watchlist' | 'early') => {
    const vf = E.valueFeatures(p, asOf, medAgeDays, valueCols);
    const condUsd = Math.max(1, Math.round(10 ** E.dot(valueWeights, vf)));
    const tokenOdds = Number(E.sigmoid(E.dot(oddsWeights, E.oddsFeatures(p, asOf, medAgeDays, catMap, oddsCols))).toFixed(4));
    const impliedUsd = Math.max(1, Math.round(condUsd * (tokenOdds ** cfg.odds_weight)));
    return {
      slug: p.slug, name: p.name, tier, category: p.category, chains: p.chains.slice(),
      tvl_usd: p.tvl_usd, change_7d: p.change_7d, mcap_usd: p.mcap_usd, listed_at: p.listed_at,
      gecko_id: p.gecko_id, symbol: p.symbol, age_days: E.ageDays(asOf, p.listed_at),
      size_base_usd: Math.max(1, Math.round(10 ** (valueWeights[0]! + valueWeights[1]! * vf[1]!))),
      g7_mult: Number((10 ** (valueWeights[2]! * vf[2]!)).toFixed(3)),
      age_mult: Number((10 ** (valueWeights[3]! * vf[3]!)).toFixed(3)),
      ch_mult: Number((10 ** (valueWeights[4]! * vf[4]!)).toFixed(3)),
      conditional_value_usd: condUsd, token_odds: tokenOdds, implied_value_usd: impliedUsd, vf,
      p10_value_usd: 1, p90_value_usd: 2, rank_lo: 1, rank_hi: 1,
    };
  };

  const scored = parts.watchlist.map((p: SnapshotProtocol) => scoreOne(p, 'watchlist'))
    .concat(parts.early.map((p: SnapshotProtocol) => scoreOne(p, 'early')));
  scored.sort((a: { implied_value_usd: number; tvl_usd: number; slug: string }, b: { implied_value_usd: number; tvl_usd: number; slug: string }) =>
    b.implied_value_usd - a.implied_value_usd || b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1));

  // Deterministic seeded bootstrap across clean live peers
  const rng = E.mulberry32(cfg.bootstrap_seed);
  const Xall = liveClean.map((p) => E.valueFeatures(p, asOf, medAgeDays, valueCols));
  const yall = liveClean.map((p) => Math.log10(p.mcap_usd!));
  const valS: number[][] = scored.map(() => []);
  const rankS: number[][] = scored.map(() => []);

  for (let d = 0; d < cfg.bootstrap_draws; d++) {
    const Xb = [], yb = [];
    for (let i = 0; i < liveClean.length; i++) {
      const idx = Math.floor(rng() * liveClean.length);
      Xb.push(Xall[idx]);
      yb.push(yall[idx]);
    }
    const wb = E.fitHuberRidge(Xb, yb, cfg.huber_delta, cfg.value_l2, 20);
    const drawEv = scored.map((row: { vf: number[]; token_odds: number; tvl_usd: number; slug: string }, idx: number) => {
      const ev = Math.max(1, Math.round((10 ** E.dot(wb, row.vf)) * (row.token_odds ** cfg.odds_weight)));
      valS[idx]!.push(ev);
      return { idx, ev, tvl: row.tvl_usd, slug: row.slug };
    });
    drawEv.sort((a: { ev: number; tvl: number; slug: string }, b: { ev: number; tvl: number; slug: string }) =>
      b.ev - a.ev || b.tvl - a.tvl || (a.slug < b.slug ? -1 : 1));
    drawEv.forEach((item: { idx: number }, r: number) => rankS[item.idx]!.push(r + 1));
  }

  const spread = Math.min(0.45, p80LogErr * 0.55);
  scored.forEach((row: { implied_value_usd: number; p10_value_usd: number; p90_value_usd: number; rank_lo: number; rank_hi: number }, i: number) => {
    const vs = valS[i]!.sort((a, b) => a - b);
    const rs = rankS[i]!.sort((a, b) => a - b);
    row.p10_value_usd = Math.max(1, Math.round(Math.min(E.quantile(vs, 0.1), row.implied_value_usd / (10 ** spread))));
    row.p90_value_usd = Math.max(row.p10_value_usd + 1, Math.round(Math.max(E.quantile(vs, 0.9), row.implied_value_usd * (10 ** spread))));
    row.rank_lo = Math.round(E.quantile(rs, 0.1));
    row.rank_hi = Math.round(E.quantile(rs, 0.9));
  });

  const board: unknown[] = [];
  const radarRows: unknown[] = [];
  let farmCount = 0, watchCount = 0, totalImplied = 0, totalTvl = 0;

  scored.forEach((row: Record<string, unknown>, i: number) => {
    const rank = i + 1;
    const farm = E.buildFarmPlan(row, row.implied_value_usd, row.conditional_value_usd, row.token_odds, cfg);
    if (farm.verdict === 'FARM') farmCount++;
    else if (farm.verdict === 'WATCH') watchCount++;
    totalImplied += row.implied_value_usd as number;
    totalTvl += row.tvl_usd as number;

    board.push({
      rank, slug: row.slug, name: row.name, tier: row.tier, category: row.category, chains: row.chains,
      tvl_usd: row.tvl_usd, change_7d: row.change_7d, mcap_usd: row.mcap_usd, listed_at: row.listed_at,
      gecko_id: row.gecko_id, symbol: row.symbol, token_status: 'pre-token', age_days: row.age_days,
      conditional_value_usd: row.conditional_value_usd, token_odds: row.token_odds,
      implied_value_usd: row.implied_value_usd, p10_value_usd: row.p10_value_usd, p90_value_usd: row.p90_value_usd,
      rank_lo: row.rank_lo, rank_hi: row.rank_hi, farm_verdict: farm.verdict, farm_net_per_hour: farm.net_per_hour,
      farm_steps: farm.steps.map((s: { text: string }) => s.text),
    });

    const { steps: _s, ...farmBrief } = farm;
    radarRows.push({
      rank, rank_lo: row.rank_lo, rank_hi: row.rank_hi, slug: row.slug, name: row.name, tier: row.tier,
      category: row.category, chains: row.chains, tvl_usd: row.tvl_usd, change_7d: row.change_7d,
      listed_at: row.listed_at, age_days: row.age_days, size_base_usd: row.size_base_usd,
      g7_mult: row.g7_mult, age_mult: row.age_mult, ch_mult: row.ch_mult,
      conditional_value_usd: row.conditional_value_usd, token_odds: row.token_odds,
      implied_value_usd: row.implied_value_usd, p10_value_usd: row.p10_value_usd, p90_value_usd: row.p90_value_usd,
      farm: farmBrief,
    });
  });

  const calPeers = liveClean.map((p) => ({
    slug: p.slug, name: p.name, category: p.category, chains: p.chains, tvl_usd: p.tvl_usd,
    mcap_usd: p.mcap_usd, change_7d: p.change_7d, listed_at: p.listed_at, ratio: Number((p.mcap_usd! / p.tvl_usd).toFixed(4)),
  }));
  const liveRows = parts.live
    .map((p: SnapshotProtocol) => ({
      slug: p.slug, name: p.name, category: p.category, chains: p.chains, tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd, symbol: p.symbol, change_7d: p.change_7d, listed_at: p.listed_at,
      in_cal: p.mcap_usd !== null && p.mcap_usd > 0 && E.exclusionReason(p) === null,
    }))
    .sort((a: { mcap_usd: number | null; tvl_usd: number; slug: string }, b: { mcap_usd: number | null; tvl_usd: number; slug: string }) =>
      (b.mcap_usd || 0) - (a.mcap_usd || 0) || b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1));
  const quarantineRows = parts.quarantine
    .map((p: SnapshotProtocol & { quarantine_reason: string }) => ({
      slug: p.slug, name: p.name, category: p.category, chains: p.chains, tvl_usd: p.tvl_usd,
      change_7d: p.change_7d, listed_at: p.listed_at, reason: p.quarantine_reason,
    }))
    .sort((a: { tvl_usd: number; slug: string }, b: { tvl_usd: number; slug: string }) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1));
  const excludedRows = parts.excluded
    .map((p: SnapshotProtocol & { exclusion_reason: string }) => ({
      slug: p.slug, name: p.name, category: p.category, chains: p.chains, tvl_usd: p.tvl_usd,
      change_7d: p.change_7d, reason: p.exclusion_reason,
    }))
    .sort((a: { tvl_usd: number; slug: string }, b: { tvl_usd: number; slug: string }) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1));
  const catOddsSummary = Object.entries(catMap.rates as Record<string, { pos: number; total: number; shrunk_rate: number }>)
    .filter(([, v]) => v.total >= 8)
    .map(([category, v]) => ({ category, pos: v.pos, total: v.total, shrunk_rate: Number((v.shrunk_rate * 100).toFixed(1)) }))
    .sort((a, b) => b.shrunk_rate - a.shrunk_rate || b.total - a.total);

  return {
    board,
    radar: {
      as_of: snapshot.as_of, source: snapshot.source, floor_usd: snapshot.floor_usd,
      model_version: E.MODEL_VERSION, cfg, med_age_days: medAgeDays,
      value_weights: valueWeights.map((w) => Number(w.toFixed(6))),
      odds_weights: oddsWeights.map((w) => Number(w.toFixed(6))),
      cat_odds_summary: catOddsSummary,
      validation: { value: valueAblation, odds: oddsAblation, p80_log10: p80LogErr },
      counts: {
        total: snapshot.protocols.length, watchlist: parts.watchlist.length, early: parts.early.length,
        ranked: radarRows.length, quarantine: quarantineRows.length, live: liveRows.length,
        live_cal: calPeers.length, excluded: excludedRows.length,
        farm: farmCount, watch: watchCount, skip: radarRows.length - farmCount - watchCount,
      },
      totals: { implied_usd: totalImplied, tvl_usd: totalTvl },
      cal_peers: calPeers, rows: radarRows, quarantine: quarantineRows, live: liveRows, excluded: excludedRows,
    },
  };
}

export function validateBoard(board: Array<Record<string, unknown>>, snapshot: Snapshot): string | null {
  if (!Array.isArray(board) || board.length < 100 || board.length > 4000) return `bad row count ${board?.length}`;
  const snapSlugs = new Set(snapshot.protocols.map((p) => p.slug));
  const seen = new Set<string>();
  let prev = Infinity, allSame = true;
  for (let i = 0; i < board.length; i++) {
    const r = board[i]!;
    const slug = String(r.slug);
    if (!snapSlugs.has(slug) || seen.has(slug)) return `bad/dup slug ${slug}`;
    seen.add(slug);
    const val = r.implied_value_usd as number;
    if (r.rank !== i + 1 || !Number.isSafeInteger(val) || val < 1 || val > prev) return `rank/value fail at ${slug}`;
    if (i > 0 && val !== board[0]!.implied_value_usd) allSame = false;
    prev = val;
    const steps = r.farm_steps as string[];
    if (!Array.isArray(steps) || steps.length < 3 || steps.length > 12) return `farm_steps count fail ${slug}`;
    for (const s of steps) {
      const n = String(s).trim().length;
      if (n < 20 || n > 600) return `farm_step len ${n} fail ${slug}`;
    }
  }
  if (allSame) return 'all implied values identical';
  for (const w of snapshot.watchlist) if (!seen.has(w)) return `missing watchlist ${w}`;
  return null;
}

export function verifyIntegrity(radar: unknown) {
  return E.verifyIntegrity(radar);
}
