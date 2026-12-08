'use strict';
// Unified Token Launch Radar Engine (Node 22 + Browser, zero dependencies).
// Core math shared identically by main.ts (board.json/data.js) and dashboard/app.js
// (live browser verification + interactive What-If refit).

const MODEL_VERSION = 'huber-odds-v2';
const DAY_MS = 86_400_000;
const VERSION_RE = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_RE = /\b(wrapped|staked|staking)\b/i;
const EXCL_CATS = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const EXCHANGES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];

const DEFAULT_CFG = {
  huber_delta: 0.45,
  value_l2: 8.0,
  odds_l2: 3.5,
  odds_cat_k: 12.0,
  odds_weight: 1.0,
  bootstrap_draws: 80,
  bootstrap_seed: 0x52414441,
  capital_usd: 2500,
  airdrop_pool_pct: 5.0,
  hold_days: 60,
  opp_apy_pct: 4.5,
};

const CHAIN_GAS = {
  Base: 2.2, Arbitrum: 2.6, Optimism: 2.4, Solana: 1.6, Sui: 1.8, Polygon: 2.1,
  Avalanche: 3.4, Binance: 2.8, Scroll: 3.2, Linea: 3.0, Starknet: 3.5, Ink: 2.3,
  Sonic: 1.9, Hyperliquid: 2.5, Ethereum: 28.0,
};
const CHAIN_PRIO = ['Base', 'Arbitrum', 'Solana', 'Optimism', 'Sui', 'Polygon', 'Ink', 'Sonic', 'Linea', 'Scroll', 'Binance', 'Avalanche', 'Starknet', 'Ethereum'];

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const sigmoid = (z) => (z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z)));
const dot = (w, x) => { let s = 0; for (let i = 0; i < w.length; i++) s += w[i] * x[i]; return s; };

function quantile(sorted, q) {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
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

function exclusionReason(p) {
  if (p.category !== null && EXCL_CATS.has(p.category)) return `Category: ${p.category}`;
  if (VERSION_RE.test(p.name)) return 'Versioned pool';
  if (WRAPPED_RE.test(p.name)) return 'Wrapped/staked asset';
  for (const ex of EXCHANGES) if (p.name.startsWith(ex)) return `Exchange product (${ex})`;
  return null;
}

function classifyUniverse(snapshot) {
  const wlSet = new Set(snapshot.watchlist);
  const live = [], watchlist = [], early = [], quarantine = [], excluded = [];
  for (const p of snapshot.protocols) {
    if (hasTokenRecord(p)) { live.push(p); continue; }
    if (wlSet.has(p.slug)) { watchlist.push(p); continue; }
    const reason = exclusionReason(p);
    if (reason !== null) { excluded.push({ ...p, exclusion_reason: reason }); continue; }
    if (p.tvl_usd >= snapshot.floor_usd) quarantine.push({ ...p, quarantine_reason: 'Excluded by watchlist parentProtocol rule (>= $50M)' });
    else early.push(p);
  }
  return { live, watchlist, early, quarantine, excluded };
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
    const A = Array.from({ length: d }, () => new Array(d).fill(0));
    const b = new Array(d).fill(0);
    for (let i = 0; i < n; i++) {
      const wi = wt[i], xi = X[i], yi = y[i];
      for (let j = 0; j < d; j++) {
        b[j] += wi * xi[j] * yi;
        for (let k = 0; k < d; k++) A[j][k] += wi * xi[j] * xi[k];
      }
    }
    for (let j = 1; j < d; j++) A[j][j] += l2;
    w = solveLinear(A, b);
    for (let i = 0; i < n; i++) {
      const r = Math.abs(y[i] - dot(w, X[i]));
      wt[i] = r <= delta ? 1 : delta / r;
    }
  }
  return w;
}

