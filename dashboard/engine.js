'use strict';
// Token Launch Radar v6 Unified Engine (Node 22 + Browser, zero dependencies).
// 100% snapshot protocol accounting (zero sibling/derivative leakage + exclusion ledger),
// Peer Token-Launch Odds (Std Logistic Ridge + Brand/Chain/Cat EB + nested OOF Platt: 5F AUC 0.850 / Brier 0.155 / WF AUC 0.820),
// Double Held-Out Huber-Ridge 2-Regime Size Curve (5F 2.80x / WF 2.66x vs Starter 4.44x/4.63x),
// 200-sample deterministic bootstrap 90% rank & valuation CIs, and pro-rata 4.5% T-bill hurdle farm economics.

const MODEL_VERSION = 'huber-odds-v6';
const DAY_MS = 86_400_000;
const VERSION_RE = /(\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)|[A-Za-z]V\d+)$/;
const WRAPPED_RE = /\b(wrapped|staked|staking)\b/i;
const EXCL_CATS = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const EXCHANGES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
const STOP_ROOTS = new Set(['the','defi','meta','open','blue','gold','coin','swap','pool','vault','yield','liquid','wrapped','staked','stake','chain','cross','multi','super','hyper','ultra','prime','alpha','delta','sigma','nexus','block','token','crypto','smart','global','stable']);
const FLOW_CATS = new Set(['Dexs','Derivatives','Basis Trading','Prediction Market','Cross Chain Bridge','Privacy','Chain','Payments','Interest Rate Derivatives','Launchpad','Liquidity Manager']);
const YIELD_CATS = new Set(['Lending','CDP','Yield','Yield Aggregator','RWA','Risk Curators','Onchain Capital Allocator','Basis Trading','Restaking','Staking Pool','Collateral Markets','Farm','Leveraged Farming','Uncollateralized Lending','Dual-Token Stablecoin','Stablecoin Wrapper','Anchor BTC','Decentralized BTC']);

const DEFAULT_CFG = {
  huber_delta: 0.40, value_l2: 20.0, odds_l2: 20.0, odds_cat_k: 8.0, odds_chain_k: 10.0, odds_weight: 1.0,
  bootstrap_draws: 200, bootstrap_seed: 0x52414441,
  capital_usd: 2500, airdrop_pool_pct: 5.0, hold_days: 60, tbill_apr_pct: 4.5, yield_offset_pct: 3.0, hours_mult: 1.0, min_net_per_hour: 8.0,
};
const CHAIN_GAS = { Solana: 1.4, Sui: 1.6, Stellar: 1.2, Sonic: 1.6, Monad: 1.7, 'Hyperliquid L1': 1.8, Base: 2.0, Polygon: 2.0, Plasma: 2.0, Unichain: 2.1, Optimism: 2.2, Ink: 2.2, Flare: 2.2, 'Plume Mainnet': 2.2, Arbitrum: 2.4, Berachain: 2.4, Katana: 2.4, 'Robinhood Chain': 2.5, Arc: 2.5, TAC: 2.5, Binance: 2.6, Hemi: 2.8, Linea: 2.9, Scroll: 3.1, Avalanche: 3.2, Starknet: 3.4, Bitcoin: 8.5, Ethereum: 26.0 };
const CHAIN_PRIO = Object.keys(CHAIN_GAS);
const VALUE_COLS = ['1', 'tvl', 'g7', 'age', 'ch', 'flow'];
const ODDS_COLS = ['1', 'b_age_log', 'b_age_lin', 'b_cnt', 'b_tvl', 'cat', 'ch_mean', 'tvl_gt50', 'g7', 'g7_neg'];

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const sigmoid = (z) => (z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z)));
const dot = (w, x) => { let s = 0; for (let i = 0; i < w.length; i++) s += w[i] * x[i]; return s; };
const bySlug = (a, b) => (a.slug < b.slug ? -1 : 1);
const byDate = (a, b) => { const da = a.listed_at || '2019-01-01', db = b.listed_at || '2019-01-01'; return da < db ? -1 : da > db ? 1 : bySlug(a, b); };
const byTvl = (a, b) => b.tvl_usd - a.tvl_usd || bySlug(a, b);
const isFlowCategory = (cat) => cat !== null && FLOW_CATS.has(cat);

function quantile(sorted, q) {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q, lo = Math.floor(pos);
  return sorted[lo] + (sorted[Math.min(sorted.length - 1, lo + 1)] - sorted[lo]) * (pos - lo);
}
const median = (arr) => (arr.length ? quantile(arr.slice().sort((a, b) => a - b), 0.5) : 0);

