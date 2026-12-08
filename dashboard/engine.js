'use strict';
// Unified Token Launch Radar Engine (Node 22 + Browser, zero dependencies).
// All valuation, odds, held-out CV/walk-forward, bootstrap, and farm-economics code
// lives here so dossier.json contains 100% of the audited model with zero truncation.

const MODEL_VERSION = 'huber-odds-v3';
const DAY_MS = 86_400_000;
const VERSION_RE = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_RE = /\b(wrapped|staked|staking)\b/i;
const EXCL_CATS = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const EXCHANGES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
const YIELD_CATS = new Set(['Lending', 'CDP', 'Yield', 'Yield Aggregator', 'RWA', 'Risk Curators', 'Onchain Capital Allocator', 'Basis Trading', 'Restaking', 'Staking Pool', 'Collateral Markets', 'Farm', 'Leveraged Farming']);

const DEFAULT_CFG = {
  huber_delta: 0.45, tvl_l2: 3.0, aux_l2: 8.0, odds_l2: 3.5, odds_cat_k: 12.0, odds_weight: 1.0,
  bootstrap_draws: 80, bootstrap_seed: 0x52414441, capital_usd: 2500, airdrop_pool_pct: 5.0,
  hold_days: 60, opp_apy_yield_pct: 1.5, opp_apy_idle_pct: 4.5,
};
const CHAIN_GAS = { Base: 2.2, Arbitrum: 2.6, Optimism: 2.4, Solana: 1.6, Sui: 1.8, Polygon: 2.1, Avalanche: 3.4, Binance: 2.8, Scroll: 3.2, Linea: 3.0, Starknet: 3.5, Ink: 2.3, Sonic: 1.9, Hyperliquid: 2.5, Ethereum: 28.0 };
const CHAIN_PRIO = ['Base', 'Arbitrum', 'Solana', 'Optimism', 'Sui', 'Polygon', 'Ink', 'Sonic', 'Linea', 'Scroll', 'Binance', 'Avalanche', 'Starknet', 'Ethereum'];

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const sigmoid = (z) => (z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z)));
const dot = (w, x) => { let s = 0; for (let i = 0; i < w.length; i++) s += w[i] * x[i]; return s; };
const quantile = (s, q) => { if (!s.length) return 0; const p = (s.length - 1) * q, lo = Math.floor(p); return s[lo] + (s[Math.min(s.length - 1, lo + 1)] - s[lo]) * (p - lo); };
const median = (a) => (a.length ? quantile(a.slice().sort((x, y) => x - y), 0.5) : 0);
const mulberry32 = (seed) => { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };

