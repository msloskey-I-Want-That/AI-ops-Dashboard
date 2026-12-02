import { supabase } from './supabase-client.js';
import { setBatchStatus, denyBatch } from './approvals.js';
import { signInWithGoogle } from './auth.js';

const el = (id) => document.getElementById(id);
const esc = (s) => (s == null ? '' : String(s).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])));

let timer = null;
let clockTimer = null;
let userEmail = null;

const nf = new Intl.NumberFormat('en-US');
function compact(n) {
  n = Number(n || 0);
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 1 : 2).replace(/\.?0+$/, '')}M`;
  if (n >= 1e4) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K`;
  return nf.format(n);
}
function bytes(b) {
  b = Number(b || 0);
  if (!b) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
  return `${(b / 1024 ** i).toFixed(i > 1 ? 1 : 0)} ${u[i]}`;
}
function ago(sec) {
  if (sec == null) return 'never';
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  return `${Math.floor(sec / 86400)}d ago`;
}
const agoIso = (iso) => (iso ? ago(Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000))) : '—');

// The runner (PC host) refresh token died: reconnecting Google in the browser does NOT fix it,
// the runner itself has to be re-authorized once on its PC.
const RUNNER_AUTH_ERR = /invalid_grant|token refresh/i;
const RUNNER_AUTH_MSG = 'The runner needs re-authorizing: its Google login on the PC expired. Re-authorize it on the runner PC, then retry. Reconnecting Google here will not fix it. If you already copied the files yourself, just Acknowledge.';
// The dashboard's own browser session expired: Reconnect fixes that.
const GOOGLE_AUTH_ERR = /google session|session.*expired/i;
const GOOGLE_AUTH_MSG = 'Google login expired. Reconnect, then retry. If you already copied the files yourself, just Acknowledge.';

// ---------- data ----------
async function fetchAll() {
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const [health, pending, recent] = await Promise.all([
    supabase.rpc('get_health_overview'),
    supabase
      .from('ingest_batches')
      .select('id,project_id,kind,file_count,total_bytes,sealed_at,ingestion_projects(display_name)')
      .eq('status', 'pending_approval')
      .order('sealed_at', { ascending: false }),
    supabase
      .from('ingest_batches')
      .select('id,status,file_count,total_bytes,finished_at,ingestion_projects(display_name)')
      .gte('finished_at', since)
      .order('finished_at', { ascending: false })
      .limit(20),
  ]);
  if (health.error) throw health.error;
  return { health: health.data, pending: pending.data || [], recent: recent.data || [] };
}

// ---------- pieces ----------
function runnerState(r) {
  if (!r || r.age_sec == null) return { key: 'warn', label: 'NO SIGNAL', sub: 'Runner has not reported yet' };
  const who = `${r.host || 'runner'} · v${r.version || '?'}`;
  // Working: a batch is running and still heartbeating. Normal, not a problem.
  if (r.state === 'working') return { key: 'ok', label: 'WORKING', sub: `${r.working_on || 'Running a batch'} · ${who}` };
  if (r.state === 'idle') return { key: 'ok', label: 'ONLINE', sub: `${who} · ${ago(r.age_sec)}` };
  if (r.age_sec > 600) return { key: 'bad', label: 'NOT RESPONDING', sub: `No activity for ${ago(r.age_sec).replace(' ago', '')}` };
  return { key: 'ok', label: 'ONLINE', sub: `${who} · ${ago(r.age_sec)}` };
}

function core(state) {
  return `
  <div class="hud-core hud-${state.key}${state.label === 'WORKING' ? ' is-working' : ''}" aria-label="Runner ${state.label}">
    <svg viewBox="0 0 160 160" width="100%" height="100%">
      <circle class="core-ring r3" cx="80" cy="80" r="74" />
      <circle class="core-ring r2" cx="80" cy="80" r="58" />
      <g class="core-ticks">${Array.from({ length: 36 }, (_, i) => `<line x1="80" y1="8" x2="80" y2="${i % 3 === 0 ? 17 : 13}" transform="rotate(${i * 10} 80 80)"/>`).join('')}</g>
      <g class="core-reticle">
        <path d="M80 14 A66 66 0 0 1 146 80" /><path d="M80 146 A66 66 0 0 1 14 80" />
      </g>
      <g class="core-cross"><path d="M80 2v10M80 148v10M2 80h10M148 80h10" /></g>
      <line class="core-scan" x1="38" y1="80" x2="122" y2="80" />
      <circle class="core-pulse" cx="80" cy="80" r="30" />
      <circle class="core-dot" cx="80" cy="80" r="22" />
    </svg>
    <div class="core-label">${state.label}</div>
  </div>`;
}