function fitLogisticRidge(X, y, l2, iters = 30) {
  const n = y.length, d = X[0].length;
  let w = new Array(d).fill(0);
  for (let it = 0; it < iters; it++) {
    const H = Array.from({ length: d }, () => new Array(d).fill(0));
    const g = new Array(d).fill(0);
    for (let i = 0; i < n; i++) {
      const p = sigmoid(dot(w, X[i])), wt = Math.max(1e-6, p * (1 - p)), err = y[i] - p, xi = X[i];
      for (let j = 0; j < d; j++) {
        g[j] += xi[j] * err;
        for (let k = 0; k < d; k++) H[j][k] += wt * xi[j] * xi[k];
      }
    }
    for (let j = 1; j < d; j++) { g[j] -= l2 * w[j]; H[j][j] += l2; }
    const step = solveLinear(H, g);
    let norm = 0;
    for (let j = 0; j < d; j++) { w[j] += step[j]; norm += Math.abs(step[j]); }
    if (norm < 1e-7) break;
  }
  return w;
}

function valueFeatures(p, asOf, medAgeDays, cols) {
  const a = ageDays(asOf, p.listed_at);
  const ay = (a === null ? medAgeDays : a) / 365.25;
  const m = {
    '1': 1,
    tvl: Math.log10(Math.max(1, p.tvl_usd)) - 7.5,
    g7: clamp(p.change_7d === null ? 0 : p.change_7d, -50, 100) / 100,
    age: Math.log1p(ay) - 1.0,
    ch: Math.log1p(Math.max(1, p.chains.length)) - 1.0,
  };
  return cols.map((c) => m[c]);
}

function buildCategoryOddsMap(train, catK) {
  let posTotal = 0;
  const counts = {};
  for (const p of train) {
    const pos = hasTokenRecord(p) ? 1 : 0;
    posTotal += pos;
    const cat = p.category || 'Other';
    if (!counts[cat]) counts[cat] = { pos: 0, total: 0 };
    counts[cat].pos += pos;
    counts[cat].total += 1;
  }
  const baseRate = train.length ? posTotal / train.length : 0.5;
  const rates = {};
  for (const [cat, c] of Object.entries(counts)) {
    const shrunk = clamp((c.pos + catK * baseRate) / (c.total + catK), 0.05, 0.95);
    rates[cat] = { raw_rate: c.pos / c.total, shrunk_rate: shrunk, logit: Math.log(shrunk / (1 - shrunk)), pos: c.pos, total: c.total };
  }
  const bClamped = clamp(baseRate, 0.05, 0.95);
  return { baseRate, baseLogit: Math.log(bClamped / (1 - bClamped)), rates };
}

function oddsFeatures(p, asOf, medAgeDays, catMap, cols) {
  const a = ageDays(asOf, p.listed_at);
  const ay = (a === null ? medAgeDays : a) / 365.25;
  const ci = catMap.rates[p.category || 'Other'];
  const m = {
    '1': 1,
    age: Math.log1p(ay) - 1.0,
    cat: ci ? ci.logit : catMap.baseLogit,
    tvl: Math.log10(Math.max(1, p.tvl_usd)) - 7.5,
    g7: clamp(p.change_7d === null ? 0 : p.change_7d, -50, 100) / 100,
  };
  return cols.map((c) => m[c]);
}

function pickChains(chains) {
  if (!chains || !chains.length) return { primary: 'Ethereum', secondary: null };
  const ranked = chains.slice().sort((a, b) => {
    const ia = CHAIN_PRIO.indexOf(a), ib = CHAIN_PRIO.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || (a < b ? -1 : 1);
  });
  return { primary: ranked[0], secondary: ranked.length > 1 ? ranked[1] : null };
}