function ageDays(asOf, listedAt) {
  if (!listedAt) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`), b = Date.parse(`${listedAt}T00:00:00Z`);
  return Number.isFinite(a) && Number.isFinite(b) ? Math.max(0, Math.floor((a - b) / DAY_MS)) : null;
}
const hasTokenRecord = (p) => p.gecko_id !== null || p.symbol !== null || (p.mcap_usd !== null && p.mcap_usd > 0);
function exclusionReason(p) {
  if (p.category !== null && EXCL_CATS.has(p.category)) return `Category: ${p.category}`;
  if (VERSION_RE.test(p.name)) return 'Versioned pool';
  if (WRAPPED_RE.test(p.name)) return 'Wrapped/staked asset';
  for (const ex of EXCHANGES) if (p.name.startsWith(ex)) return `Exchange product (${ex})`;
  return null;
}

function classifyUniverse(snapshot) {
  const wl = new Set(snapshot.watchlist), live = [], watchlist = [], early = [], quarantine = [], excluded = [];
  for (const p of snapshot.protocols) {
    if (hasTokenRecord(p)) { live.push(p); continue; }
    if (wl.has(p.slug)) { watchlist.push(p); continue; }
    const r = exclusionReason(p);
    if (r !== null) { excluded.push({ ...p, exclusion_reason: r }); continue; }
    if (p.tvl_usd >= snapshot.floor_usd) quarantine.push({ ...p, quarantine_reason: 'Watchlist parentProtocol rule (>= $50M)' });
    else early.push(p);
  }
  return { live, watchlist, early, quarantine, excluded };
}

function solveLinear(A, b) {
  const d = b.length, aug = A.map((r, i) => r.concat([b[i]]));
  for (let c = 0; c < d; c++) {
    let piv = c;
    for (let r = c + 1; r < d; r++) if (Math.abs(aug[r][c]) > Math.abs(aug[piv][c])) piv = r;
    if (piv !== c) { const t = aug[c]; aug[c] = aug[piv]; aug[piv] = t; }
    const div = aug[c][c]; if (Math.abs(div) < 1e-12) continue;
    for (let k = c; k <= d; k++) aug[c][k] /= div;
    for (let r = 0; r < d; r++) if (r !== c) { const f = aug[r][c]; for (let k = c; k <= d; k++) aug[r][k] -= f * aug[c][k]; }
  }
  return aug.map((r) => r[d]);
}

function fitHuberRidge(X, y, delta, l2Vec, iters = 35) {
  const n = y.length, d = X[0].length, wt = new Array(n).fill(1);
  let w = new Array(d).fill(0);
  for (let it = 0; it < iters; it++) {
    const A = Array.from({ length: d }, () => new Array(d).fill(0)), b = new Array(d).fill(0);
    for (let i = 0; i < n; i++) {
      const wi = wt[i], xi = X[i], yi = y[i];
      for (let j = 0; j < d; j++) { b[j] += wi * xi[j] * yi; for (let k = 0; k < d; k++) A[j][k] += wi * xi[j] * xi[k]; }
    }
    for (let j = 0; j < d; j++) A[j][j] += l2Vec[j] || 0;
    w = solveLinear(A, b);
    for (let i = 0; i < n; i++) { const r = Math.abs(y[i] - dot(w, X[i])); wt[i] = r <= delta ? 1 : delta / r; }
  }
  return w;
}

function fitLogisticRidge(X, y, l2, iters = 30) {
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

function valueFeatures(p, asOf, medAge, cols) {
  const a = ageDays(asOf, p.listed_at), ay = (a === null ? medAge : a) / 365.25;
  const m = { '1': 1, tvl: Math.log10(Math.max(1, p.tvl_usd)) - 7.5, g7: clamp(p.change_7d ?? 0, -50, 100) / 100, age: Math.log1p(ay) - 1, ch: Math.log1p(Math.max(1, p.chains.length)) - 1 };
  return cols.map((c) => m[c]);
}

function buildCategoryOddsMap(train, catK) {
  let posT = 0; const cnt = {};
  for (const p of train) {
    const pos = hasTokenRecord(p) ? 1 : 0; posT += pos;
    const c = p.category || 'Other';
    if (!cnt[c]) cnt[c] = { pos: 0, total: 0 };
    cnt[c].pos += pos; cnt[c].total += 1;
  }
  const br = train.length ? posT / train.length : 0.5, rates = {};
  for (const [cat, c] of Object.entries(cnt)) {
    const s = clamp((c.pos + catK * br) / (c.total + catK), 0.05, 0.95);
    rates[cat] = { shrunk_rate: s, logit: Math.log(s / (1 - s)), pos: c.pos, total: c.total };
  }
  const bc = clamp(br, 0.05, 0.95);
  return { baseRate: br, baseLogit: Math.log(bc / (1 - bc)), rates };
}

function oddsFeatures(p, asOf, medAge, cm, cols) {
  const a = ageDays(asOf, p.listed_at), ay = (a === null ? medAge : a) / 365.25;
  const ci = cm.rates[p.category || 'Other'];
  const m = { '1': 1, age: Math.log1p(ay) - 1, cat: ci ? ci.logit : cm.baseLogit, tvl: Math.log10(Math.max(1, p.tvl_usd)) - 7.5, g7: clamp(p.change_7d ?? 0, -50, 100) / 100 };
  return cols.map((c) => m[c]);
}

function calcRocAuc(yt, yp) {
  const pairs = yp.map((p, i) => [p, yt[i]]).sort((a, b) => a[0] - b[0]);
  const np = yt.reduce((a, y) => a + (y === 1 ? 1 : 0), 0), nn = yt.length - np;
  if (!np || !nn) return 0.5;
  let rs = 0;
  for (let i = 0; i < pairs.length;) {
    let j = i; while (j < pairs.length && pairs[j][0] === pairs[i][0]) j++;
    const avg = (i + 1 + j) / 2;
    for (let k = i; k < j; k++) if (pairs[k][1] === 1) rs += avg;
    i = j;
  }
  return (rs - (np * (np + 1)) / 2) / (np * nn);
}
const calcBrier = (yt, yp) => yt.reduce((s, y, i) => s + (y - yp[i]) ** 2, 0) / Math.max(1, yt.length);
const starterLog10 = (p, asOf) => Math.log10(Math.max(1, p.tvl_usd * 0.25 * (1 + (clamp(p.change_7d ?? 0, -60, 120) / 100) * 0.5) * (0.6 + (Math.min(ageDays(asOf, p.listed_at) ?? 365, 1095) / 1095) * 0.4)));
const evalErrs = (e) => { const s = e.slice().sort((a, b) => a - b); return { med_x: +(10 ** quantile(s, 0.5)).toFixed(2), geom_x: +(10 ** (e.reduce((a, b) => a + b, 0) / Math.max(1, e.length))).toFixed(2), p80_log10: +quantile(s, 0.8).toFixed(3) }; };

const bySlug = (a, b) => (a.slug < b.slug ? -1 : 1);
const byDate = (a, b) => (a.listed_at < b.listed_at ? -1 : a.listed_at > b.listed_at ? 1 : bySlug(a, b));
const byTvl = (a, b) => b.tvl_usd - a.tvl_usd || bySlug(a, b);
const byEv = (a, b) => b.ev - a.ev || b.tvl - a.tvl || bySlug(a, b);

function evaluateValueCandidate(liveClean, asOf, medAge, label, cols, catK, delta, l2Vec, kept, note) {
  const ord = liveClean.slice().sort((a, b) => (a.mcap_usd - b.mcap_usd) || bySlug(a, b));
  const folds = [[], [], [], [], []]; ord.forEach((p, i) => folds[i % 5].push(p));
  const run = (tr, te) => {
    const Xtr = tr.map((p) => valueFeatures(p, asOf, medAge, cols)), ytr = tr.map((p) => Math.log10(p.mcap_usd));
    const w = fitHuberRidge(Xtr, ytr, delta, l2Vec), cadj = {};
    if (catK > 0) {
      const byC = {}; tr.forEach((p, i) => { const c = p.category || 'Other'; (byC[c] = byC[c] || []).push(ytr[i] - dot(w, Xtr[i])); });
      for (const [c, rs] of Object.entries(byC)) cadj[c] = (rs.length / (rs.length + catK)) * median(rs);
    }
    return te.map((p) => Math.abs(Math.log10(p.mcap_usd) - (dot(w, valueFeatures(p, asOf, medAge, cols)) + (cadj[p.category || 'Other'] || 0))));
  };
  const cv = []; for (let f = 0; f < 5; f++) cv.push(...run(folds.flatMap((a, j) => (j === f ? [] : a)), folds[f]));
  const dt = liveClean.filter((p) => p.listed_at).sort(byDate), sp = Math.floor(dt.length * 0.7);
  return { label, kept, note, cv: evalErrs(cv), wf: evalErrs(run(dt.slice(0, sp), dt.slice(sp))) };
}

function evaluateOddsCandidate(cleanDated, asOf, medAge, label, cols, catK, l2, kept, note) {
  const ord = cleanDated.slice().sort((a, b) => ((hasTokenRecord(a) ? 1 : 0) - (hasTokenRecord(b) ? 1 : 0)) || bySlug(a, b));
  const folds = [[], [], [], [], []]; ord.forEach((p, i) => folds[i % 5].push(p));
  const run = (tr, te) => {
    const cm = buildCategoryOddsMap(tr, catK), w = fitLogisticRidge(tr.map((p) => oddsFeatures(p, asOf, medAge, cm, cols)), tr.map((p) => (hasTokenRecord(p) ? 1 : 0)), l2);
    return { yt: te.map((p) => (hasTokenRecord(p) ? 1 : 0)), yp: te.map((p) => sigmoid(dot(w, oddsFeatures(p, asOf, medAge, cm, cols)))) };
  };
  const cvY = [], cvP = [];
  for (let f = 0; f < 5; f++) { const r = run(folds.flatMap((a, j) => (j === f ? [] : a)), folds[f]); cvY.push(...r.yt); cvP.push(...r.yp); }
  const bd = cleanDated.slice().sort(byDate), sp = Math.floor(bd.length * 0.7), wf = run(bd.slice(0, sp), bd.slice(sp));
  return { label, kept, note, cv_auc: +calcRocAuc(cvY, cvP).toFixed(3), cv_brier: +calcBrier(cvY, cvP).toFixed(3), wf_auc: +calcRocAuc(wf.yt, wf.yp).toFixed(3), wf_brier: +calcBrier(wf.yt, wf.yp).toFixed(3) };
}

function buildFarmPlan(p, impliedUsd, condUsd, odds, params) {
  const cap = Math.max(100, Number(params.capital_usd) || DEFAULT_CFG.capital_usd);
  const pool = clamp(Number(params.airdrop_pool_pct) || DEFAULT_CFG.airdrop_pool_pct, 1, 20) / 100;
  const hold = clamp(Number(params.hold_days) || DEFAULT_CFG.hold_days, 14, 180);
  const cat = p.category || 'DeFi', yb = YIELD_CATS.has(cat);
  const oppApy = (yb ? (params.opp_apy_yield_pct ?? DEFAULT_CFG.opp_apy_yield_pct) : (params.opp_apy_idle_pct ?? DEFAULT_CFG.opp_apy_idle_pct)) / 100;

  const chs = (p.chains && p.chains.length ? p.chains : ['Ethereum']).slice().sort((a, b) => {
    const ia = CHAIN_PRIO.indexOf(a), ib = CHAIN_PRIO.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || (a < b ? -1 : 1);
  });
  const primary = chs[0], secondary = chs.length > 1 ? chs[1] : null;
  const bGas = CHAIN_GAS[primary] || 4.2, sGas = secondary ? (CHAIN_GAS[secondary] || 4.2) * 0.55 : 0;
  const slipBps = cat === 'Dexs' || cat === 'Derivatives' || cat === 'Basis Trading' ? 22 : cat === 'Lending' || cat === 'CDP' || cat === 'Yield' || cat === 'Yield Aggregator' ? 10 : 8;

  const slipUsd = +((cap * slipBps) / 10000).toFixed(2), gasUsd = +(bGas + sGas).toFixed(2);
  const directUsd = +(gasUsd + slipUsd).toFixed(2), oppUsd = +(cap * oppApy * (hold / 365)).toFixed(2), totalCost = +(directUsd + oppUsd).toFixed(2);
  const share = cap / Math.max(1, p.tvl_usd);
  const grossEv = +(share * impliedUsd * pool).toFixed(2), grossCond = +(share * condUsd * pool).toFixed(2);
  const netEv = +(grossEv - totalCost).toFixed(2), netCond = +(grossCond - totalCost).toFixed(2);

  const setupM = secondary ? 28 : 20, epochs = Math.max(2, Math.round(hold / 14)), epM = cat === 'Dexs' || cat === 'Derivatives' ? 14 : 9;
  const hrs = +((setupM + epochs * epM + 15) / 60).toFixed(2), netHr = +(netEv / Math.max(0.25, hrs)).toFixed(2);
  const edge = (impliedUsd * pool) / Math.max(1, p.tvl_usd) - oppApy * (hold / 365) - slipBps / 10000;
  const beUsd = edge > 0 ? Math.ceil(gasUsd / edge) : null;
  const verdict = netEv > 0 && netHr >= 8 ? 'FARM' : netEv > -6 || (netCond > 10 && odds >= 0.45) ? 'WATCH' : 'SKIP';

  const verb = cat === 'Dexs' ? `seed concentrated LP on ${p.name} (${primary}) and execute 4 organic swaps`
    : cat === 'Lending' || cat === 'CDP' ? `supply collateral on ${p.name} (${primary}) and borrow at <=45% LTV`
    : cat === 'Derivatives' || cat === 'Basis Trading' ? `post margin on ${p.name} (${primary}) with delta-neutral maker volume`
    : cat === 'RWA' ? `mint and hold the yield-bearing RWA token on ${p.name} (${primary})`
    : cat === 'Risk Curators' || cat === 'Onchain Capital Allocator' ? `allocate USDC/ETH to ${p.name}'s deepest vault on ${primary}`
    : `deposit principal into ${p.name}'s primary liquidity vault on ${primary}`;
  const cad = cat === 'Dexs' || cat === 'Derivatives' ? `rotate 15% volume across 2 pools every 14d (${epochs} epochs)` : `compound yield and top up $25 every 14d (${epochs} epochs)`;
  const secA = secondary ? `Bridge $${Math.round(cap * 0.2)} to ${secondary} for one secondary ${p.name} deposit.` : `Log ${p.name} epoch snapshots on ${primary} and verify wallet eligibility.`;
  const cS = `$${cap.toLocaleString('en-US')}`, nS = `${netEv >= 0 ? '+' : ''}$${netEv.toFixed(2)}`, hS = `${netHr >= 0 ? '+' : ''}$${netHr.toFixed(2)}/hr`;
  const oppLbl = yb ? `${(oppApy * 100).toFixed(1)}% spread` : `${(oppApy * 100).toFixed(1)}% idle APY`;
  const mk = (i, title, action, cost, time) => ({ title, action, cost, time, text: `Step ${i} — ${title}: ${action} (Cost: ${cost}; Time: ${time}).` });
  const steps = [
    mk(1, `Fund wallet on ${primary}`, `Bridge ${cS} plus $${Math.ceil(gasUsd * 2)} gas buffer to ${primary} on an isolated address`, `$${(bGas * 0.35).toFixed(2)} gas`, '10 min setup'),
    mk(2, `Open core ${cat} position`, `Deploy ${cS} to ${verb}`, `$${(bGas * 0.4 + slipUsd).toFixed(2)} gas+slip`, `${setupM - 10} min setup`),
    mk(3, `Keep ${epochs}-epoch cadence`, `Maintain active balance and ${cad} on ${p.name}`, `$${(bGas * 0.15).toFixed(2)} epoch gas`, `${epM} min / 14d`),
    mk(4, secondary ? `Add ${secondary} footprint` : 'Audit epoch snapshots', secA, secondary ? `$${sGas.toFixed(2)} gas` : '$0 direct fee', secondary ? '12 min once' : '8 min once'),
    mk(5, `Hold ${hold}d with TVL stop`, `Hold ${hold}d (${oppLbl}); exit early if ${p.name} TVL drops >35% in 7d`, `$${oppUsd.toFixed(2)} ${yb ? 'drag' : 'opp'}`, `${hold}d hold`),
    mk(6, `Claim, revoke & audit (${verdict})`, `Verify claim on ${p.name}'s official domain, revoke approvals, settle ${nS} net (${hS})`, `$${(bGas * 0.1).toFixed(2)} claim gas`, '15 min exit'),
  ];
  return { primary_chain: primary, secondary_chain: secondary, capital_usd: cap, hold_days: hold, yield_bearing: yb, opp_label: oppLbl, tvl_share_bps: +(share * 10000).toFixed(4), gross_ev_usd: grossEv, gross_cond_usd: grossCond, gas_usd: gasUsd, slippage_usd: slipUsd, direct_cost_usd: directUsd, opp_cost_usd: oppUsd, total_cost_usd: totalCost, net_ev_usd: netEv, net_cond_usd: netCond, active_hours: hrs, net_per_hour: netHr, breakeven_capital_usd: beUsd, verdict, steps };
}