function gauge(p) {
  const total = Number(p.sources_total || 0);
  const indexed = Number(p.indexed || 0);
  const pct = total > 0 ? Math.min(1, indexed / total) : 0;
  const bad = p.check_error || Number(p.missing_from_gcs || 0) > 0;
  const warn = Number(p.needs_ocr || 0) > 0;
  const key = bad ? 'bad' : warn ? 'warn' : 'ok';
  const C = 2 * Math.PI * 40;
  const label = pct >= 0.9995 ? '100' : (pct * 100).toFixed(pct >= 0.99 ? 1 : 0);
  return `
  <a class="hud-gauge hud-${key}" href="#/matter/${esc(p.id)}" title="${esc(p.display_name)}: ${nf.format(indexed)} of ${nf.format(total)} readable">
    <svg viewBox="0 0 100 100">
      <circle class="g-track" cx="50" cy="50" r="40" />
      <circle class="g-fill" cx="50" cy="50" r="40" stroke-dasharray="${C.toFixed(1)}" stroke-dashoffset="${C.toFixed(1)}" data-offset="${(C * (1 - pct)).toFixed(1)}" transform="rotate(-90 50 50)" />
    </svg>
    <div class="g-center"><span class="g-pct">${label}<small>%</small></span></div>
    <div class="g-name">${esc(p.display_name)}</div>
    <div class="g-sub">${compact(total)} files${Number(p.needs_ocr) ? ` · ${p.needs_ocr} OCR` : ''}</div>
  </a>`;
}

