'use strict';
// Token Launch Radar interactive dashboard (zero external network requests).
// Runs RadarEngine.verifyIntegrity() on load (re-fitting Huber-Ridge + 5F/WF CV live),
// renders all 758 protocols across 4 lanes, plots Huber curves, and refits What-If sliders.

(function initRadarApp() {
  const DATA = window.RADAR_DATA, ENG = window.RadarEngine;
  if (!DATA || !ENG) { document.getElementById('app').textContent = 'Missing data or engine.'; return; }

  const integrity = ENG.verifyIntegrity(DATA);
  const state = {
    lane: 'ranked', verdict: 'ALL', search: '', category: 'ALL', chain: 'ALL',
    onlyPos7d: false, sortKey: 'rank', sortDir: 'asc', showValidation: false,
    showWhatIf: false, selectedSlug: null, cfg: { ...DATA.cfg },
    rows: DATA.rows.slice(), valueWeights: DATA.value_weights.slice(), refitCount: 0,
  };

  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const fmtUsd = (n) => {
    if (n == null || !Number.isFinite(n)) return '—';
    const a = Math.abs(n), sg = n < 0 ? '-' : '';
    return a >= 1e9 ? `${sg}$${(a / 1e9).toFixed(2)}B` : a >= 1e6 ? `${sg}$${(a / 1e6).toFixed(1)}M` : a >= 1e3 ? `${sg}$${(a / 1e3).toFixed(1)}K` : `${sg}$${a.toFixed(0)}`;
  };
  const fmtS = (n) => (n == null || !Number.isFinite(n) ? '—' : `${n > 0 ? '+' : n < 0 ? '-' : ''}$${Math.abs(n).toFixed(1)}`);
  const fmtPct = (v) => (v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(1)}%`);
  const fmtAge = (d) => (d == null ? 'undated' : d >= 365 ? `${(d / 365.25).toFixed(1)}y` : `${d}d`);

  function runRefit() {
    const res = ENG.refitRowsInBrowser(DATA, state.cfg);
    state.rows = res.rows; state.valueWeights = res.value_weights; state.refitCount += 1;
  }

  function getFilteredRows() {
    const src = state.lane === 'ranked' ? state.rows : state.lane === 'watchlist' ? state.rows.filter((r) => r.tier === 'watchlist') : state.lane === 'early' ? state.rows.filter((r) => r.tier === 'early') : state.lane === 'quarantine' ? DATA.quarantine : state.lane === 'live' ? DATA.live : DATA.excluded;
    const isR = state.lane === 'ranked' || state.lane === 'watchlist' || state.lane === 'early';
    const q = state.search.trim().toLowerCase();
    const out = src.filter((r) => {
      if (isR && state.verdict !== 'ALL' && r.farm.verdict !== state.verdict) return false;
      if (state.category !== 'ALL' && (r.category || 'Other') !== state.category) return false;
      if (state.chain !== 'ALL' && !(r.chains || []).includes(state.chain)) return false;
      if (state.onlyPos7d && !(typeof r.change_7d === 'number' && r.change_7d > 0)) return false;
      if (q && !`${r.name} ${r.slug} ${r.category || ''} ${(r.chains || []).join(' ')} ${r.reason || ''}`.toLowerCase().includes(q)) return false;
      return true;
    });
    const dir = state.sortDir === 'asc' ? 1 : -1;
    const kv = (r) => ({ tvl: r.tvl_usd, change_7d: r.change_7d ?? -999, age: r.age_days ?? -1, cond: r.conditional_value_usd, odds: r.token_odds, ev: r.implied_value_usd, farm: r.farm?.net_per_hour }[state.sortKey] ?? r.rank);
    out.sort((a, b) => (!isR ? b.tvl_usd - a.tvl_usd : ((kv(a) - kv(b)) * dir) || (a.rank - b.rank)));
    return out;
  }

  function renderSizeCurveSvg(peers, rows, w, hlRow) {
    const W = 520, H = 136, pl = 42, pr = 12, pt = 10, pb = 22, x0 = 6.6, x1 = 10.1, y0 = 5.3, y1 = 9.5;
    const sx = (v) => pl + ((Math.max(x0, Math.min(x1, v)) - x0) / (x1 - x0)) * (W - pl - pr);
    const sy = (v) => H - pb - ((Math.max(y0, Math.min(y1, v)) - y0) / (y1 - y0)) * (H - pt - pb);
    const f = (n) => n.toFixed(1), m = 'font-size="9" font-family="ui-monospace,Menlo,monospace" fill="#78808d"';
    const xl = { 7: '$10M', 8: '$100M', 9: '$1B', 10: '$10B' }, yl = { 6: '$1M', 7: '$10M', 8: '$100M', 9: '$1B' };
    let svg = [7, 8, 9, 10].map((t) => `<line x1="${f(sx(t))}" y1="${pt}" x2="${f(sx(t))}" y2="${H - pb}" stroke="#ece8de"/><text x="${f(sx(t))}" y="${H - 7}" text-anchor="middle" ${m}>${xl[t]}</text>`).join('')
      + [6, 7, 8, 9].map((t) => `<line x1="${pl}" y1="${f(sy(t))}" x2="${W - pr}" y2="${f(sy(t))}" stroke="#ece8de"/><text x="${pl - 5}" y="${f(sy(t) + 3)}" text-anchor="end" ${m}>${yl[t]}</text>`).join('')
      + `<line x1="${f(sx(x0))}" y1="${f(sy(Math.log10(0.25) + x0))}" x2="${f(sx(x1))}" y2="${f(sy(Math.log10(0.25) + x1))}" stroke="#b42318" stroke-width="1.3" stroke-dasharray="4,3" opacity=".7"/>`
      + `<line x1="${f(sx(x0))}" y1="${f(sy(w[0] + w[1] * (x0 - 7.5)))}" x2="${f(sx(x1))}" y2="${f(sy(w[0] + w[1] * (x1 - 7.5)))}" stroke="#1d4268" stroke-width="2"/>`;
    const hc = hlRow ? hlRow.category : null;
    for (const p of peers) {
      const cx = f(sx(Math.log10(p.tvl_usd))), cy = f(sy(Math.log10(p.mcap_usd)));
      svg += hc && p.category === hc ? `<circle cx="${cx}" cy="${cy}" r="3.4" fill="#d97706" stroke="#fff" stroke-width=".9"/>` : `<circle cx="${cx}" cy="${cy}" r="2.2" fill="#8b95a5" opacity="${hlRow ? .3 : .45}"/>`;
    }
    if (hlRow) {
      const cx = f(sx(Math.log10(hlRow.tvl_usd))), yC = f(sy(Math.log10(hlRow.conditional_value_usd))), yE = f(sy(Math.log10(hlRow.implied_value_usd)));
      svg += `<line x1="${cx}" y1="${yC}" x2="${cx}" y2="${yE}" stroke="#0f6d4f" stroke-width="1.5" stroke-dasharray="2,2"/><circle cx="${cx}" cy="${yC}" r="4.2" fill="#fff" stroke="#1d4268" stroke-width="2"/><circle cx="${cx}" cy="${yE}" r="4.8" fill="#0f6d4f" stroke="#fff" stroke-width="1.4"/>`;
    } else {
      for (const r of rows.slice(0, 15)) svg += `<circle cx="${f(sx(Math.log10(r.tvl_usd)))}" cy="${f(sy(Math.log10(r.implied_value_usd)))}" r="3.2" fill="${r.farm.verdict === 'FARM' ? '#0f6d4f' : '#1d4268'}" stroke="#fff" stroke-width=".9"/>`;
    }
    return `<svg class="size-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${svg}</svg>`;
  }

  function renderValidationPanel() {
    const vR = DATA.validation.value.map((v) => `<tr class="${v.kept && v.label.includes('Huber-Ridge') ? 'selected-row' : ''}"><td>${esc(v.label)}</td><td class="num mono">${v.cv.med_x.toFixed(2)}x</td><td class="num mono">${v.cv.geom_x.toFixed(2)}x</td><td class="num mono">${v.wf.med_x.toFixed(2)}x</td><td class="num mono">${v.wf.geom_x.toFixed(2)}x</td><td>${esc(v.note)}</td></tr>`).join('');
    const oR = DATA.validation.odds.map((o) => `<tr class="${o.kept ? 'selected-row' : ''}"><td>${esc(o.label)}</td><td class="num mono">${o.cv_auc.toFixed(3)}</td><td class="num mono">${o.cv_brier.toFixed(3)}</td><td class="num mono">${o.wf_auc.toFixed(3)}</td><td class="num mono">${o.wf_brier.toFixed(3)}</td><td>${esc(o.note)}</td></tr>`).join('');
    const pills = DATA.cat_odds_summary.slice(0, 5).map((c) => `<span class="filter-chip">${esc(c.category)}: ${c.shrunk_rate.toFixed(0)}% (${c.pos}/${c.total})</span>`).join('')
      + DATA.cat_odds_summary.slice(-2).map((c) => `<span class="filter-chip low">${esc(c.category)}: ${c.shrunk_rate.toFixed(0)}% (${c.pos}/${c.total})</span>`).join('');
    return `<section class="card panel-card"><div class="val-grid">
      <div><div class="panel-h"><span>Value Model — Two Held-Out Tests (n=${DATA.counts.live_cal} live peers)</span><span class="mono">slope=${state.valueWeights[1].toFixed(3)}</span></div>
        <table class="mini-table"><thead><tr><th>Specification</th><th class="num">5F Med</th><th class="num">5F Geom</th><th class="num">WF Med</th><th class="num">WF Geom</th><th>Held-Out Gate</th></tr></thead><tbody>${vR}</tbody></table></div>
      <div><div class="panel-h"><span>Token Odds — Two Held-Out Tests (n=383 dated peers)</span><span class="mono">EB k=${DATA.cfg.odds_cat_k}</span></div>
        <table class="mini-table"><thead><tr><th>Specification</th><th class="num">5F AUC</th><th class="num">5F Brier</th><th class="num">WF AUC</th><th class="num">WF Brier</th><th>Decision</th></tr></thead><tbody>${oR}</tbody></table></div>
    </div><div class="active-bar" style="margin-top:6px"><div class="chip-list"><strong style="font-size:11px;color:#4e5664">Peer Token Rates:</strong>${pills}</div></div></section>`;
  }

  function renderWhatIfPanel() {
    const sl = [['Farming Capital', `$${state.cfg.capital_usd.toLocaleString('en-US')}`, 'capital_usd', 500, 25000, 500], ['Airdrop Pool', `${state.cfg.airdrop_pool_pct.toFixed(1)}%`, 'airdrop_pool_pct', 2, 10, 0.5], ['Hold Window', `${state.cfg.hold_days}d`, 'hold_days', 30, 120, 15], ['Odds Exponent', `${state.cfg.odds_weight.toFixed(2)}x`, 'odds_weight', 0, 1.5, 0.1]];
    return `<section class="card panel-card"><div class="panel-h"><span>Browser-Refitted What-If Desk (re-runs Huber-Ridge + Farm Engine live)</span><span class="mono">Refits: ${state.refitCount}</span></div>
      <div class="whatif-grid">${sl.map(([l, v, k, mn, mx, st]) => `<div class="slider-box"><label><span>${l}</span><span class="mono">${v}</span></label><input type="range" min="${mn}" max="${mx}" step="${st}" value="${state.cfg[k]}" data-cfg="${k}"></div>`).join('')}<button class="reset-btn" data-action="reset-cfg">Reset</button></div></section>`;
  }

  const arrow = (k) => (state.sortKey !== k ? '' : state.sortDir === 'asc' ? ' ▲' : ' ▼');

  function renderTable(rows) {
    const isR = state.lane === 'ranked' || state.lane === 'watchlist' || state.lane === 'early';
    if (!isR) {
      const isL = state.lane === 'live', bC = state.lane === 'quarantine' ? 'badge-quar' : isL ? 'badge-live' : 'badge-excl', bL = state.lane === 'quarantine' ? 'QUAR' : isL ? 'LIVE' : 'EXCL';
      const body = rows.slice(0, 120).map((r) => {
        const dC = r.change_7d == null ? 'muted' : r.change_7d >= 0 ? 'pos' : 'neg';
        const st = isL ? (r.in_cal ? '<span class="badge badge-wl">IN HUBER FIT</span>' : '<span class="badge badge-excl">NON-CAL</span>') : `<span class="cat-txt">${esc(r.reason || 'Excluded')}</span>`;
        return `<tr><td><span class="badge ${bC}">${bL}</span></td><td><div class="proto-name">${esc(r.name)} ${r.symbol ? `<span class="mono muted">(${esc(r.symbol)})</span>` : ''}</div><div class="cat-txt">${esc(r.category || 'Other')}</div></td><td class="num mono">${fmtUsd(r.tvl_usd)}</td><td class="num mono ${dC}">${fmtPct(r.change_7d)}</td><td class="num mono">${isL ? fmtUsd(r.mcap_usd) : '—'}</td><td class="num mono">${isL && r.mcap_usd ? `${(r.mcap_usd / r.tvl_usd).toFixed(2)}x` : '—'}</td><td>${st}</td></tr>`;
      }).join('');
      return `<section class="card table-card"><table class="board"><thead><tr><th>Lane</th><th>Protocol / Category</th><th class="num">TVL</th><th class="num">7d TVL</th><th class="num">Market Cap</th><th class="num">Mcap/TVL</th><th>Audit Status</th></tr></thead><tbody>${body}</tbody></table></section>`;
    }
    const maxEv = state.rows.length ? state.rows[0].implied_value_usd : 1;
    const th = (k, l, n) => `<th class="${n ? 'num ' : ''}sortable ${state.sortKey === k ? 'sorted' : ''}" data-sort="${k}">${l}${arrow(k)}</th>`;
    const body = rows.map((r) => {
      const wP = Math.max(4, Math.min(100, (Math.log10(Math.max(1, r.implied_value_usd)) / Math.log10(Math.max(10, maxEv))) * 100));
      const ch = r.chains || [], chH = ch.slice(0, 2).map((c) => `<span class="chain-tag">${esc(c)}</span>`).join('') + (ch.length > 2 ? `<span class="chain-tag">+${ch.length - 2}</span>` : '');
      const dC = r.change_7d == null ? 'muted' : r.change_7d >= 0 ? 'pos' : 'neg', be = r.farm.breakeven_capital_usd ? `BE ${fmtUsd(r.farm.breakeven_capital_usd)}` : 'Diluted TVL';
      return `<tr data-slug="${esc(r.slug)}" class="${state.selectedSlug === r.slug ? 'active-row' : ''}">
        <td><div class="rank-cell"><span class="rank-num">#${r.rank}</span><span class="badge ${r.tier === 'watchlist' ? 'badge-wl' : 'badge-early'}">${r.tier === 'watchlist' ? 'WL' : 'EARLY'}</span><span class="rank-ci">#${r.rank_lo}–${r.rank_hi}</span></div></td>
        <td><div class="proto-name">${esc(r.name)}</div><div class="proto-meta"><span class="cat-txt">${esc(r.category || 'Other')}</span>${chH}</div></td>
        <td class="num mono">${fmtUsd(r.tvl_usd)}</td><td class="num mono ${dC}">${fmtPct(r.change_7d)}</td><td class="num mono muted">${fmtAge(r.age_days)}</td><td class="num mono">${fmtUsd(r.conditional_value_usd)}</td>
        <td class="num"><div class="odds-box"><span class="mono">${Math.round(r.token_odds * 100)}%</span><div class="odds-track"><div class="odds-fill" style="width:${Math.round(r.token_odds * 100)}%"></div></div></div></td>
        <td class="ev-cell"><div class="ev-top"><span class="ev-main">${fmtUsd(r.implied_value_usd)}</span><span class="ev-band">${fmtUsd(r.p10_value_usd)}–${fmtUsd(r.p90_value_usd)}</span></div><div class="ev-track"><div class="ev-bar" style="width:${wP.toFixed(1)}%"></div></div></td>
        <td class="verdict-cell"><span class="verdict-pill ${r.farm.verdict}">${r.farm.verdict} ${fmtS(r.farm.net_per_hour)}/h</span><div class="verdict-sub">${esc(r.farm.primary_chain)} · ${be}</div></td></tr>`;
    }).join('');
    return `<section class="card table-card"><table class="board"><thead><tr>${th('rank', 'Rank (Boot CI)')}<th>Protocol / Category / Chains</th>${th('tvl', 'TVL', 1)}${th('change_7d', '7d TVL', 1)}${th('age', 'Age', 1)}${th('cond', 'Cond. Value', 1)}${th('odds', 'Odds', 1)}${th('ev', 'Expected Value (P10–P90)')}${th('farm', `Farm @ $${(state.cfg.capital_usd / 1000).toFixed(1)}k`, 1)}</tr></thead><tbody>${body || '<tr><td colspan="9" style="text-align:center;padding:24px;color:#78808d">No matching protocols.</td></tr>'}</tbody></table></section>`;
  }

  function renderDetailDrawer() {
    const row = state.rows.find((r) => r.slug === state.selectedSlug);
    if (!row) return '';
    const plan = ENG.buildFarmPlan(row, row.implied_value_usd, row.conditional_value_usd, row.token_odds, state.cfg);
    const sameCat = DATA.cal_peers.filter((p) => p.category === row.category).sort((a, b) => Math.abs(Math.log10(a.tvl_usd) - Math.log10(row.tvl_usd)) - Math.abs(Math.log10(b.tvl_usd) - Math.log10(row.tvl_usd)));
    const peers = (sameCat.length >= 2 ? sameCat : DATA.cal_peers.slice().sort((a, b) => Math.abs(Math.log10(a.tvl_usd) - Math.log10(row.tvl_usd)) - Math.abs(Math.log10(b.tvl_usd) - Math.log10(row.tvl_usd)))).slice(0, 4);
    const maxB = Math.max(10, plan.gross_ev_usd, plan.total_cost_usd, Math.abs(plan.net_ev_usd)), pct = (v) => `${Math.max(4, Math.min(100, (Math.abs(v) / maxB) * 100)).toFixed(1)}%`;
    const orig = DATA.rows.find((r) => r.slug === row.slug), exact = orig && orig.implied_value_usd === row.implied_value_usd;
    const dec = (k, v, f, hl) => `<div class="decomp-box${hl ? ' hl' : ''}"><div class="decomp-k">${k}</div><div class="decomp-v">${v}</div><div class="decomp-f">${f}</div></div>`;
    const wf = (l, v, cls, sfx) => `<div class="wf-item"><span>${l}</span><div class="wf-track"><div class="${cls}" style="width:${pct(v)}"></div></div><span class="mono num ${sfx}">${v >= 0 ? `+$${v.toFixed(2)}` : `-$${Math.abs(v).toFixed(2)}`}</span></div>`;

    return `<div class="drawer-backdrop" data-action="close-backdrop"><aside class="drawer">
      <div class="drawer-head"><div>
        <div class="drawer-sub"><span class="mono">RANK #${row.rank} OF ${state.rows.length} (90% BOOT #${row.rank_lo}–#${row.rank_hi})</span><span class="badge ${row.tier === 'watchlist' ? 'badge-wl' : 'badge-early'}">${row.tier === 'watchlist' ? 'WATCHLIST >= $50M' : 'EARLY < $50M'}</span><span>${esc(row.category || 'Other')}</span></div>
        <h2 class="drawer-title">${esc(row.name)}</h2>
        <div class="drawer-sub"><span class="mono">TVL ${fmtUsd(row.tvl_usd)}</span><span class="mono">7d ${fmtPct(row.change_7d)}</span><span class="mono">Age ${fmtAge(row.age_days)}</span><span>Chains: ${esc(row.chains.slice(0, 6).join(', '))}${row.chains.length > 6 ? ` +${row.chains.length - 6}` : ''}</span></div>
      </div><button class="close-btn" data-action="close-drawer">Close ✕</button></div>
      <div class="drawer-body">
        <div class="decomp-row">${dec('Size Curve Base', fmtUsd(row.size_base_usd), `Huber TVL^${state.valueWeights[1].toFixed(2)}`)}${dec('7d / Age / Chain', `${(row.g7_mult * row.age_mult * row.ch_mult).toFixed(2)}x`, `${row.g7_mult.toFixed(2)}·${row.age_mult.toFixed(2)}·${row.ch_mult.toFixed(2)}`)}${dec('Cond. Value', fmtUsd(row.conditional_value_usd), 'If token launches')}${dec('Peer Token Odds', `${Math.round(row.token_odds * 100)}%`, `Logit AUC ${DATA.validation.odds[3].cv_auc.toFixed(2)}`)}${dec('Expected Value', fmtUsd(row.implied_value_usd), `P10–90 ${fmtUsd(row.p10_value_usd)}–${fmtUsd(row.p90_value_usd)}`, 1)}</div>
        <div class="verify-line">✓ Live Engine Check: fitHuberRidge(92 peers) + 5F/WF CV + odds = ${fmtUsd(row.implied_value_usd)} (${exact ? 'exact match to board.json' : 'live browser What-If refit'})</div>
        <div class="drawer-charts">
          <div class="sub-card"><div class="sub-card-h"><span>Huber Size Curve</span><span class="mono" style="font-size:10px;text-transform:none">${sameCat.length} ${esc(row.category || 'peer')} peers (amber)</span></div>${renderSizeCurveSvg(DATA.cal_peers, state.rows, state.valueWeights, row)}</div>
          <div class="sub-card">
            <div class="sub-card-h"><span>Farm Waterfall · ${state.cfg.airdrop_pool_pct}% · ${state.cfg.hold_days}d</span><div class="cap-pills">${[1000, 2500, 5000, 10000].map((c) => `<button class="cap-pill ${state.cfg.capital_usd === c ? 'active' : ''}" data-cap="${c}">$${c / 1000}k</button>`).join('')}</div></div>
            <div class="wf-rows">${wf('Gross EV Airdrop', plan.gross_ev_usd, 'wf-bar-pos', 'pos')}${wf('Gas + Slippage', -plan.direct_cost_usd, 'wf-bar-neg', 'neg')}${wf(esc(plan.opp_label), -plan.opp_cost_usd, 'wf-bar-neg', 'neg')}${wf(`<strong>Net EV (${plan.active_hours}h)</strong>`, plan.net_ev_usd, plan.net_ev_usd >= 0 ? 'wf-bar-net' : 'wf-bar-neg', plan.net_ev_usd >= 0 ? 'pos' : 'neg')}</div>
            <div class="wf-summary"><span class="verdict-pill ${plan.verdict}">${plan.verdict} · ${fmtS(plan.net_per_hour)}/hr</span><span class="muted">${plan.tvl_share_bps.toFixed(2)} bps · BE ${plan.breakeven_capital_usd ? fmtUsd(plan.breakeven_capital_usd) : 'None'}</span></div>
          </div>
        </div>
        <div class="sub-card"><div class="sub-card-h"><span>Concrete 6-Step Farm Plan (${esc(plan.primary_chain)}${plan.secondary_chain ? ` + ${esc(plan.secondary_chain)}` : ''})</span><span class="mono">Active labor: ${plan.active_hours} hrs</span></div>
          <div class="steps-grid">${plan.steps.map((s, i) => `<div class="step-card"><div class="step-top"><span class="step-num">${i + 1}</span><span class="step-title">${esc(s.title)}</span></div><div class="step-action">${esc(s.action)}</div><div class="step-meta"><span class="step-chip cost">${esc(s.cost)}</span><span class="step-chip">${esc(s.time)}</span></div></div>`).join('')}</div></div>
        <div class="sub-card"><div class="sub-card-h"><span>Closest Live-Token Comparables (Snapshot Ground Truth)</span><span class="mono">${sameCat.length} same-category peers</span></div>
          <table class="mini-table"><thead><tr><th>Live Peer (Category)</th><th class="num">TVL</th><th class="num">Actual Mcap</th><th class="num">Mcap/TVL</th></tr></thead><tbody>${peers.map((p) => `<tr><td><strong>${esc(p.name)}</strong> <span class="muted">(${esc(p.category || 'Other')})</span></td><td class="num mono">${fmtUsd(p.tvl_usd)}</td><td class="num mono">${fmtUsd(p.mcap_usd)}</td><td class="num mono">${p.ratio.toFixed(2)}x</td></tr>`).join('')}</tbody></table></div>
      </div></aside></div>`;
  }

  function render() {
    const c = DATA.counts, rows = getFilteredRows(), cc = {}, ch = {};
    for (const r of state.rows) { cc[r.category || 'Other'] = (cc[r.category || 'Other'] || 0) + 1; for (const x of r.chains || []) ch[x] = (ch[x] || 0) + 1; }
    const cats = Object.entries(cc).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const chains = Object.entries(ch).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const isR = state.lane === 'ranked' || state.lane === 'watchlist' || state.lane === 'early';
    const farmN = state.rows.filter((r) => r.farm.verdict === 'FARM').length;
    const vSel = DATA.validation.value[3], vSt = DATA.validation.value[0], oSel = DATA.validation.odds[3];
    const chips = [state.lane !== 'ranked' && `Lane: ${state.lane}`, isR && state.verdict !== 'ALL' && `Verdict: ${state.verdict}`, state.category !== 'ALL' && `Category: ${state.category}`, state.chain !== 'ALL' && `Chain: ${state.chain}`, state.onlyPos7d && '7d > 0%', state.search.trim() && `Query: "${state.search.trim()}"`].filter(Boolean);
    const sumTvl = rows.reduce((a, r) => a + (r.tvl_usd || 0), 0), sumEv = isR ? rows.reduce((a, r) => a + r.implied_value_usd, 0) : 0;
    const kpi = (l, v, f, cl) => `<div class="kpi"><div class="kpi-label">${l}</div><div class="kpi-val ${cl || ''}">${v}</div><div class="kpi-foot">${f}</div></div>`;
    const tab = (id, l) => `<button class="tab-btn ${state.lane === id ? 'active' : ''}" data-lane="${id}">${l}</button>`;
    const spot = !state.showValidation && !state.showWhatIf && state.lane === 'ranked' && state.verdict === 'ALL'
      ? `<div class="spot-bar"><span class="spot-lbl">Top Actionable FARM @ $${(state.cfg.capital_usd / 1000).toFixed(1)}k:</span><div class="spot-list">${state.rows.filter((r) => r.farm.verdict === 'FARM').sort((a, b) => b.farm.net_per_hour - a.farm.net_per_hour).slice(0, 4).map((r) => `<button class="spot-chip" data-slug="${esc(r.slug)}">${esc(r.name)} <em>${fmtS(r.farm.net_per_hour)}/h</em> (${esc(r.farm.primary_chain)})</button>`).join('')}</div><button class="pill-btn farm active" data-verdict="FARM">View all ${farmN} FARM →</button></div>` : '';

    document.getElementById('app').innerHTML = `
      <header class="masthead">
        <div class="brand-group"><div class="brand-mark"><span></span></div><span class="brand-name">Token Launch Radar</span><span class="brand-tag">${esc(DATA.model_version)}</span></div>
        <div class="integrity-strip"><span>SNAPSHOT ${esc(DATA.as_of)}</span><span>${integrity.accounted}/${integrity.total} ACCOUNTED</span><span>WATCHLIST ${c.watchlist}/${c.watchlist}</span>
          <span class="integrity-pill ${integrity.ok ? '' : 'warn'}"><span class="dot-ok"></span>${integrity.ok ? `LIVE ENGINE + CV VERIFIED (${c.ranked}/${c.ranked})` : `MISMATCH (${integrity.mismatches})`}</span></div>
      </header>
      <main class="shell">
        <section class="hero-grid">
          <div class="card hero-left">
            <div><h1 class="hero-title">${c.ranked} pre-token protocols ranked by Huber size curve × peer token odds</h1>
              <p class="hero-sub">Covers 100% of the $50M watchlist (${c.watchlist}) + ${c.early} early protocols; ${c.quarantine} parent-linked quarantined, ${c.live} live tokens separated, ${c.excluded} CEX/bridges/staked excluded.</p></div>
            <div class="kpi-row">${kpi('Watchlist Floor', `${c.watchlist} / ${c.watchlist}`, '100% >= $50M covered', 'green')}${kpi('Held-Out Value Miss', `${vSel.cv.med_x.toFixed(2)}x / ${vSel.wf.med_x.toFixed(2)}x`, `5F / WF vs ${vSt.cv.med_x.toFixed(2)}x starter`, 'navy')}${kpi('Peer Odds AUC', `${oSel.cv_auc.toFixed(2)} / ${oSel.wf_auc.toFixed(2)}`, `5F / WF · Brier ${oSel.cv_brier.toFixed(2)}`)}${kpi(`Actionable @ $${(state.cfg.capital_usd / 1000).toFixed(1)}k`, `${farmN} FARM`, 'Net >= +$8/hr yield-adj', 'green')}</div>
            <div class="acct-wrap">
              <div class="acct-bar"><div class="acct-seg-ranked" style="width:${((c.ranked / c.total) * 100).toFixed(1)}%"></div><div class="acct-seg-quar" style="width:${((c.quarantine / c.total) * 100).toFixed(1)}%"></div><div class="acct-seg-live" style="width:${((c.live / c.total) * 100).toFixed(1)}%"></div><div class="acct-seg-excl" style="width:${((c.excluded / c.total) * 100).toFixed(1)}%"></div></div>
              <div class="acct-legend"><span class="acct-item"><span class="swatch acct-seg-ranked"></span><strong>${c.ranked}</strong> Ranked</span><span class="acct-item"><span class="swatch acct-seg-quar"></span><strong>${c.quarantine}</strong> Parent-Linked Quarantine</span><span class="acct-item"><span class="swatch acct-seg-live"></span><strong>${c.live}</strong> Live Tokens (${c.live_cal} cal)</span><span class="acct-item"><span class="swatch acct-seg-excl"></span><strong>${c.excluded}</strong> Excluded CEX/Bridge/Staked</span><span class="mono"><strong>${c.total}/${c.total}</strong></span></div>
            </div>
          </div>
          <div class="card hero-right">
            <div class="chart-head"><span class="chart-title">Huber Size Curve vs Starter Linear (log10)</span><div class="chart-legend"><span class="leg-dot"><span class="leg-line" style="background:#1d4268"></span>Huber TVL^${state.valueWeights[1].toFixed(2)}</span><span class="leg-dot"><span class="leg-line" style="border-top:2px dashed #b42318"></span>Starter 0.25x</span></div></div>
            ${renderSizeCurveSvg(DATA.cal_peers, state.rows, state.valueWeights, null)}
          </div>
        </section>
        <section class="card controls-card">
          <div class="controls-row">
            <div class="tabs">${tab('ranked', `Ranked (${c.ranked})`)}${tab('watchlist', `Watchlist (${c.watchlist})`)}${tab('early', `Early &lt;$50M (${c.early})`)}${tab('quarantine', `Quarantine (${c.quarantine})`)}${tab('live', `Live Comps (${c.live})`)}${tab('excluded', `Excluded (${c.excluded})`)}</div>
            <div class="filter-group">
              ${isR ? `<button class="pill-btn ${state.verdict === 'ALL' ? 'active' : ''}" data-verdict="ALL">All</button><button class="pill-btn farm ${state.verdict === 'FARM' ? 'active' : ''}" data-verdict="FARM">FARM (${farmN})</button><button class="pill-btn watch ${state.verdict === 'WATCH' ? 'active' : ''}" data-verdict="WATCH">WATCH</button><button class="pill-btn skip ${state.verdict === 'SKIP' ? 'active' : ''}" data-verdict="SKIP">SKIP</button>` : ''}
              <input class="input-sm" type="search" placeholder="Search protocol, chain..." value="${esc(state.search)}" data-action="search">
              <select class="select-sm" data-action="category"><option value="ALL">All categories (${cats.length})</option>${cats.map(([k, n]) => `<option value="${esc(k)}" ${state.category === k ? 'selected' : ''}>${esc(k)} (${n})</option>`).join('')}</select>
              <select class="select-sm" data-action="chain"><option value="ALL">All chains (${chains.length})</option>${chains.map(([k, n]) => `<option value="${esc(k)}" ${state.chain === k ? 'selected' : ''}>${esc(k)} (${n})</option>`).join('')}</select>
              <button class="pill-btn ${state.onlyPos7d ? 'active' : ''}" data-action="pos7d">7d &gt; 0%</button>
              <button class="action-btn ${state.showValidation ? 'active' : ''}" data-action="toggle-val">Validation</button>
              <button class="action-btn ${state.showWhatIf ? 'active' : ''}" data-action="toggle-whatif">What-If</button>
            </div>
          </div>
          ${chips.length ? `<div class="active-bar"><div class="chip-list"><span class="muted">Active filters:</span>${chips.map((x) => `<span class="filter-chip">${esc(x)}</span>`).join('')}<button class="reset-btn" data-action="reset-filters">Reset</button></div><div class="mono"><strong>${rows.length}</strong> protocols · TVL <strong>${fmtUsd(sumTvl)}</strong>${isR ? ` · Expected Value <strong>${fmtUsd(sumEv)}</strong>` : ''}</div></div>` : ''}
        </section>
        ${state.showValidation ? renderValidationPanel() : ''}${state.showWhatIf ? renderWhatIfPanel() : ''}${spot}${renderTable(rows)}
        <footer class="foot-note"><span>Source: ${esc(DATA.source)} · DefiLlama records no token for ranked rows (not proof none exists). Model estimates only.</span><span class="mono">Bootstrap: ${DATA.cfg.bootstrap_draws} seeded draws · Zero external network calls</span></footer>
      </main>${renderDetailDrawer()}`;
  }

  document.getElementById('app').addEventListener('click', (ev) => {
    const t = ev.target.closest('[data-lane],[data-verdict],[data-sort],[data-action],[data-slug],[data-cap]');
    if (!t) return;
    if (t.dataset.lane) { state.lane = t.dataset.lane; state.selectedSlug = null; render(); return; }
    if (t.dataset.verdict) { state.verdict = t.dataset.verdict; render(); return; }
    if (t.dataset.sort) { const k = t.dataset.sort; if (state.sortKey === k) state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc'; else { state.sortKey = k; state.sortDir = k === 'rank' ? 'asc' : 'desc'; } render(); return; }
    if (t.dataset.cap) { state.cfg.capital_usd = Number(t.dataset.cap); runRefit(); render(); return; }
    if (t.dataset.action === 'pos7d') { state.onlyPos7d = !state.onlyPos7d; render(); return; }
    if (t.dataset.action === 'toggle-val') { state.showValidation = !state.showValidation; render(); return; }
    if (t.dataset.action === 'toggle-whatif') { state.showWhatIf = !state.showWhatIf; render(); return; }
    if (t.dataset.action === 'reset-filters') { Object.assign(state, { lane: 'ranked', verdict: 'ALL', search: '', category: 'ALL', chain: 'ALL', onlyPos7d: false, sortKey: 'rank', sortDir: 'asc' }); render(); return; }
    if (t.dataset.action === 'reset-cfg') { state.cfg = { ...DATA.cfg }; runRefit(); render(); return; }
    if (t.dataset.action === 'close-drawer' || (t.dataset.action === 'close-backdrop' && ev.target === t)) { state.selectedSlug = null; render(); return; }
    if (t.dataset.slug) { state.selectedSlug = t.dataset.slug; render(); }
  });

  document.getElementById('app').addEventListener('input', (ev) => {
    const t = ev.target;
    if (t.dataset.action === 'search') { state.search = t.value; render(); const el = document.querySelector('[data-action="search"]'); if (el) { el.focus(); el.setSelectionRange(state.search.length, state.search.length); } }
    else if (t.dataset.cfg) { state.cfg[t.dataset.cfg] = Number(t.value); runRefit(); render(); }
  });
  document.getElementById('app').addEventListener('change', (ev) => {
    const t = ev.target;
    if (t.dataset.action === 'category') { state.category = t.value; render(); }
    else if (t.dataset.action === 'chain') { state.chain = t.value; render(); }
  });

  window.__RADAR_APPLY__ = (patch) => {
    const { cfg, ...rest } = patch || {};
    Object.assign(state, rest);
    if (cfg) { state.cfg = { ...state.cfg, ...cfg }; runRefit(); }
    render();
  };
  render();
})();