function computeBootstrapRanges(scored, liveClean, asOf, medAge, cols, l2Vec, p80, cfg) {
  const rng = mulberry32(cfg.bootstrap_seed), n = liveClean.length;
  const Xa = liveClean.map((p) => valueFeatures(p, asOf, medAge, cols)), ya = liveClean.map((p) => Math.log10(p.mcap_usd));
  const vS = scored.map(() => []), rS = scored.map(() => []);
  for (let d = 0; d < cfg.bootstrap_draws; d++) {
    const Xb = [], yb = [];
    for (let i = 0; i < n; i++) { const k = Math.floor(rng() * n); Xb.push(Xa[k]); yb.push(ya[k]); }
    const wb = fitHuberRidge(Xb, yb, cfg.huber_delta, l2Vec, 20);
    const dr = scored.map((r, idx) => { const ev = Math.max(1, Math.round((10 ** dot(wb, r.vf)) * (r.token_odds ** cfg.odds_weight))); vS[idx].push(ev); return { idx, ev, tvl: r.tvl_usd, slug: r.slug }; });
    dr.sort((a, b) => b.ev - a.ev || b.tvl - a.tvl || (a.slug < b.slug ? -1 : 1));
    dr.forEach((it, r) => rS[it.idx].push(r + 1));
  }
  const sp = Math.min(0.45, p80 * 0.55);
  scored.forEach((r, i) => {
    const vs = vS[i].sort((a, b) => a - b), rs = rS[i].sort((a, b) => a - b);
    r.p10_value_usd = Math.max(1, Math.round(Math.min(quantile(vs, 0.1), r.implied_value_usd / (10 ** sp))));
    r.p90_value_usd = Math.max(r.p10_value_usd + 1, Math.round(Math.max(quantile(vs, 0.9), r.implied_value_usd * (10 ** sp))));
    r.rank_lo = Math.round(quantile(rs, 0.1)); r.rank_hi = Math.round(quantile(rs, 0.9));
  });
}