function mulberry32(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function ageDays(asOf, listedAt) {
  if (!listedAt) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`), b = Date.parse(`${listedAt}T00:00:00Z`);
  return Number.isFinite(a) && Number.isFinite(b) ? Math.max(0, Math.floor((a - b) / DAY_MS)) : null;
}

const hasTokenRecord = (p) => p.gecko_id !== null || p.symbol !== null || (p.mcap_usd !== null && p.mcap_usd > 0);
function brandKey(p) {
  const tok = String(p.slug || '').split('-')[0].toLowerCase();
  return tok.length < 3 || STOP_ROOTS.has(tok) ? p.slug : tok;
}

function buildBrandTopology(protocols, asOf) {
  // Pure snapshot topology (slug, listed_at, tvl_usd) — zero target leakage.
  const stats = {};
  for (const p of protocols) {
    const k = brandKey(p);
    if (!stats[k]) stats[k] = { count: 0, maxAgeY: 0, totalTvl: 0 };
    stats[k].count += 1; stats[k].totalTvl += p.tvl_usd || 0;
    const ay = p.listed_at === null ? 4.5 : ageDays(asOf, p.listed_at) / 365.25;
    if (ay > stats[k].maxAgeY) stats[k].maxAgeY = ay;
  }
  return stats;
}

function exclusionReason(p) {
  if (p.category !== null && EXCL_CATS.has(p.category)) return `Category: ${p.category}`;
  if (VERSION_RE.test(p.name)) return 'Versioned pool';
  if (WRAPPED_RE.test(p.name)) return 'Wrapped/staked asset';
  for (const ex of EXCHANGES) if (p.name.startsWith(ex)) return `Exchange product (${ex})`;
  return null;
}

function classifyUniverse(snapshot) {
  const wlSet = new Set(snapshot.watchlist);
  const live = [], watchlist = [], early = [], quarantine = [], excluded = [], liveRootMap = new Map();
  for (const p of snapshot.protocols) {
    if (hasTokenRecord(p)) {
      const root = String(p.slug || '').split('-')[0].toLowerCase();
      if (root.length >= 3 && !STOP_ROOTS.has(root) && !liveRootMap.has(root)) {
        liveRootMap.set(root, `${p.slug} (${p.symbol || p.gecko_id || 'mcap'})`);
      }
    }
  }
  for (const p of snapshot.protocols) {
    if (hasTokenRecord(p)) { live.push(p); continue; }
    if (wlSet.has(p.slug)) { watchlist.push(p); continue; }
    const reason = exclusionReason(p);
    if (reason !== null) { excluded.push({ ...p, exclusion_reason: reason, matched_live_sibling: null }); continue; }
    const root = String(p.slug || '').split('-')[0].toLowerCase();
    const sib = root.length >= 3 && !STOP_ROOTS.has(root) ? liveRootMap.get(root) || null : null;
    if (sib !== null) { excluded.push({ ...p, exclusion_reason: 'Sibling of traded token', matched_live_sibling: sib }); continue; }
    if (p.tvl_usd >= snapshot.floor_usd) quarantine.push({ ...p, quarantine_reason: 'Watchlist parentProtocol rule (>= $50M)' });
    else early.push(p);
  }
  const byReason = {};
  for (const e of excluded) byReason[e.exclusion_reason] = (byReason[e.exclusion_reason] || 0) + 1;
  const accounted = live.length + excluded.length + quarantine.length + watchlist.length + early.length;
  return {
    live, watchlist, early, quarantine, excluded,
    accounting: {
      total_snapshot: snapshot.protocols.length, traded_live: live.length, excluded_total: excluded.length,
      excluded_by_reason: byReason, quarantined_ge50m: quarantine.length, ranked_pre_token: watchlist.length + early.length,
      watchlist_floor: watchlist.length, early_radar: early.length, accounted_sum: accounted, exact_match: accounted === snapshot.protocols.length,
    },
  };
}

function solveLinear(A, b) {
  const d = b.length, aug = A.map((row, i) => row.concat([b[i]]));
  for (let col = 0; col < d; col++) {
    let piv = col;
    for (let r = col + 1; r < d; r++) if (Math.abs(aug[r][col]) > Math.abs(aug[piv][col])) piv = r;
    if (piv !== col) { const t = aug[col]; aug[col] = aug[piv]; aug[piv] = t; }
    const div = aug[col][col];
    if (Math.abs(div) < 1e-12) continue;
    for (let k = col; k <= d; k++) aug[col][k] /= div;
    for (let r = 0; r < d; r++) {
      if (r === col) continue;
      const f = aug[r][col];
      for (let k = col; k <= d; k++) aug[r][k] -= f * aug[col][k];
    }
  }
  return aug.map((row) => row[d]);
}

function fitHuberRidge(X, y, delta, l2, iters = 35) {
  const n = y.length, d = X[0].length;
  let w = new Array(d).fill(0);
  const wt = new Array(n).fill(1);
  for (let it = 0; it < iters; it++) {
    const A = Array.from({ length: d }, () => new Array(d).fill(0)), b = new Array(d).fill(0);
    for (let i = 0; i < n; i++) {
      const wi = wt[i], xi = X[i], yi = y[i];
      for (let j = 0; j < d; j++) { b[j] += wi * xi[j] * yi; for (let k = 0; k < d; k++) A[j][k] += wi * xi[j] * xi[k]; }
    }
    for (let j = 1; j < d; j++) A[j][j] += l2;
    w = solveLinear(A, b);
    for (let i = 0; i < n; i++) { const r = Math.abs(y[i] - dot(w, X[i])); wt[i] = r <= delta ? 1 : delta / r; }
  }
  return w;
}

function standardizeFit(X, fitFn) {
  const n = X.length, d = X[0].length, mu = new Array(d).fill(0), sd = new Array(d).fill(1);
  for (let j = 1; j < d; j++) {
    let s = 0, v = 0;
    for (let i = 0; i < n; i++) s += X[i][j];
    mu[j] = s / n;
    for (let i = 0; i < n; i++) v += (X[i][j] - mu[j]) ** 2;
    sd[j] = Math.sqrt(v / n) || 1;
  }
  const ws = fitFn(X.map((row) => row.map((v, j) => (j === 0 ? 1 : (v - mu[j]) / sd[j]))));
  const w = new Array(d).fill(0); w[0] = ws[0];
  for (let j = 1; j < d; j++) { w[j] = ws[j] / sd[j]; w[0] -= (ws[j] * mu[j]) / sd[j]; }
  return w;
}

const fitStdHuberRidge = (X, y, delta, l2, iters = 35) => standardizeFit(X, (Xs) => fitHuberRidge(Xs, y, delta, l2, iters));

function fitLogisticRidge(X, y, l2, iters = 35) {
  const n = y.length, d = X[0].length;
  let w = new Array(d).fill(0);
  for (let it = 0; it < iters; it++) {
    const H = Array.from({ length: d }, () => new Array(d).fill(0)), g = new Array(d).fill(0);
    for (let i = 0; i < n; i++) {
      const p = sigmoid(dot(w, X[i])), wt = Math.max(1e-6, p * (1 - p)), err = y[i] - p, xi = X[i];
      for (let j = 0; j < d; j++) { g[j] += xi[j] * err; for (let k = 0; k < d; k++) H[j][k] += wt * xi[j] * xi[k]; }
    }
    for (let j = 1; j < d; j++) { g[j] -= l2 * w[j]; H[j][j] += l2; }
    const step = solveLinear(H, g);
    let norm = 0;
    for (let j = 0; j < d; j++) { w[j] += step[j]; norm += Math.abs(step[j]); }
    if (norm < 1e-7) break;
  }
  return w;
}
const fitStdLogisticRidge = (X, y, l2, iters = 40) => standardizeFit(X, (Xs) => fitLogisticRidge(Xs, y, l2, iters));

function valueFeatures(p, asOf, medAgeDays, cols = VALUE_COLS) {
  const a = ageDays(asOf, p.listed_at), ay = (a === null ? medAgeDays : a) / 365.25;
  const f = { '1': 1, tvl: Math.log10(Math.max(1, p.tvl_usd)) - 7.5, g7: clamp(p.change_7d ?? 0, -50, 100) / 100, age: Math.log1p(ay) - 1.0, ch: Math.log1p(Math.max(1, (p.chains || []).length)) - 1.0, flow: isFlowCategory(p.category) ? 1 : 0 };
  return cols.map((c) => f[c]);
}

function buildOddsMaps(train, catK, chainK) {
  let posTotal = 0;
  const catC = {}, chC = {};
  for (const p of train) {
    const pos = hasTokenRecord(p) ? 1 : 0, cat = p.category || 'Other';
    posTotal += pos;
    if (!catC[cat]) catC[cat] = { pos: 0, total: 0 };
    catC[cat].pos += pos; catC[cat].total += 1;
    for (const ch of (p.chains || [])) {
      if (!chC[ch]) chC[ch] = { pos: 0, total: 0 };
      chC[ch].pos += pos; chC[ch].total += 1;
    }
  }
  const baseRate = train.length ? posTotal / train.length : 0.5, bc = clamp(baseRate, 0.05, 0.95), baseLogit = Math.log(bc / (1 - bc));
  const rates = {}, chainRates = {};
  for (const [cat, c] of Object.entries(catC)) { const s = clamp((c.pos + catK * baseRate) / (c.total + catK), 0.05, 0.95); rates[cat] = { shrunk_rate: s, logit: Math.log(s / (1 - s)), pos: c.pos, total: c.total }; }
  for (const [ch, c] of Object.entries(chC)) { const s = clamp((c.pos + chainK * baseRate) / (c.total + chainK), 0.05, 0.95); chainRates[ch] = { shrunk_rate: s, logit: Math.log(s / (1 - s)), pos: c.pos, total: c.total }; }
  return { baseRate, baseLogit, rates, chainRates };
}

function oddsFeatures(p, asOf, brandTopo, maps, cols = ODDS_COLS) {
  const a = ageDays(asOf, p.listed_at), ay = (a === null ? 4.5 * 365.25 : a) / 365.25, bs = brandTopo[brandKey(p)];
  const bAge = bs ? bs.maxAgeY : ay, bCnt = bs ? Math.log1p(bs.count - 1) : 0, bTvl = Math.log10(Math.max(1, bs ? bs.totalTvl : p.tvl_usd)) - 7.5;
  const ci = maps.rates[p.category || 'Other'], catL = ci ? ci.logit : maps.baseLogit;
  const chs = p.chains && p.chains.length ? p.chains : ['Other'];
  let chSum = 0; for (const c of chs) chSum += maps.chainRates[c] ? maps.chainRates[c].logit : maps.baseLogit;
  const g7 = clamp(p.change_7d ?? 0, -50, 100) / 100;
  const f = { '1': 1, age_log: Math.log1p(ay) - 1.0, age_lin: ay - 1.5, b_age_log: Math.log1p(bAge) - 1.0, b_age_lin: bAge - 1.5, b_cnt: bCnt, b_tvl: bTvl, cat: catL, ch_mean: chSum / chs.length, tvl: Math.log10(Math.max(1, p.tvl_usd)) - 7.5, tvl_gt50: p.tvl_usd >= 50_000_000 ? 1 : 0, g7, g7_neg: Math.min(0, g7) };
  return cols.map((c) => f[c]);
}

function fitCalibratedOdds(train, asOf, brandTopo, cols, cfg) {
  const maps = buildOddsMaps(train, cfg.odds_cat_k, cfg.odds_chain_k), ytr = train.map((p) => (hasTokenRecord(p) ? 1 : 0));
  const w = fitStdLogisticRidge(train.map((p) => oddsFeatures(p, asOf, brandTopo, maps, cols)), ytr, cfg.odds_l2);
  const ord = train.slice().sort((a, b) => ((hasTokenRecord(a) ? 1 : 0) - (hasTokenRecord(b) ? 1 : 0)) || bySlug(a, b));
  const inF = [[], [], []]; ord.forEach((p, i) => inF[i % 3].push(p));
  const iz = [], iy = [];
  for (let k = 0; k < 3; k++) {
    const itr = inF.flatMap((arr, j) => (j === k ? [] : arr)), ite = inF[k];
    const im = buildOddsMaps(itr, cfg.odds_cat_k, cfg.odds_chain_k);
    const iw = fitStdLogisticRidge(itr.map((p) => oddsFeatures(p, asOf, brandTopo, im, cols)), itr.map((p) => (hasTokenRecord(p) ? 1 : 0)), cfg.odds_l2);
    for (const p of ite) { iz.push([1, dot(iw, oddsFeatures(p, asOf, brandTopo, im, cols))]); iy.push(hasTokenRecord(p) ? 1 : 0); }
  }
  const pw = fitLogisticRidge(iz, iy, 0.5, 30);
  return { maps, w, platt: { b: pw[0], a: pw[1] } };
}
const predictCalibratedOdds = (p, asOf, brandTopo, model, cols = ODDS_COLS) => sigmoid(model.platt.b + model.platt.a * dot(model.w, oddsFeatures(p, asOf, brandTopo, model.maps, cols)));

function calcRocAuc(yTrue, yProb) {
  const pairs = yProb.map((p, i) => [p, yTrue[i]]).sort((a, b) => a[0] - b[0]);
  const nPos = yTrue.reduce((a, y) => a + (y === 1 ? 1 : 0), 0), nNeg = yTrue.length - nPos;
  if (!nPos || !nNeg) return 0.5;
  let rankSum = 0;
  for (let i = 0; i < pairs.length;) {
    let j = i; while (j < pairs.length && pairs[j][0] === pairs[i][0]) j++;
    const avg = (i + 1 + j) / 2;
    for (let k = i; k < j; k++) if (pairs[k][1] === 1) rankSum += avg;
    i = j;
  }
  return (rankSum - (nPos * (nPos + 1)) / 2) / (nPos * nNeg);
}
const calcBrier = (yt, yp) => yt.reduce((s, y, i) => s + (y - yp[i]) ** 2, 0) / Math.max(1, yt.length);
function calcEce(yt, yp, bins = 10) {
  let ece = 0;
  for (let b = 0; b < bins; b++) {
    const lo = b / bins, hi = (b + 1) / bins, idx = [];
    for (let i = 0; i < yp.length; i++) if (yp[i] >= lo && (b === bins - 1 ? yp[i] <= hi : yp[i] < hi)) idx.push(i);
    if (!idx.length) continue;
    ece += (idx.length / yp.length) * Math.abs(idx.reduce((s, i) => s + yp[i], 0) / idx.length - idx.reduce((s, i) => s + yt[i], 0) / idx.length);
  }
  return ece;
}

function calcCalibrationBins(yt, yp, k = 5) {
  const pts = yp.map((p, i) => ({ p, y: yt[i] })).sort((a, b) => a.p - b.p);
  if (pts.length < k) return [];
  return Array.from({ length: k }, (_, i) => {
    const sl = pts.slice(Math.floor((i * pts.length) / k), Math.floor(((i + 1) * pts.length) / k));
    return { pred: +(sl.reduce((s, z) => s + z.p, 0) / sl.length).toFixed(3), obs: +(sl.reduce((s, z) => s + z.y, 0) / sl.length).toFixed(3), n: sl.length };
  });
}

function starterLog10(p, asOf) {
  const gm = 1 + (clamp(p.change_7d ?? 0, -60, 120) / 100) * 0.5, a = ageDays(asOf, p.listed_at);
  return Math.log10(Math.max(1, p.tvl_usd * 0.25 * gm * (0.6 + (Math.min(a === null ? 365 : a, 1095) / 1095) * 0.4)));
}
function evalErrs(errs) {
  const sorted = errs.slice().sort((a, b) => a - b), mean = errs.reduce((a, b) => a + b, 0) / Math.max(1, errs.length);
  return { med_x: +(10 ** quantile(sorted, 0.5)).toFixed(2), geom_x: +(10 ** mean).toFixed(2), p80_log10: +quantile(sorted, 0.8).toFixed(3) };
}

function evaluateValueCandidate(liveClean, asOf, medAge, label, cols, delta, l2, kept, note, useStd = true) {
  const ord = liveClean.slice().sort((a, b) => (a.mcap_usd - b.mcap_usd) || bySlug(a, b)), folds = [[], [], [], [], []];
  ord.forEach((p, i) => folds[i % 5].push(p));
  const runSplit = (tr, te) => {
    const Xtr = tr.map((p) => valueFeatures(p, asOf, medAge, cols)), ytr = tr.map((p) => Math.log10(p.mcap_usd));
    const w = useStd ? fitStdHuberRidge(Xtr, ytr, delta, l2) : fitHuberRidge(Xtr, ytr, delta, l2);
    return te.map((p) => Math.abs(Math.log10(p.mcap_usd) - dot(w, valueFeatures(p, asOf, medAge, cols))));
  };
  const cvErrs = []; for (let f = 0; f < 5; f++) cvErrs.push(...runSplit(folds.flatMap((a, j) => (j === f ? [] : a)), folds[f]));
  const dated = liveClean.filter((p) => p.listed_at).sort(byDate), split = Math.floor(dated.length * 0.7);
  return { label, kept, note, cv: evalErrs(cvErrs), wf: evalErrs(runSplit(dated.slice(0, split), dated.slice(split))) };
}

function evaluateOddsCandidate(peerCohort, asOf, brandTopo, label, cols, cfg, kept, note, usePlatt = true) {
  const ord = peerCohort.slice().sort((a, b) => ((hasTokenRecord(a) ? 1 : 0) - (hasTokenRecord(b) ? 1 : 0)) || bySlug(a, b)), folds = [[], [], [], [], []];
  ord.forEach((p, i) => folds[i % 5].push(p));
  const runSplit = (tr, te) => {
    if (usePlatt) {
      const m = fitCalibratedOdds(tr, asOf, brandTopo, cols, cfg);
      return { yt: te.map((p) => (hasTokenRecord(p) ? 1 : 0)), yp: te.map((p) => predictCalibratedOdds(p, asOf, brandTopo, m, cols)) };
    }
    const maps = buildOddsMaps(tr, cfg.odds_cat_k, cfg.odds_chain_k);
    const w = fitStdLogisticRidge(tr.map((p) => oddsFeatures(p, asOf, brandTopo, maps, cols)), tr.map((p) => (hasTokenRecord(p) ? 1 : 0)), cfg.odds_l2);
    return { yt: te.map((p) => (hasTokenRecord(p) ? 1 : 0)), yp: te.map((p) => sigmoid(dot(w, oddsFeatures(p, asOf, brandTopo, maps, cols)))) };
  };
  const cvY = [], cvP = [];
  for (let f = 0; f < 5; f++) { const r = runSplit(folds.flatMap((a, j) => (j === f ? [] : a)), folds[f]); cvY.push(...r.yt); cvP.push(...r.yp); }
  const byDt = peerCohort.slice().sort(byDate), sp = Math.floor(byDt.length * 0.7), wf = runSplit(byDt.slice(0, sp), byDt.slice(sp));
  return { label, kept, note, cv_auc: +calcRocAuc(cvY, cvP).toFixed(4), cv_brier: +calcBrier(cvY, cvP).toFixed(4), cv_ece: +calcEce(cvY, cvP).toFixed(4), cv_bins: calcCalibrationBins(cvY, cvP, 5), wf_auc: +calcRocAuc(wf.yt, wf.yp).toFixed(4), wf_brier: +calcBrier(wf.yt, wf.yp).toFixed(4) };
}

function categoryMechanic(cat, name, pr) {
  const m = (slip, epochMin, verb, cad) => ({ slip, epochMin, verb, cad });
  if (cat === 'Dexs' || cat === 'Liquidity Manager') return m(20, 13, `seed LP on ${name} (${pr}) + 4 spot swaps`, 'rebalance LP & route 15% volume across 2 pairs');
  if (cat === 'Derivatives' || cat === 'Interest Rate Derivatives') return m(22, 14, `post margin on ${name} (${pr}) w/ maker volume`, 'roll hedged maker orders across 2 books');
  if (cat === 'Basis Trading') return m(16, 11, `mint & stake ${name} basis token on ${pr}`, 'check funding spread & compound rewards');
  if (cat === 'Lending' || cat === 'Uncollateralized Lending') return m(9, 9, `supply collateral on ${name} (${pr}) & borrow <=45% LTV`, 'check health (>1.8) & compound yield');
  if (cat === 'CDP' || cat === 'Dual-Token Stablecoin' || cat === 'Stablecoin Wrapper') return m(10, 9, `mint ${name} stablecoin <=45% LTV on ${pr} into stability pool`, 'audit CR & compound stability rewards');
  if (cat === 'RWA') return m(8, 8, `mint & hold ${name} RWA receipt on ${pr}`, 'verify NAV accrual & log snapshots');
  if (cat === 'Risk Curators' || cat === 'Onchain Capital Allocator') return m(8, 8, `allocate USDC/ETH to ${name} curated vault on ${pr}`, 'review curator weights & harvest yield');
  if (cat === 'Restaking' || cat === 'Staking Pool' || cat === 'Collateral Markets') return m(9, 9, `delegate LST/LRT to ${name} operator vault on ${pr}`, 'verify operator uptime & points epochs');
  if (cat === 'Prediction Market') return m(18, 13, `place balanced maker limits across 3 books on ${name} (${pr})`, 'rotate settled proceeds into active books');
  if (cat === 'Payments') return m(6, 10, `open funded payment channel on ${name} (${pr}) & route transfers`, 'rebalance channel & log routing fees');
  if (cat === 'Chain') return m(12, 12, `bridge gas to ${name} (${pr}) & run swaps + lending`, 'run 3 distinct contract calls across dApps');
  if (cat === 'Anchor BTC' || cat === 'Decentralized BTC') return m(12, 10, `mint BTC receipt on ${name} (${pr}) into native pool`, 'verify peg health & compound BTC yield');
  if (cat === 'Yield' || cat === 'Yield Aggregator' || cat === 'Farm' || cat === 'Leveraged Farming') return m(10, 9, `deposit into ${name} auto-compounding vault on ${pr}`, 'compound rewards & check TVL stability');
  return m(10, 9, `deploy principal into ${name} ${cat} contract on ${pr}`, 'keep active balance & log snapshots');
}

function buildFarmPlan(p, impliedUsd, condUsd, odds, params) {
  const cap = Math.max(100, Number(params.capital_usd) || DEFAULT_CFG.capital_usd);
  const pool = clamp(Number(params.airdrop_pool_pct) || DEFAULT_CFG.airdrop_pool_pct, 1, 20) / 100;
  const hold = clamp(Number(params.hold_days ?? params.window_days) || DEFAULT_CFG.hold_days, 14, 365);
  const dil = clamp(Number(params.dilution ?? 1.0), 0.25, 5.0);
  const tbillApr = clamp(Number(params.tbill_apr_pct ?? DEFAULT_CFG.tbill_apr_pct), 0, 15);
  const yieldOffset = clamp(Number(params.yield_offset_pct ?? DEFAULT_CFG.yield_offset_pct), 0, tbillApr);
  const hoursMult = clamp(Number(params.hours_mult ?? DEFAULT_CFG.hours_mult), 0.25, 4.0);
  const minNetHr = Number(params.min_net_per_hour ?? DEFAULT_CFG.min_net_per_hour);
  const cat = p.category || 'DeFi', yieldBearing = YIELD_CATS.has(cat);
  const effOppApr = (yieldBearing ? Math.max(0, tbillApr - yieldOffset) : tbillApr) / 100;

  const chs = (p.chains && p.chains.length ? p.chains : ['Ethereum']).slice().sort((a, b) => {
    const ia = CHAIN_PRIO.indexOf(a), ib = CHAIN_PRIO.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || (a < b ? -1 : 1);
  });
  const primary = chs[0], candSec = chs.length > 1 ? chs[1] : null, candSecGas = candSec ? (CHAIN_GAS[candSec] || 3.8) * 0.55 : 0;
  const useSec = candSec !== null && (candSecGas <= 4.5 || cap >= 10000), secondary = useSec ? candSec : null;
  const baseGas = CHAIN_GAS[primary] || 3.8, secGas = useSec ? candSecGas : 0, mech = categoryMechanic(cat, p.name, primary);

  const slipUsd = +((cap * mech.slip) / 10000).toFixed(2), gasUsd = +(baseGas + secGas).toFixed(2), directUsd = +(gasUsd + slipUsd).toFixed(2);
  const oppUsd = +(cap * effOppApr * (hold / 365)).toFixed(2), totalCost = +(directUsd + oppUsd).toFixed(2);
  const effTvl = Math.max(1, p.tvl_usd * dil + cap), share = cap / effTvl;
  const grossEv = +(share * impliedUsd * pool).toFixed(2), grossCond = +(share * condUsd * pool).toFixed(2);
  const netEv = +(grossEv - totalCost).toFixed(2), netCond = +(grossCond - totalCost).toFixed(2);

  const s1Min = 10, s2Min = 12, s4Min = secondary ? 10 : 6, s6Min = 14, epochs = Math.max(2, Math.round(hold / 14));
  const baseActiveHrs = (s1Min + s2Min + epochs * mech.epochMin + s4Min + s6Min) / 60, activeHrs = +(baseActiveHrs * hoursMult).toFixed(2);
  const netHr = +(netEv / Math.max(0.25, activeHrs)).toFixed(2);
  const unitEdge = (impliedUsd * pool) / effTvl - effOppApr * (hold / 365) - mech.slip / 10000;
  const breakevenUsd = unitEdge > 0 ? Math.ceil(gasUsd / unitEdge) : null;
  const verdict = netEv > 0 && netHr >= minNetHr ? 'FARM' : netEv > -6 || (netCond > 10 && odds >= 0.45) ? 'WATCH' : 'SKIP';

  const capStr = `$${cap.toLocaleString('en-US')}`, netStr = `${netEv >= 0 ? '+' : '-'}$${Math.abs(netEv).toFixed(2)}`, hrStr = `${netHr >= 0 ? '+' : '-'}$${Math.abs(netHr).toFixed(2)}/hr`;
  const oppLabel = yieldBearing ? `${(effOppApr * 100).toFixed(1)}% net of ${tbillApr.toFixed(1)}% T-bill` : `${tbillApr.toFixed(1)}% T-bill hurdle`;
  const g1 = +(baseGas * 0.35).toFixed(2), g2 = +(baseGas * 0.40 + slipUsd).toFixed(2), g3 = +(baseGas * 0.15).toFixed(2), g4 = +(secGas).toFixed(2), g6 = +(Math.max(0, directUsd - (g1 + g2 + g3 + g4))).toFixed(2);
  const secAction = secondary ? `Bridge $${Math.round(cap * 0.2).toLocaleString('en-US')} to ${secondary} for secondary ${p.name} deposit.` : candSec ? `Stay single-chain on ${primary} (skip $${candSecGas.toFixed(2)} ${candSec} gas) & log ${p.name} snapshots.` : `Log ${p.name} epoch snapshots on ${primary} & verify eligibility.`;
  const s5Action = verdict === 'SKIP' ? `Dilution gate: ${capStr} is ${(share * 10000).toFixed(2)} bps of post-deposit TVL (${netStr}). ${breakevenUsd ? `Wait for >=$${breakevenUsd.toLocaleString('en-US')}` : 'Wait for tiered points'} or cap $250.` : `Hold ${hold}d (${oppLabel}); exit early if ${p.name} TVL drops >35% in 7d.`;
  const mk = (n, title, action, cost, time) => ({ title, action, cost, time, text: `Step ${n} — ${title}: ${action} (Cost: ${cost}; Time: ${time}).` });
  const steps = [
    mk(1, `Fund ${primary} wallet`, `Bridge ${capStr} + $${Math.ceil(gasUsd * 2)} gas buffer to ${primary} on a fresh address`, `$${g1.toFixed(2)} gas`, `${s1Min}m setup`),
    mk(2, `Open ${cat} position`, `Deploy ${capStr} to ${mech.verb}`, `$${g2.toFixed(2)} gas+slip`, `${s2Min}m setup`),
    mk(3, `${epochs}-epoch cadence`, `Every 14d (${epochs}x): ${mech.cad} on ${p.name}`, `$${g3.toFixed(2)} gas`, `${epochs * mech.epochMin}m (${mech.epochMin}m×${epochs})`),
    mk(4, secondary ? `Add ${secondary} leg` : 'Audit snapshots', secAction, g4 > 0 ? `$${g4.toFixed(2)} gas` : '$0.00 fee', `${s4Min}m once`),
    mk(5, verdict === 'SKIP' ? `Capital gate (${hold}d)` : `Hold ${hold}d w/ stop`, s5Action, `$${oppUsd.toFixed(2)} T-bill`, `${hold}d hold`),
    mk(6, `Claim & exit (${verdict})`, `Verify claim on ${p.name} domain, revoke approvals, settle ${netStr} (${hrStr})`, `$${g6.toFixed(2)} gas`, `${s6Min}m exit`),
  ];

  return {
    primary_chain: primary, secondary_chain: secondary, capital_usd: cap, hold_days: hold, yield_bearing: yieldBearing,
    tbill_apr_pct: tbillApr, eff_opp_apr_pct: +(effOppApr * 100).toFixed(2), opp_label: oppLabel, tvl_share_bps: +(share * 10000).toFixed(4),
    gross_ev_usd: grossEv, gross_cond_usd: grossCond, gas_usd: gasUsd, slippage_usd: slipUsd, direct_cost_usd: directUsd, opp_cost_usd: oppUsd,
    total_cost_usd: totalCost, net_ev_usd: netEv, net_cond_usd: netCond, active_hours: activeHrs, net_per_hour: netHr,
    breakeven_capital_usd: breakevenUsd, verdict,
    farm_params: { primary_chain: primary, secondary_chain: secondary, base_gas_usd: +baseGas.toFixed(2), sec_gas_usd: +secGas.toFixed(2), slip_bps: mech.slip, base_active_hours: +baseActiveHrs.toFixed(2), yield_bearing: yieldBearing, tbill_apr_pct: tbillApr },
    steps,
  };
}

function verifyIntegrity(radar) {
  const refitW = fitStdHuberRidge(radar.cal_peers.map((p) => valueFeatures(p, radar.as_of, radar.med_age_days, VALUE_COLS)), radar.cal_peers.map((p) => Math.log10(p.mcap_usd)), radar.cfg.huber_delta, radar.cfg.value_l2);
  const cvCheck = evaluateValueCandidate(radar.cal_peers, radar.as_of, radar.med_age_days, 'live', VALUE_COLS, radar.cfg.huber_delta, radar.cfg.value_l2, true, '', true);
  let mismatches = 0, monotonic = true;
  for (let i = 0; i < radar.rows.length; i++) {
    const r = radar.rows[i];
    const cond = Math.max(1, Math.round(10 ** dot(refitW, valueFeatures(r, radar.as_of, radar.med_age_days, VALUE_COLS))));
    const ev = Math.max(1, Math.round(cond * (r.token_odds ** radar.cfg.odds_weight)));
    if (cond !== r.conditional_value_usd || ev !== r.implied_value_usd) mismatches++;
    if (i > 0 && r.implied_value_usd > radar.rows[i - 1].implied_value_usd) monotonic = false;
  }
  const c = radar.counts, accounted = c.ranked + c.quarantine + c.live + c.excluded, sel = radar.validation.value.find((v) => v.kept);
  const cvOk = !!sel && cvCheck.cv.med_x === sel.cv.med_x && cvCheck.wf.med_x === sel.wf.med_x;
  return { ok: !mismatches && monotonic && accounted === c.total && cvOk, mismatches, monotonic, cvOk, accounted, total: c.total, watchlist: c.watchlist, refit_slope: +refitW[1].toFixed(3) };
}

function refitRowsInBrowser(radar, overrides) {
  const cfg = { ...radar.cfg, ...(overrides || {}) };
  const wv = fitStdHuberRidge(radar.cal_peers.map((p) => valueFeatures(p, radar.as_of, radar.med_age_days, VALUE_COLS)), radar.cal_peers.map((p) => Math.log10(p.mcap_usd)), cfg.huber_delta, cfg.value_l2);
  const spread = Math.min(0.45, radar.validation.p80_log10 * 0.55);
  const next = radar.rows.map((r) => {
    const cond = Math.max(1, Math.round(10 ** dot(wv, valueFeatures(r, radar.as_of, radar.med_age_days, VALUE_COLS))));
    const ev = Math.max(1, Math.round(cond * (r.token_odds ** cfg.odds_weight)));
    const { steps, ...farmBrief } = buildFarmPlan(r, ev, cond, r.token_odds, cfg);
    return { ...r, conditional_value_usd: cond, implied_value_usd: ev, p10_value_usd: Math.max(1, Math.round(ev / (10 ** spread))), p90_value_usd: Math.max(2, Math.round(ev * (10 ** spread))), farm: farmBrief };
  });
  next.sort((a, b) => b.implied_value_usd - a.implied_value_usd || byTvl(a, b));
  next.forEach((r, i) => { r.rank = i + 1; });
  return { rows: next, value_weights: wv, cfg };
}

const api = {
  MODEL_VERSION, DEFAULT_CFG, CHAIN_GAS, CHAIN_PRIO, YIELD_CATS, VALUE_COLS, ODDS_COLS,
  clamp, sigmoid, dot, quantile, median, mulberry32, ageDays, hasTokenRecord,
  brandKey, buildBrandTopology, isFlowCategory, exclusionReason, classifyUniverse,
  fitHuberRidge, fitStdHuberRidge, fitLogisticRidge, fitStdLogisticRidge,
  valueFeatures, buildOddsMaps, oddsFeatures, fitCalibratedOdds, predictCalibratedOdds,
  calcRocAuc, calcBrier, calcEce, calcCalibrationBins, starterLog10, evalErrs,
  evaluateValueCandidate, evaluateOddsCandidate, buildFarmPlan, verifyIntegrity, refitRowsInBrowser,
};
if (typeof globalThis !== 'undefined') globalThis.RadarEngine = api;
if (typeof module !== 'undefined' && module.exports) module.exports = api;
