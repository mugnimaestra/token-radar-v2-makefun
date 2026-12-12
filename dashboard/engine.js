'use strict';
const MODEL_VERSION = 'huber-ratio-odds-v8';
const DAY_MS = 86_400_000;
const LEGACY_AGE_Y = 5.0;
const VERSION_RE = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_RE = /\b(wrapped|staked|staking)\b/i;
const EXCL_CATS = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const EXCHANGES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
const STOP_ROOTS = new Set(['the','defi','meta','open','blue','gold','coin','swap','pool','vault','yield','liquid','wrapped','staked','stake','chain','cross','multi','super','hyper','ultra','prime','alpha','delta','sigma','nexus','block','token','crypto','smart','global','stable']);
const FLOW_CATS = new Set(['Dexs','Derivatives','Basis Trading','Prediction Market','Cross Chain Bridge','Privacy','Chain','Payments','Interest Rate Derivatives','Launchpad','Liquidity Manager']);
const PASS_CATS = new Set(['Staking Pool', 'Restaking', 'Onchain Capital Allocator']);
const YIELD_CATS = new Set(['Lending','CDP','Yield','Yield Aggregator','RWA','Risk Curators','Onchain Capital Allocator','Basis Trading','Restaking','Staking Pool','Collateral Markets','Farm','Leveraged Farming','Uncollateralized Lending','Dual-Token Stablecoin','Stablecoin Wrapper','Anchor BTC','Decentralized BTC']);
const DEFAULT_CFG = { huber_delta: 0.25, value_l2: 7.0, odds_l2: 25.0, odds_cat_k: 8.0, odds_chain_k: 10.0, odds_weight: 1.0, bootstrap_draws: 200, bootstrap_seed: 0x52414441, capital_usd: 2500, airdrop_pool_pct: 5.0, hold_days: 60, tbill_apr_pct: 4.5, yield_offset_pct: 3.0, hours_mult: 1.0, min_net_per_hour: 8.0 };
const CHAIN_GAS = { Solana: 1.4, Sui: 1.6, Stellar: 1.2, Sonic: 1.6, Monad: 1.7, 'Hyperliquid L1': 1.8, Base: 2.0, Polygon: 2.0, Plasma: 2.0, Unichain: 2.1, Optimism: 2.2, Ink: 2.2, Flare: 2.2, 'Plume Mainnet': 2.2, Arbitrum: 2.4, Berachain: 2.4, Katana: 2.4, 'Robinhood Chain': 2.5, Arc: 2.5, TAC: 2.5, Binance: 2.6, Hemi: 2.8, Linea: 2.9, Scroll: 3.1, Avalanche: 3.2, Starknet: 3.4, Bitcoin: 8.5, Ethereum: 26.0 };
const CHAIN_PRIO = Object.keys(CHAIN_GAS);
const VALUE_COLS = ['1', 'tvl', 'flow', 'pass', 'ch', 'age', 'is_eth'];
const ODDS_COLS = ['1', 'b_age_log', 'b_age_lin', 'b_tvl', 'cat', 'ch_max', 'g7', 'g7_neg', 'is_ver'];
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const sigmoid = (z) => (z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z)));
const dot = (w, x) => { let s = 0; for (let i = 0; i < w.length; i++) s += w[i] * x[i]; return s; };
const bySlug = (a, b) => (a.slug < b.slug ? -1 : 1);
const byDate = (a, b) => { const da = a.listed_at || '2019-01-01', db = b.listed_at || '2019-01-01'; return da < db ? -1 : da > db ? 1 : bySlug(a, b); };
const byTvl = (a, b) => b.tvl_usd - a.tvl_usd || bySlug(a, b);
const isFlowCategory = (cat) => cat !== null && FLOW_CATS.has(cat);
const r2 = (v) => +v.toFixed(2), r3 = (v) => +v.toFixed(3), r4 = (v) => +v.toFixed(4), isPassCategory = (c) => c !== null && PASS_CATS.has(c), regimeOf = (c) => (isFlowCategory(c) ? 'FLOW' : isPassCategory(c) ? 'PASS' : 'CORE'), fmtUsd = (v) => `$${Math.round(v).toLocaleString('en-US')}`, fmtSign = (v) => `${v >= 0 ? '+' : '-'}$${Math.abs(v).toFixed(2)}`;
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
const slugRoot = (p)=>String(p.slug || '').split('-')[0].toLowerCase();
const brandKey = (p)=>{ const t = slugRoot(p); return t.length < 3 || STOP_ROOTS.has(t) ? p.slug : t; };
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
const nonVersionExclusionReason = (p) => { if (p.category !== null && EXCL_CATS.has(p.category)) return `Category: ${p.category}`; if (WRAPPED_RE.test(p.name)) return 'Wrapped/staked asset'; for (const ex of EXCHANGES) if (p.name.startsWith(ex)) return `Exchange product (${ex})`; return null; }, exclusionReason = (p) => nonVersionExclusionReason(p) || (VERSION_RE.test(p.name) ? 'Versioned pool' : null);
function detectOwnChain(p) { if (p.category==='Chain') return 'Native Chain category — uses native chain coin'; const chs = p.chains || []; if (p.category==='Payments' && chs.length===1 && chs[0]==='Bitcoin') return 'Bitcoin payment rail — native BTC, no governance token'; const root = slugRoot(p); if (root.length >= 4) { for (const ch of chs) { const cw = String(ch).toLowerCase().split(/\s+/)[0]; if (cw.length >= 4 && (root===cw || root.startsWith(cw) || cw.startsWith(root))) return `Chain-native app on ${ch} — may share native chain token`; } } return null; }
function classifyUniverse(snap) { const wlSet = new Set(snap.watchlist), live = [], watchlist = [], early = [], quarantine = [], excluded = [], liveRoot = new Map(); for (const p of snap.protocols) { if (!hasTokenRecord(p)) continue; const r = slugRoot(p); if (r.length >= 3 && !STOP_ROOTS.has(r) && !liveRoot.has(r)) liveRoot.set(r, `${p.slug} (${p.symbol || p.gecko_id || 'mcap'})`); } const tag = (p, isWl)=>{ const oc = detectOwnChain(p), r = slugRoot(p); return { ...p, watchlist_member: isWl, parent_linked: !isWl && p.tvl_usd >= snap.floor_usd, own_chain: oc!==null, own_chain_reason: oc, sibling_token_note: r.length >= 3 && !STOP_ROOTS.has(r) ? liveRoot.get(r) || null : null }; }; for (const p of snap.protocols) { if (hasTokenRecord(p)) live.push(p); else if (wlSet.has(p.slug)) watchlist.push(tag(p, true)); else { const reason = exclusionReason(p); if (reason!==null) excluded.push({ ...p, exclusion_reason: reason, matched_live_sibling: null }); else early.push(tag(p, false)); } } const byReason = {}; for (const e of excluded) byReason[e.exclusion_reason] = (byReason[e.exclusion_reason] || 0) + 1; const ranked = watchlist.length + early.length, accounted = live.length + excluded.length + ranked; return { live, watchlist, early, quarantine, excluded, accounting: { total_snapshot: snap.protocols.length, traded_live: live.length, excluded_total: excluded.length, excluded_by_reason: byReason, quarantined_ge50m: 0, ranked_pre_token: ranked, watchlist_floor: watchlist.length, early_radar: early.length, parent_linked_ge50m: early.filter((p)=>p.parent_linked).length, own_chain_flagged: watchlist.concat(early).filter((p)=>p.own_chain).length, accounted_sum: accounted, exact_match: accounted===snap.protocols.length } }; }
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
function fitHuberRidge(X, y, delta, l2, iters = 40) {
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
const fitStdHuberRidge = (X, y, delta, l2, iters = 40) => standardizeFit(X, (Xs) => fitHuberRidge(Xs, y, delta, l2, iters));
function fitLogisticRidge(X, y, l2, iters = 40) {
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
function valueFeatures(p, asOf, _med, cols = VALUE_COLS) { const a = ageDays(asOf, p.listed_at), ay = a===null ? LEGACY_AGE_Y : a / 365.25, chs = p.chains || []; const f = { '1': 1, tvl: Math.log10(Math.max(1, p.tvl_usd)) - 7.5, flow: isFlowCategory(p.category) ? 1 : 0, pass: isPassCategory(p.category) ? 1 : 0, ch: Math.log1p(Math.max(1, chs.length)) - 1, age: Math.log1p(ay) - 1, is_eth: chs.includes('Ethereum') ? 1 : 0, g7: clamp(p.change_7d ?? 0, -50, 100) / 100 }; return cols.map((c)=>f[c]); }
const predictCondLog10 = (w, p, asOf, med, cols = VALUE_COLS)=>dot(w, valueFeatures(p, asOf, med, cols)) + Math.log10(Math.max(1, p.tvl_usd));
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
  let chSum = 0, chMax = -99;
  for (const c of chs) { const v = maps.chainRates[c] ? maps.chainRates[c].logit : maps.baseLogit; chSum += v; if (v > chMax) chMax = v; }
  const g7 = clamp(p.change_7d ?? 0, -50, 100) / 100;
  const f = { '1': 1, age_log: Math.log1p(ay) - 1.0, age_lin: ay - 1.5, b_age_log: Math.log1p(bAge) - 1.0, b_age_lin: bAge - 1.5, b_cnt: bCnt, b_tvl: bTvl, cat: catL, ch_mean: chSum / chs.length, ch_max: chMax, tvl: Math.log10(Math.max(1, p.tvl_usd)) - 7.5, tvl_gt50: p.tvl_usd >= 50_000_000 ? 1 : 0, g7, g7_neg: Math.min(0, g7), is_ver: VERSION_RE.test(p.name) ? 1 : 0 };
  return cols.map((c) => f[c]);
}
function fitCalibratedOdds(train, asOf, topo, cols, cfg) { const maps = buildOddsMaps(train, cfg.odds_cat_k, cfg.odds_chain_k); const w = fitStdLogisticRidge(train.map((p)=>oddsFeatures(p, asOf, topo, maps, cols)), train.map((p)=>(hasTokenRecord(p) ? 1 : 0)), cfg.odds_l2); return { maps, w, platt: { b: 0, a: 1 } }; }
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
    const pred = +(sl.reduce((s, z) => s + z.p, 0) / sl.length).toFixed(3), obs = +(sl.reduce((s, z) => s + z.y, 0) / sl.length).toFixed(3);
    return { n: sl.length, pred_mean: pred, obs_rate: obs, pred, obs };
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
function evaluateValueCandidate(liveClean, asOf, medAge, label, cols, delta, l2, kept, note, ratio = true) {
  const ord = liveClean.slice().sort((a, b) => (a.mcap_usd - b.mcap_usd) || bySlug(a, b));
  const folds = [[], [], [], [], []]; ord.forEach((p, i) => folds[i % 5].push(p));
  const fitPred = (tr, te) => {
    const X = tr.map((p) => valueFeatures(p, asOf, medAge, cols)), y = tr.map((p) => ratio ? Math.log10(p.mcap_usd / p.tvl_usd) : Math.log10(p.mcap_usd));
    const w = fitStdHuberRidge(X, y, delta, l2);
    return te.map((p) => Math.abs(Math.log10(p.mcap_usd) - (ratio ? predictCondLog10(w, p, asOf, medAge, cols) : dot(w, valueFeatures(p, asOf, medAge, cols)))));
  };
  const cvErrs = []; for (let k = 0; k < 5; k++) cvErrs.push(...fitPred(folds.flatMap((a, j) => (j === k ? [] : a)), folds[k]));
  const dated = liveClean.filter((p) => p.listed_at !== null).sort(byDate), sp = Math.floor(dated.length * 0.7);
  return { label, kept, note, cv: evalErrs(cvErrs), wf: evalErrs(fitPred(dated.slice(0, sp), dated.slice(sp))) };
}
function evaluateOddsCandidate(cohort, asOf, topo, label, cols, cfg, kept, note, l2Ovr = null) { const ord = cohort.slice().sort((a, b)=>((hasTokenRecord(a) ? 1 : 0) - (hasTokenRecord(b) ? 1 : 0)) || bySlug(a, b)), folds = [[], [], [], [], []]; ord.forEach((p, i)=>folds[i % 5].push(p)); const rc = l2Ovr===null ? cfg : { ...cfg, odds_l2: l2Ovr }; const run = (tr, te)=>{ const m = fitCalibratedOdds(tr, asOf, topo, cols, rc); return { yt: te.map((p)=>(hasTokenRecord(p) ? 1 : 0)), yp: te.map((p)=>predictCalibratedOdds(p, asOf, topo, m, cols)) }; }; const cvY = [], cvP = []; for (let f = 0; f < 5; f++) { const r = run(folds.flatMap((a, j)=>(j===f ? [] : a)), folds[f]); cvY.push(...r.yt); cvP.push(...r.yp); } const byDt = cohort.slice().sort(byDate), sp = Math.floor(byDt.length * 0.7), wf = run(byDt.slice(0, sp), byDt.slice(sp)); return { label, kept, note, cv_auc: r4(calcRocAuc(cvY, cvP)), cv_brier: r4(calcBrier(cvY, cvP)), cv_ece: r4(calcEce(cvY, cvP)), cv_bins: calcCalibrationBins(cvY, cvP, 5), wf_auc: r4(calcRocAuc(wf.yt, wf.yp)), wf_brier: r4(calcBrier(wf.yt, wf.yp)) }; }
const MECHS = [ ['Dexs|Liquidity Manager', 18, 12, 'seed LP + 4 swaps', 'rebalance LP & route 15% volume'], ['Derivatives|Interest Rate Derivatives', 18, 12, 'post margin w/ maker volume', 'roll hedged maker orders on 2 books'], ['Basis Trading', 14, 11, 'mint & stake basis receipt', 'check funding spread & compound'], ['Lending|Uncollateralized Lending', 9, 9, 'supply collateral & borrow <=45% LTV', 'check health (>1.8) & compound yield'], ['CDP|Dual-Token Stablecoin|Stablecoin Wrapper', 10, 9, 'mint stablecoin <=45% LTV into stability pool', 'audit CR & compound rewards'], ['RWA', 8, 8, 'mint & hold RWA receipt', 'verify NAV accrual & log snapshots'], ['Risk Curators|Onchain Capital Allocator', 8, 8, 'allocate USDC/ETH to curated vault', 'review curator weights & harvest'], ['Restaking|Staking Pool|Collateral Markets', 9, 9, 'delegate LST/LRT to operator vault', 'verify uptime & points epochs'], ['Prediction Market', 16, 12, 'place balanced maker limits across 3 books', 'rotate settled proceeds into active books'], ['Payments', 6, 10, 'open payment channel & route transfers', 'rebalance channel & log routing fees'], ['Chain', 12, 12, 'bridge gas & run swaps + lending', 'run 3 contract calls across dApps'], ['Anchor BTC|Decentralized BTC', 12, 10, 'mint BTC receipt into native pool', 'verify peg & compound BTC yield'], ['Yield|Yield Aggregator|Farm|Leveraged Farming', 10, 9, 'deposit into auto-compounding vault', 'compound rewards & check TVL'], ]; const categoryMechanic = (cat, name, pr)=>{ for (const [k, slip, epochMin, verb, cad] of MECHS) if (k.split('|').includes(cat)) return { slip, epochMin, verb: `${verb} on ${name} (${pr})`, cad };
 return { slip: 10, epochMin: 9, verb: `deploy into ${name} ${cat} contract (${pr})`, cad: 'keep active balance & log snapshots' };
};
function buildFarmPlan(p, impliedUsd, condUsd, odds, params) { const cap = Math.max(100, Number(params.capital_usd) || DEFAULT_CFG.capital_usd); const pool = clamp(Number(params.airdrop_pool_pct) || DEFAULT_CFG.airdrop_pool_pct, 1, 20) / 100; const hold = clamp(Number(params.hold_days ?? params.window_days) || DEFAULT_CFG.hold_days, 14, 365); const dil = clamp(Number(params.dilution ?? 1), 0.25, 5), tbill = clamp(Number(params.tbill_apr_pct ?? DEFAULT_CFG.tbill_apr_pct), 0, 15); const yOff = clamp(Number(params.yield_offset_pct ?? DEFAULT_CFG.yield_offset_pct), 0, tbill); const hMult = clamp(Number(params.hours_mult ?? DEFAULT_CFG.hours_mult), 0.25, 4), minHr = Number(params.min_net_per_hour ?? DEFAULT_CFG.min_net_per_hour); const cat = p.category || 'DeFi', isFlow = isFlowCategory(cat), isPass = isPassCategory(cat), yb = YIELD_CATS.has(cat), oc = !!p.own_chain; const effOpp = (yb ? Math.max(0, tbill - yOff) : tbill) / 100; const chs = (p.chains && p.chains.length ? p.chains : ['Ethereum']).slice().sort((a, b)=>{ const ia = CHAIN_PRIO.indexOf(a), ib = CHAIN_PRIO.indexOf(b); return (ia===-1 ? 99 : ia) - (ib===-1 ? 99 : ib) || (a < b ? -1 : 1); }); const pr = chs[0], cSec = chs.length > 1 ? chs[1] : null, cSecGas = cSec ? (CHAIN_GAS[cSec] || 3.8) * 0.55 : 0; const useSec = cSec!==null && (cSecGas <= 4.5 || cap >= 10000), sec = useSec ? cSec : null; const bGas = CHAIN_GAS[pr] || 3.8, sGas = useSec ? cSecGas : 0, mech = categoryMechanic(cat, p.name, pr); const slip = r2((cap * mech.slip) / 10000), gas = r2(bGas + sGas), direct = r2(gas + slip), opp = r2(cap * effOpp * (hold / 365)), totCost = r2(direct + opp); const effTvl = Math.max(1, p.tvl_usd * dil + cap), prSh = cap / effTvl, prGross = r2(prSh * impliedUsd * pool), prNet = r2(prGross - totCost); const gamma = oc ? 0 : isFlow ? 0.55 : isPass ? 0.42 : 0.48, maxM = oc ? 1 : isFlow ? 12 : isPass ? 6 : 8; const pm = r2(oc ? 1 : clamp(Math.pow(Math.max(1, effTvl / 15_000_000), gamma), 1, maxM)); const eSh = prSh * pm, gEv = r2(eSh * impliedUsd * pool), gCond = r2(eSh * condUsd * pool), netEv = r2(gEv - totCost), netCond = r2(gCond - totCost); const ep = Math.max(2, Math.round(hold / 14)), s4m = sec ? 10 : 6; const tx1 = 2, tx2 = isFlow ? 5 : 2, tx3 = ep * 2, tx4 = sec ? 2 : 0, tx6 = 3, txN = tx1 + tx2 + tx3 + tx4 + tx6; const bHrs = (36 + ep * mech.epochMin + s4m) / 60, aHrs = r2(bHrs * hMult), netHr = r2(netEv / Math.max(0.25, aHrs)); const edge = (impliedUsd * pool * pm) / effTvl - effOpp * (hold / 365) - mech.slip / 10000; const beCap = edge > 0 ? Math.ceil(gas / edge) : null; const beFdv = eSh > 0 && odds > 0 ? Math.round(totCost / (eSh * pool * odds)) : null; const bePool = eSh > 0 && impliedUsd > 0 ? r2((totCost / (eSh * impliedUsd)) * 100) : null; const recCap = bGas >= 15 ? 10000 : p.tvl_usd >= 200e6 ? 5000 : 2500; const tier = recCap >= 10000 ? 'Desk ($10k)' : recCap >= 5000 ? 'Active ($5k)' : 'Standard ($2.5k)'; const dCost = r2(gas + (recCap * mech.slip) / 10000 + recCap * effOpp * (hold / 365)); const dNet = r2((recCap / Math.max(1, p.tvl_usd * dil + recCap)) * pm * impliedUsd * pool - dCost), dHr = r2(dNet / Math.max(0.25, aHrs)); const verdict = oc ? (netEv > 0 && netHr >= minHr ? 'WATCH' : 'SKIP') : (netEv > 0 && netHr >= minHr ? 'FARM' : netEv > -12 || (netCond > 15 && odds >= 0.45) ? 'WATCH' : 'SKIP'); const oppLbl = yb ? `${(effOpp * 100).toFixed(1)}% net of ${tbill.toFixed(1)}% T-bill` : `${tbill.toFixed(1)}% T-bill hurdle`; const g1 = r2(bGas * 0.3), g2 = r2(bGas * 0.35 + slip), g3 = r2(bGas * 0.2), g4 = r2(sGas), g6 = r2(Math.max(0, direct - g1 - g2 - g3 - g4)); const secAct = sec ? `Bridge ${fmtUsd(cap * 0.2)} to ${sec} for secondary ${p.name} leg` : cSec ? `Stay single-chain on ${pr} (skip $${cSecGas.toFixed(2)} ${cSec} gas) & log ${p.name} snapshots` : `Log ${p.name} epoch snapshots on ${pr} & verify points tier`; const s5Act = oc ? `Native-chain caveat [${p.own_chain_reason || 'own chain'}]: pro-rata ${fmtSign(netEv)} w/ 1.0x points cap; non-farmable unless standalone token launches` : verdict==='SKIP' ? `Dilution gate (${tier}): active ${fmtSign(netEv)} vs pro-rata ${fmtSign(prNet)}; needs ${bePool ?? '>20'}% pool or ${beCap ? fmtUsd(beCap) : 'tiered points'}` : `Hold ${hold}d (${oppLbl}; ${tier}, ${pm}x points vs pro-rata ${fmtSign(prNet)}${recCap > cap && dHr >= minHr ? `; ${tier} nets +$${dHr.toFixed(1)}/hr` : ''}); exit if TVL drops >35%/7d`; const beNote = beFdv ? `BE FDV $${(beFdv / 1e6).toFixed(1)}M / ${bePool}% pool` : `BE pool ${bePool ?? '-'}%`; const mk = (step, title, action, tx_count, gas_usd, cost, time_min, time)=>({ step, title, action, tx_count, gas_usd, cost, time_min, time, text: `Step ${step} — ${title}: ${action} (${tx_count} tx; Cost: ${cost}; Time: ${time}).` }); const steps = [ mk(1, `Fund ${pr} wallet`, `Bridge ${fmtUsd(cap)} + $${Math.ceil(gas * 2)} gas buffer to ${pr} on a fresh address`, tx1, g1, `$${g1.toFixed(2)} gas`, 10, '10m'), mk(2, `Open ${cat} position`, `Deploy ${fmtUsd(cap)} to ${mech.verb}`, tx2, g2, `$${g2.toFixed(2)} gas+slip`, 12, '12m'), mk(3, `${ep}-epoch cadence`, `Every 14d (${ep}x): ${mech.cad} on ${p.name}`, tx3, g3, `$${g3.toFixed(2)} gas`, ep * mech.epochMin, `${ep * mech.epochMin}m`), mk(4, sec ? `Add ${sec} leg` : 'Audit snapshots', secAct, tx4, g4, g4 > 0 ? `$${g4.toFixed(2)} gas` : '$0.00 fee', s4m, `${s4m}m`), mk(5, oc ? 'Native-chain gate' : verdict==='SKIP' ? `Capital gate (${hold}d)` : `Hold ${hold}d (${tier})`, s5Act, 0, 0, `$${opp.toFixed(2)} T-bill`, 0, `${hold}d hold`), mk(6, `Claim & exit (${verdict})`, `Claim on verified ${p.name} domain, revoke approvals; settle ${fmtSign(netEv)} (${fmtSign(netHr)}/hr, ${beNote})`, tx6, g6, `$${g6.toFixed(2)} gas`, 14, '14m'), ]; return { primary_chain: pr, secondary_chain: sec, capital_usd: cap, capital_tier: tier, recommended_capital_usd: recCap, hold_days: hold, tx_count: txN, yield_bearing: yb, own_chain_capped: oc, tbill_apr_pct: tbill, eff_opp_apr_pct: r2(effOpp * 100), opp_label: oppLbl, tvl_share_bps: r4(prSh * 10000), eff_share_bps: r4(eSh * 10000), points_mult: pm, pro_rata_gross_ev_usd: prGross, pro_rata_net_ev_usd: prNet, gross_ev_usd: gEv, gross_cond_usd: gCond, gas_usd: gas, slippage_usd: slip, direct_cost_usd: direct, opp_cost_usd: opp, total_cost_usd: totCost, net_ev_usd: netEv, net_cond_usd: netCond, active_hours: aHrs, net_per_hour: netHr, desk_net_ev_usd: dNet, desk_net_per_hour: dHr, breakeven_capital_usd: beCap, breakeven_fdv_usd: beFdv, breakeven_pool_pct: bePool, verdict, farm_params: { primary_chain: pr, secondary_chain: sec, base_gas_usd: r2(bGas), sec_gas_usd: r2(sGas), slip_bps: mech.slip, base_active_hours: r2(bHrs), yield_bearing: yb, tbill_apr_pct: tbill, points_mult: pm, tx_count: txN }, steps, }; }
function verifyIntegrity(radar) {
  const refitW = fitStdHuberRidge(radar.cal_peers.map((p) => valueFeatures(p, radar.as_of, radar.med_age_days, VALUE_COLS)), radar.cal_peers.map((p) => Math.log10(p.mcap_usd / p.tvl_usd)), radar.cfg.huber_delta, radar.cfg.value_l2);
  const cvCheck = evaluateValueCandidate(radar.cal_peers, radar.as_of, radar.med_age_days, 'live', VALUE_COLS, radar.cfg.huber_delta, radar.cfg.value_l2, true, '', true);
  let mismatches = 0, monotonic = true;
  for (let i = 0; i < radar.rows.length; i++) {
    const r = radar.rows[i];
    const cond = Math.max(1, Math.round(10 ** predictCondLog10(refitW, r, radar.as_of, radar.med_age_days, VALUE_COLS)));
    const ev = Math.max(1, Math.round(cond * (r.token_odds ** radar.cfg.odds_weight)));
    if (cond !== r.conditional_value_usd || ev !== r.implied_value_usd) mismatches++;
    if (i > 0 && r.implied_value_usd > radar.rows[i - 1].implied_value_usd) monotonic = false;
  }
  const c = radar.counts, accounted = c.ranked + c.quarantine + c.live + c.excluded, sel = radar.validation.value.find((v) => v.kept);
  const cvOk = !!sel && cvCheck.cv.med_x === sel.cv.med_x && cvCheck.wf.med_x === sel.wf.med_x;
  return { ok: !mismatches && monotonic && accounted === c.total && c.quarantine === 0 && cvOk, mismatches, monotonic, cvOk, accounted, total: c.total, watchlist: c.watchlist, refit_slope: r3(1 + refitW[1]) };
}
const api = { MODEL_VERSION, DEFAULT_CFG, CHAIN_GAS, CHAIN_PRIO, FLOW_CATS, PASS_CATS, YIELD_CATS, VALUE_COLS, ODDS_COLS, clamp, sigmoid, dot, quantile, median, mulberry32, ageDays, hasTokenRecord, brandKey, buildBrandTopology, isFlowCategory, isPassCategory, regimeOf, nonVersionExclusionReason, exclusionReason, detectOwnChain, classifyUniverse, fitHuberRidge, fitStdHuberRidge, fitLogisticRidge, fitStdLogisticRidge, valueFeatures, predictCondLog10, buildOddsMaps, oddsFeatures, fitCalibratedOdds, predictCalibratedOdds, calcRocAuc, calcBrier, calcEce, calcCalibrationBins, starterLog10, evalErrs, evaluateValueCandidate, evaluateOddsCandidate, buildFarmPlan, verifyIntegrity, };
if (typeof globalThis !== 'undefined') globalThis.RadarEngine = api;
if (typeof module !== 'undefined' && module.exports) module.exports = api;