function buildFarmPlan(p, impliedUsd, condUsd, odds, params) {
  const cap = Math.max(100, Number(params.capital_usd) || DEFAULT_CFG.capital_usd);
  const poolPct = clamp(Number(params.airdrop_pool_pct) || DEFAULT_CFG.airdrop_pool_pct, 1, 20) / 100;
  const holdDays = clamp(Number(params.hold_days) || DEFAULT_CFG.hold_days, 14, 180);
  const oppApy = clamp(Number(params.opp_apy_pct) || DEFAULT_CFG.opp_apy_pct, 0, 15) / 100;

  const { primary, secondary } = pickChains(p.chains);
  const baseGas = CHAIN_GAS[primary] || 4.2;
  const secGas = secondary ? (CHAIN_GAS[secondary] || 4.2) * 0.55 : 0;
  const cat = p.category || 'DeFi';
  const slipBps = cat === 'Dexs' || cat === 'Derivatives' || cat === 'Basis Trading' ? 22 : cat === 'Lending' || cat === 'CDP' || cat === 'Yield' || cat === 'Yield Aggregator' ? 10 : 8;

  const slipUsd = Number(((cap * slipBps) / 10000).toFixed(2));
  const gasUsd = Number((baseGas + secGas).toFixed(2));
  const directUsd = Number((gasUsd + slipUsd).toFixed(2));
  const oppUsd = Number((cap * oppApy * (holdDays / 365)).toFixed(2));
  const totalCost = Number((directUsd + oppUsd).toFixed(2));

  const share = cap / Math.max(1, p.tvl_usd);
  const grossEv = Number((share * impliedUsd * poolPct).toFixed(2));
  const grossCond = Number((share * condUsd * poolPct).toFixed(2));
  const netEv = Number((grossEv - totalCost).toFixed(2));
  const netCond = Number((grossCond - totalCost).toFixed(2));

  const setupMin = secondary ? 28 : 20;
  const epochs = Math.max(2, Math.round(holdDays / 14));
  const epochMin = cat === 'Dexs' || cat === 'Derivatives' ? 14 : 9;
  const activeHrs = Number(((setupMin + epochs * epochMin + 15) / 60).toFixed(2));
  const netHr = Number((netEv / Math.max(0.25, activeHrs)).toFixed(2));

  const unitEdge = (impliedUsd * poolPct) / Math.max(1, p.tvl_usd) - oppApy * (holdDays / 365) - slipBps / 10000;
  const breakevenUsd = unitEdge > 0 ? Math.ceil(gasUsd / unitEdge) : null;
  const verdict = netEv > 0 && netHr >= 8 ? 'FARM' : netEv > -10 || (netCond > 15 && odds >= 0.45) ? 'WATCH' : 'SKIP';

  const coreVerb =
    cat === 'Dexs' ? `seed a concentrated LP pair on ${p.name} (${primary}) and run 4 organic swaps`
    : cat === 'Lending' || cat === 'CDP' ? `supply collateral on ${p.name} (${primary}) and borrow at <=45% LTV`
    : cat === 'Derivatives' || cat === 'Basis Trading' ? `post margin on ${p.name} (${primary}) with delta-neutral maker volume`
    : cat === 'RWA' ? `mint and hold the yield-bearing RWA receipt token on ${p.name} (${primary})`
    : cat === 'Risk Curators' || cat === 'Onchain Capital Allocator' ? `deposit USDC/ETH into ${p.name}'s deepest curated vault on ${primary}`
    : `deposit principal into ${p.name}'s primary liquidity vault on ${primary}`;

  const cadence =
    cat === 'Dexs' || cat === 'Derivatives'
      ? `rotate 15% of volume across 2 pools every 14d (${epochs} epochs)`
      : `compound rewards and add $25 every 14d (${epochs} epochs) for balance continuity`;

  const secAct = secondary
    ? `Bridge $${Math.round(cap * 0.2)} to ${secondary} for one secondary ${p.name} deposit to unlock multi-chain multipliers.`
    : `Log ${p.name} epoch snapshots on ${primary} and verify wallet eligibility before epoch 1 closes.`;

  const capStr = `$${cap.toLocaleString('en-US')}`;
  const netStr = `${netEv >= 0 ? '+' : ''}$${netEv.toFixed(2)}`;
  const hrStr = `${netHr >= 0 ? '+' : ''}$${netHr.toFixed(2)}/hr`;

  const steps = [
    {
      title: `Fund wallet on ${primary}`,
      action: `Bridge ${capStr} principal plus $${Math.ceil(gasUsd * 2)} gas buffer to ${primary} on a dedicated address.`,
      cost: `$${(baseGas * 0.35).toFixed(2)} gas`, time: '10 min setup',
      text: `Step 1 — Fund wallet on ${primary}: bridge ${capStr} principal plus $${Math.ceil(gasUsd * 2)} gas buffer from a dedicated wallet (Cost: ~$${(baseGas * 0.35).toFixed(2)} gas; Time: 10 min setup).`,
    },
    {
      title: `Open core ${cat} position`,
      action: `Deploy ${capStr} to ${coreVerb}.`,
      cost: `$${(baseGas * 0.4 + slipUsd).toFixed(2)} gas+slip`, time: `${setupMin - 10} min setup`,
      text: `Step 2 — Core ${cat} position: deploy ${capStr} to ${coreVerb} (Cost: ~$${(baseGas * 0.4 + slipUsd).toFixed(2)} gas & ${slipBps}bps slippage; Time: ${setupMin - 10} min setup).`,
    },
    {
      title: `Keep ${epochs}-epoch cadence`,
      action: `Maintain balance and ${cadence}.`,
      cost: `$${(baseGas * 0.15).toFixed(2)} epoch gas`, time: `${epochMin} min / 14d`,
      text: `Step 3 — Multi-epoch cadence: ${cadence} on ${p.name} (Cost: ~$${(baseGas * 0.15).toFixed(2)} cumulative gas; Time: ${epochMin} min per 14d epoch).`,
    },
    {
      title: secondary ? `Add ${secondary} footprint` : 'Track epoch snapshots',
      action: secAct,
      cost: secondary ? `$${secGas.toFixed(2)} gas` : '$0 direct fee', time: secondary ? '12 min once' : '8 min once',
      text: `Step 4 — ${secondary ? `${secondary} footprint` : 'Snapshot audit'}: ${secAct} (Cost: ${secondary ? `~$${secGas.toFixed(2)} gas` : '$0 fee'}; Time: ${secondary ? '12 min' : '8 min'}).`,
    },
    {
      title: `Hold ${holdDays}d with TVL stop`,
      action: `Hold ${holdDays} days (forgone ${(oppApy * 100).toFixed(1)}% APY = $${oppUsd.toFixed(2)}); exit if ${p.name} TVL drops >35% in 7d.`,
      cost: `$${oppUsd.toFixed(2)} opp cost`, time: `${holdDays}d hold`,
      text: `Step 5 — ${holdDays}d hold & stop-loss: hold ${capStr} on ${p.name} for ${holdDays}d and exit early if 7d TVL falls >35% (Cost: $${oppUsd.toFixed(2)} idle-yield opp cost; Time: ${holdDays} days).`,
    },
    {
      title: `Claim, revoke & audit (${verdict})`,
      action: `Verify claim on official domain, revoke unused approvals, and settle projected ${netStr} net (${hrStr}).`,
      cost: `$${(baseGas * 0.1).toFixed(2)} claim gas`, time: '15 min exit',
      text: `Step 6 — Claim & revoke (${verdict}): verify allocation on ${p.name}'s official domain, revoke ERC-20 approvals, and close at ${netStr} net / ${hrStr} (Cost: ~$${(baseGas * 0.1).toFixed(2)} gas; Time: 15 min).`,
    },
  ];

  return {
    primary_chain: primary, secondary_chain: secondary, capital_usd: cap, hold_days: holdDays,
    tvl_share_bps: Number((share * 10000).toFixed(4)), gross_ev_usd: grossEv, gross_cond_usd: grossCond,
    gas_usd: gasUsd, slippage_usd: slipUsd, direct_cost_usd: directUsd, opp_cost_usd: oppUsd,
    total_cost_usd: totalCost, net_ev_usd: netEv, net_cond_usd: netCond, active_hours: activeHrs,
    net_per_hour: netHr, breakeven_capital_usd: breakevenUsd, verdict, steps,
  };
}