function render(d) {
  const { health: h, pending, recent } = d;
  const rs = runnerState(h.runner);
  const att = (h.attention || []).filter((a) => a.kind !== 'pending_approval');
  const bad = att.filter((a) => a.severity === 'bad');
  const warn = att.filter((a) => a.severity === 'warn');
  const held = att.filter((a) => a.kind === 'held').length;

  let status = { key: 'ok', text: 'ALL SYSTEMS NOMINAL' };
  if (rs.key === 'bad' || bad.length) status = { key: 'bad', text: rs.key === 'bad' ? 'RUNNER NOT RESPONDING' : `${bad.length} ISSUE${bad.length > 1 ? 'S NEED' : ' NEEDS'} ATTENTION` };
  else if (pending.length || warn.length || rs.key === 'warn') status = { key: 'warn', text: pending.length ? `${pending.length} BATCH${pending.length > 1 ? 'ES' : ''} AWAITING YOUR APPROVAL` : 'ATTENTION ADVISED' };

  const done24 = recent.filter((b) => b.status === 'done');
  const files24 = done24.reduce((s, b) => s + Number(b.file_count || 0), 0);
  const bytes24 = done24.reduce((s, b) => s + Number(b.total_bytes || 0), 0);
  const failed24 = recent.filter((b) => b.status === 'failed').length;

  const gauges = (h.projects || []).filter((p) => p.matter_checked_at).sort((a, b) => Number(b.sources_total) - Number(a.sources_total));

  const pendHtml = pending.length
    ? pending
        .map(
          (b) => `
    <div class="hud-row hud-warn" data-batch="${esc(b.id)}">
      <div class="hud-row-main">
        <div class="hud-row-title">${esc(b.ingestion_projects?.display_name || 'Unmapped folder')}</div>
        <div class="hud-row-sub mono">${nf.format(b.file_count || 0)} files · ${bytes(b.total_bytes)} · sealed ${agoIso(b.sealed_at)}</div>
      </div>
      <div class="hud-row-actions">
        <button class="hud-btn hud-btn-go" data-act="approve" data-id="${esc(b.id)}">Approve</button>
        <button class="hud-btn" data-act="hold" data-id="${esc(b.id)}">Hold</button>
        <button class="hud-btn hud-btn-no" data-act="deny" data-id="${esc(b.id)}" title="Never run this batch; files marked ignored">Deny</button>
        <a class="hud-btn hud-btn-ghost" href="#/approvals?batch=${esc(b.id)}">Details</a>
      </div>
    </div>`
        )
        .join('')
    : '';

  const attHtml = att
    .slice(0, 5)
    .map((a) => {
      const canAck = (a.kind === 'failed' || a.kind === 'stalled') && a.batch_id;
      const failedKind = a.kind === 'failed' || a.kind === 'stalled';
      const runnerAuth = failedKind && RUNNER_AUTH_ERR.test(a.detail || '');
      const authErr = failedKind && !runnerAuth && GOOGLE_AUTH_ERR.test(a.detail || '');
      const actions = [
        authErr ? '<button class="hud-btn hud-btn-go" data-reconnect="1">Reconnect Google</button>' : '',
        canAck ? `<button class="hud-btn" data-ack="${esc(a.batch_id)}">Acknowledge</button>` : '',
        a.kind === 'held' && a.batch_id ? `<a class="hud-btn hud-btn-ghost" href="#/approvals?batch=${esc(a.batch_id)}">Open</a>` : '',
      ].join('');
      return `
    <div class="hud-row hud-${a.severity === 'bad' ? 'bad' : a.severity === 'warn' ? 'warn' : 'info'}">
      <div class="hud-row-main">
        <div class="hud-row-title">${esc(a.project)} · ${esc(a.title)}</div>
        <div class="hud-row-sub">${esc(a.detail)}</div>
        ${runnerAuth ? `<div class="hud-row-sub">${esc(RUNNER_AUTH_MSG)}</div>` : ''}
        ${authErr ? `<div class="hud-row-sub">${esc(GOOGLE_AUTH_MSG)}</div>` : ''}
      </div>
      ${actions ? `<div class="hud-row-actions">${actions}</div>` : ''}
    </div>`;
    })
    .join('');

  const clean = pending.filter((b) => b.project_id && b.kind !== 'unprovisioned' && b.kind !== 'unrouted');
  const bulk = clean.length >= 2
    ? `<div class="hud-bulk"><span class="mono">${clean.length} clean batches ready · ${nf.format(clean.reduce((s, b) => s + Number(b.file_count || 0), 0))} files</span><button class="hud-btn hud-btn-go" id="btn-approve-all">Approve all ${clean.length}</button></div>`
    : '';
  const needs = bulk + pendHtml + attHtml;
  const more = att.length > 5 ? `<a class="hud-link" href="#/health">${att.length - 5} more on Health →</a>` : '';

  const actHtml = recent.length
    ? recent
        .map(
          (b) => `
    <div class="hud-act">
      <span class="hud-dot hud-${b.status === 'done' ? 'ok' : b.status === 'failed' ? 'bad' : 'warn'}"></span>
      <span class="hud-act-name">${esc(b.ingestion_projects?.display_name || 'Unmapped')}</span>
      <span class="hud-act-meta mono">${nf.format(b.file_count || 0)} files · ${esc(b.status)}</span>
      <span class="hud-act-time mono">${agoIso(b.finished_at)}</span>
    </div>`
        )
        .join('')
    : '<div class="hud-empty">No batches finished in the last 24 hours.</div>';

  el('today-body').innerHTML = `
    <svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs><linearGradient id="hudGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#5ee7ff"/><stop offset="1" stop-color="#4d8dff"/></linearGradient></defs></svg>
    <div class="hud-banner hud-${status.key}"><span class="hud-banner-dot"></span>${status.text}</div>

    <div class="hud-hero">
      <div class="hud-panel hud-core-panel">
        ${core(rs)}
        <div class="hud-core-sub mono">${esc(rs.sub)}</div>
      </div>
      <div class="hud-readouts">
        <div class="hud-panel hud-readout"><div class="ro-label">Batches done · 24h</div><div class="ro-value mono" data-count="${done24.length}">0</div><div class="ro-sub mono">${failed24 ? `${failed24} failed` : 'none failed'}</div></div>
        <div class="hud-panel hud-readout"><div class="ro-label">Files ingested · 24h</div><div class="ro-value mono" data-count="${files24}">0</div><div class="ro-sub mono">${bytes(bytes24)}</div></div>
        <div class="hud-panel hud-readout"><div class="ro-label">Awaiting approval</div><div class="ro-value mono ${pending.length ? 'is-warn' : ''}" data-count="${pending.length}">0</div><div class="ro-sub mono">${held} held</div></div>
      </div>
    </div>

    <div class="hud-section-title">NEEDS YOU</div>
    <div class="hud-panel hud-list">${needs || '<div class="hud-empty">Nothing needs you right now.</div>'}${more}</div>

    <div class="hud-section-title">FLEET <span class="hud-section-sub">${gauges.length} matters · ring = readable sources</span></div>
    <div class="hud-grid">${gauges.map(gauge).join('') || '<div class="hud-empty">No matter data yet.</div>'}</div>

    <div class="hud-section-title">LAST 24 HOURS</div>
    <div class="hud-panel hud-list">${actHtml}</div>
    <div class="hud-foot mono">Updated <span id="today-updated">just now</span> · refreshes every 30s</div>
  `;

  // animate gauges + counters
  requestAnimationFrame(() => {
    document.querySelectorAll('#today-body .g-fill').forEach((c) => (c.style.strokeDashoffset = c.dataset.offset));
  });
  document.querySelectorAll('#today-body [data-count]').forEach((n) => countUp(n, Number(n.dataset.count)));
  bindActions();
  bindBulk(clean);
  bindHealthFixes();
}