function verifyIntegrity(radar) {
  const cols = ['1', 'tvl', 'g7', 'age', 'ch'], l2v = [0, radar.cfg.tvl_l2, radar.cfg.aux_l2, radar.cfg.aux_l2, radar.cfg.aux_l2];
  const rw = fitHuberRidge(radar.cal_peers.map((p) => valueFeatures(p, radar.as_of, radar.med_age_days, cols)), radar.cal_peers.map((p) => Math.log10(p.mcap_usd)), radar.cfg.huber_delta, l2v);
  const cv = evaluateValueCandidate(radar.cal_peers, radar.as_of, radar.med_age_days, 'live', cols, 0, radar.cfg.huber_delta, l2v, true, '');
  let mismatches = 0, monotonic = true;
  for (let i = 0; i < radar.rows.length; i++) {
    const r = radar.rows[i], cond = Math.max(1, Math.round(10 ** dot(rw, valueFeatures(r, radar.as_of, radar.med_age_days, cols))));
    const ev = Math.max(1, Math.round(cond * (r.token_odds ** radar.cfg.odds_weight)));
    if (cond !== r.conditional_value_usd || ev !== r.implied_value_usd) mismatches++;
    if (i > 0 && r.implied_value_usd > radar.rows[i - 1].implied_value_usd) monotonic = false;
  }
  const c = radar.counts, accounted = c.ranked + c.quarantine + c.live + c.excluded;
  const cvOk = cv.cv.med_x === radar.validation.value[3].cv.med_x && cv.wf.med_x === radar.validation.value[3].wf.med_x;
  return { ok: !mismatches && monotonic && accounted === c.total && cvOk, mismatches, monotonic, cvOk, accounted, total: c.total, watchlist: c.watchlist, refit_slope: +rw[1].toFixed(3) };
}