function verifyIntegrity(radar) {
  const cols = ['1', 'tvl', 'g7', 'age', 'ch'];
  const Xv = radar.cal_peers.map((p) => valueFeatures(p, radar.as_of, radar.med_age_days, cols));
  const yv = radar.cal_peers.map((p) => Math.log10(p.mcap_usd));
  const refitW = fitHuberRidge(Xv, yv, radar.cfg.huber_delta, radar.cfg.value_l2);
  let mismatches = 0, monotonic = true;
  for (let i = 0; i < radar.rows.length; i++) {
    const r = radar.rows[i];
    const cond = Math.max(1, Math.round(10 ** dot(refitW, valueFeatures(r, radar.as_of, radar.med_age_days, cols))));
    const ev = Math.max(1, Math.round(cond * (r.token_odds ** radar.cfg.odds_weight)));
    if (cond !== r.conditional_value_usd || ev !== r.implied_value_usd) mismatches++;
    if (i > 0 && r.implied_value_usd > radar.rows[i - 1].implied_value_usd) monotonic = false;
  }
  const c = radar.counts;
  const accounted = c.ranked + c.quarantine + c.live + c.excluded;
  return { ok: mismatches === 0 && monotonic && accounted === c.total, mismatches, monotonic, accounted, total: c.total, watchlist: c.watchlist, refit_slope: Number(refitW[1].toFixed(3)) };
}