// Acknowledge failed/stalled batches (same RPC as the Health view) and reconnect Google.
function bindHealthFixes() {
  document.querySelectorAll('#today-body [data-ack]').forEach((b) =>
    b.addEventListener('click', async () => {
      b.disabled = true;
      b.textContent = '…';
      const { error } = await supabase.rpc('ack_health_item', { p_batch_id: b.dataset.ack });
      if (error) {
        b.disabled = false;
        b.textContent = 'Failed';
        return;
      }
      load();
    })
  );
  document.querySelectorAll('#today-body [data-reconnect]').forEach((b) =>
    b.addEventListener('click', async () => {
      b.disabled = true;
      b.textContent = 'Opening Google…';
      try {
        await signInWithGoogle();
      } catch {
        b.disabled = false;
        b.textContent = 'Failed';
      }
    })
  );
}

function countUp(node, to) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || to < 2) {
    node.textContent = nf.format(to);
    return;
  }
  const t0 = performance.now();
  const dur = 700;
  const step = (t) => {
    const k = Math.min(1, (t - t0) / dur);
    node.textContent = nf.format(Math.round(to * (1 - Math.pow(1 - k, 3))));
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function bindBulk(clean) {
  const btn = el('btn-approve-all');
  if (!btn) return;
  let armed = false;
  btn.addEventListener('click', async () => {
    if (!armed) {
      armed = true;
      btn.textContent = `Tap to confirm ${clean.length}`;
      btn.classList.add('is-armed');
      setTimeout(() => {
        if (btn.isConnected && armed) { armed = false; btn.textContent = `Approve all ${clean.length}`; btn.classList.remove('is-armed'); }
      }, 4000);
      return;
    }
    btn.disabled = true;
    let ok = 0;
    for (const b of clean) {
      btn.textContent = `Approving ${ok + 1} of ${clean.length}…`;
      try { await setBatchStatus(b.id, 'approved', userEmail); ok++; } catch { /* keep going; shown below */ }
    }
    btn.textContent = ok === clean.length ? `Approved ${ok}` : `Approved ${ok} of ${clean.length}`;
    setTimeout(load, 800);
  });
}

// Two-step approve: first tap arms the button, second tap within 4s sends it.
function bindActions() {
  document.querySelectorAll('#today-body [data-act]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      const act = btn.dataset.act;
      if ((act === 'approve' || act === 'deny') && btn.dataset.armed !== '1') {
        btn.dataset.armed = '1';
        btn.textContent = 'Tap to confirm';
        btn.classList.add('is-armed');
        setTimeout(() => {
          if (btn.isConnected && btn.dataset.armed === '1') {
            btn.dataset.armed = '';
            btn.textContent = act === 'approve' ? 'Approve' : 'Deny';
            btn.classList.remove('is-armed');
          }
        }, 4000);
        return;
      }
      const row = btn.closest('.hud-row');
      row?.querySelectorAll('button').forEach((b) => (b.disabled = true));
      btn.textContent = act === 'approve' ? 'Approving…' : act === 'deny' ? 'Denying…' : 'Holding…';
      try {
        if (act === 'deny') await denyBatch(id, 'denied from Today view');
        else await setBatchStatus(id, act === 'approve' ? 'approved' : 'held', userEmail);
        load();
      } catch (err) {
        btn.textContent = 'Failed';
        row?.querySelectorAll('button').forEach((b) => (b.disabled = false));
      }
    });
  });
}

async function load() {
  try {
    const d = await fetchAll();
    render(d);
  } catch (err) {
    el('today-body').innerHTML = `<div class="error-msg">Could not load Today: ${esc(err.message || err)}</div>`;
  }
}

function tickClock() {
  const n = new Date();
  const c = el('today-clock');
  if (c) c.textContent = n.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const d = el('today-date');
  if (d) d.textContent = n.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
}

export function initTodayView(email) {
  userEmail = email || userEmail;
  stopTodayView();
  tickClock();
  clockTimer = setInterval(tickClock, 30000);
  load();
  timer = setInterval(load, 30000);
}

export function stopTodayView() {
  if (timer) clearInterval(timer);
  if (clockTimer) clearInterval(clockTimer);
  timer = clockTimer = null;
}