function refitRowsInBrowser(radar, overrides) {
  const cfg = { ...radar.cfg, ...(overrides || {}) }, cols = ['1', 'tvl', 'g7', 'age', 'ch'], l2v = [0, cfg.tvl_l2, cfg.aux_l2, cfg.aux_l2, cfg.aux_l2];
  const wv = fitHuberRidge(radar.cal_peers.map((p) => valueFeatures(p, radar.as_of, radar.med_age_days, cols)), radar.cal_peers.map((p) => Math.log10(p.mcap_usd)), cfg.huber_delta, l2v);
  const sp = Math.min(0.45, radar.validation.p80_log10 * 0.55);
  const next = radar.rows.map((r) => {
    const cond = Math.max(1, Math.round(10 ** dot(wv, valueFeatures(r, radar.as_of, radar.med_age_days, cols))));
    const ev = Math.max(1, Math.round(cond * (r.token_odds ** cfg.odds_weight)));
    const { steps, ...fb } = buildFarmPlan(r, ev, cond, r.token_odds, cfg);
    return { ...r, conditional_value_usd: cond, implied_value_usd: ev, p10_value_usd: Math.max(1, Math.round(ev / (10 ** sp))), p90_value_usd: Math.max(2, Math.round(ev * (10 ** sp))), farm: fb };
  });
  next.sort((a, b) => b.implied_value_usd - a.implied_value_usd || byTvl(a, b));
  next.forEach((r, i) => { r.rank = i + 1; });
  return { rows: next, value_weights: wv, cfg };
}

const api = { MODEL_VERSION, DEFAULT_CFG, clamp, sigmoid, dot, quantile, median, mulberry32, ageDays, hasTokenRecord, exclusionReason, classifyUniverse, fitHuberRidge, fitLogisticRidge, valueFeatures, buildCategoryOddsMap, oddsFeatures, starterLog10, evalErrs, evaluateValueCandidate, evaluateOddsCandidate, buildFarmPlan, computeBootstrapRanges, verifyIntegrity, refitRowsInBrowser };
if (typeof globalThis !== 'undefined') globalThis.RadarEngine = api;
if (typeof module !== 'undefined' && module.exports) module.exports = api;