function refitRowsInBrowser(radar, overrides) {
  const cfg = { ...radar.cfg, ...(overrides || {}) };
  const cols = ['1', 'tvl', 'g7', 'age', 'ch'];
  const wv = fitHuberRidge(radar.cal_peers.map((p) => valueFeatures(p, radar.as_of, radar.med_age_days, cols)), radar.cal_peers.map((p) => Math.log10(p.mcap_usd)), cfg.huber_delta, cfg.value_l2);
  const spread = Math.min(0.45, radar.validation.p80_log10 * 0.55);

  const next = radar.rows.map((r) => {
    const cond = Math.max(1, Math.round(10 ** dot(wv, valueFeatures(r, radar.as_of, radar.med_age_days, cols))));
    const ev = Math.max(1, Math.round(cond * (r.token_odds ** cfg.odds_weight)));
    const { steps, ...farmBrief } = buildFarmPlan(r, ev, cond, r.token_odds, cfg);
    return {
      ...r, conditional_value_usd: cond, implied_value_usd: ev,
      p10_value_usd: Math.max(1, Math.round(ev / (10 ** spread))),
      p90_value_usd: Math.max(2, Math.round(ev * (10 ** spread))),
      farm: farmBrief,
    };
  });
  next.sort((a, b) => b.implied_value_usd - a.implied_value_usd || b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1));
  next.forEach((r, i) => { r.rank = i + 1; });
  return { rows: next, value_weights: wv, cfg };
}

const api = { MODEL_VERSION, DEFAULT_CFG, clamp, sigmoid, dot, quantile, median, mulberry32, ageDays, hasTokenRecord, exclusionReason, classifyUniverse, fitHuberRidge, fitLogisticRidge, valueFeatures, buildCategoryOddsMap, oddsFeatures, buildFarmPlan, verifyIntegrity, refitRowsInBrowser };
if (typeof globalThis !== 'undefined') globalThis.RadarEngine = api;
if (typeof module !== 'undefined' && module.exports) module.exports = api;
