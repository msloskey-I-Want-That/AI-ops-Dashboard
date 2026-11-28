import { supabase } from './supabase-client.js';

const el = (id) => document.getElementById(id);
const esc = (s) => (s == null ? '' : String(s).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])));
const nf = new Intl.NumberFormat('en-US');
const n0 = (v) => nf.format(Number(v || 0));

let timer = null;
let currentId = null;

function bytes(b) {
  b = Number(b || 0);
  if (!b) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
  return `${(b / 1024 ** i).toFixed(i > 1 ? 1 : 0)} ${u[i]}`;
}
function agoIso(iso) {
  if (!iso) return '—';
  const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
function when(iso) {
  return iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—';
}

const SEG = [
  ['indexed', 'Readable', '#5ee7ff'],
  ['needs_ocr', 'Needs OCR', '#ffc46b'],
  ['stored_unparsed', 'Stored, unreadable', '#4d8dff'],
  ['unprocessable', 'Unprocessable', '#ff6b6a'],
  ['withdrawn', 'Withdrawn', '#8a93a6'],
  ['other', 'Other', '#6a4dff'],
];

function ring(pct, key) {
  const C = 2 * Math.PI * 40;
  const label = pct >= 0.9995 ? '100' : (pct * 100).toFixed(pct >= 0.99 ? 1 : 0);
  return `
  <div class="hud-gauge hud-${key} matter-ring">
    <svg viewBox="0 0 100 100"><circle class="g-track" cx="50" cy="50" r="40"/><circle class="g-fill" cx="50" cy="50" r="40" stroke-dasharray="${C.toFixed(1)}" stroke-dashoffset="${C.toFixed(1)}" data-offset="${(C * (1 - pct)).toFixed(1)}" transform="rotate(-90 50 50)"/></svg>
    <div class="g-center"><span class="g-pct">${label}<small>%</small></span></div>
  </div>`;
}

function render(d) {
  const p = d.project;
  if (!p) {
    el('matter-body').innerHTML = '<div class="error-msg">Matter not found.</div>';
    return;
  }
  const s = d.snapshot;
  const c = d.cache;
  const led = d.ledger || {};
  const total = Number(s?.sources_total || 0);
  const indexed = Number(s?.indexed || 0);
  const pct = total ? Math.min(1, indexed / total) : 0;
  const unread = Number(s?.stored_unparsed || 0) + Number(s?.unprocessable || 0);
  const failedQ = Number(s?.extra?.failed_queue || 0);
  const key = s?.check_error || failedQ || Number(c?.missing_from_gcs || 0) ? 'bad' : Number(s?.needs_ocr || 0) ? 'warn' : 'ok';

  // pipeline
  const tracked = Number(c?.total_files || 0);
  const missing = Number(c?.missing_from_gcs || 0);
  const inStore = Math.max(0, tracked - missing);
  const ingested = Math.max(0, inStore - Number(c?.not_ingested || 0));
  const max = Math.max(tracked, total, 1);
  const step = (label, val, sub, tone) => `
    <div class="mt-step">
      <div class="mt-step-top"><span>${label}</span><span class="mono">${n0(val)}</span></div>
      <div class="mt-bar"><span style="width:${Math.max(0.6, (val / max) * 100).toFixed(2)}%;${tone ? `background:${tone}` : ''}"></span></div>
      ${sub ? `<div class="mt-step-sub">${sub}</div>` : ''}
    </div>`;

  const segTotal = SEG.reduce((a, [k]) => a + Number(s?.[k] || 0), 0) || 1;
  const stack = SEG.map(([k, , col]) => {
    const v = Number(s?.[k] || 0);
    return v ? `<span title="${k}: ${n0(v)}" style="width:${Math.max(0.5, (v / segTotal) * 100).toFixed(2)}%;background:${col}"></span>` : '';
  }).join('');
  const legend = SEG.filter(([k]) => Number(s?.[k] || 0) > 0)
    .map(([k, label, col]) => `<span class="mt-leg"><i style="background:${col}"></i>${label} <b class="mono">${n0(s[k])}</b></span>`)
    .join('');

  const ex = s?.extra?.exceptions;
  const exHtml = ex
    ? `<div class="hud-section-title">ATLAS</div>
       <div class="hud-panel mt-pad">
         <div class="mt-kv"><span>Pending queue</span><b class="mono">${n0(s.extra.pending_queue)}</b></div>
         <div class="mt-kv"><span>Failed queue</span><b class="mono ${failedQ ? 'is-bad' : ''}">${n0(s.extra.failed_queue)}</b></div>
         ${Object.entries(ex).filter(([, v]) => Number(v) > 0).map(([k, v]) => `<div class="mt-kv"><span>${esc(k.replace(/_/g, ' ').toLowerCase())}</span><b class="mono">${n0(v)}</b></div>`).join('')}
       </div>`
    : '';

  const bat = (d.batches || [])
    .map((b) => {
      const tone = b.status === 'done' ? 'ok' : b.status === 'failed' || b.status === 'stalled' ? 'bad' : 'warn';
      const acked = b.health_ack_at ? ' <span class="mt-acked">acknowledged</span>' : '';
      return `<div class="hud-act mt-batch">
        <span class="hud-dot hud-${tone}"></span>
        <span class="hud-act-name">${esc(b.status)}${acked}${b.error ? `<div class="mt-err">${esc(b.error)}</div>` : ''}</span>
        <span class="hud-act-meta mono">${n0(b.file_count)} files · ${bytes(b.total_bytes)}</span>
        <span class="hud-act-time mono">${agoIso(b.finished_at || b.sealed_at)}</span>
      </div>`;
    })
    .join('');

  const ledChips = Object.entries(led).map(([k, v]) => `<span class="mt-chip">${esc(k.replace(/_/g, ' '))} <b class="mono">${n0(v)}</b></span>`).join('');

  el('matter-body').innerHTML = `
    <svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs><linearGradient id="hudGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#5ee7ff"/><stop offset="1" stop-color="#4d8dff"/></linearGradient></defs></svg>
    <a class="hud-link mt-back" href="#/today">← Back</a>
    <div class="today-title">MATTER</div>
    <h1 class="mt-title">${esc(p.display_name)}</h1>
    <div class="today-date">${esc(p.ingest_mode || '')}${p.last_synced_at ? ` · Drive synced ${agoIso(p.last_synced_at)}` : ''}${s?.checked_at ? ` · matter checked ${agoIso(s.checked_at)}` : ''}</div>
    ${s?.check_error ? `<div class="hud-banner hud-bad mt-gap">Could not read the matter database: ${esc(s.check_error)}</div>` : ''}

    <div class="hud-hero mt-hero">
      <div class="hud-panel hud-core-panel">${s ? ring(pct, key) : '<div class="hud-empty">No matter data yet</div>'}<div class="hud-core-sub mono">readable sources</div></div>
      <div class="hud-readouts">
        <div class="hud-panel hud-readout"><div class="ro-label">In matter</div><div class="ro-value mono">${s ? n0(total) : '—'}</div><div class="ro-sub mono">sources</div></div>
        <div class="hud-panel hud-readout"><div class="ro-label">Needs OCR</div><div class="ro-value mono ${Number(s?.needs_ocr) ? 'is-warn' : ''}">${s ? n0(s.needs_ocr) : '—'}</div><div class="ro-sub mono">${s ? n0(unread) + ' unreadable' : ''}</div></div>
        <div class="hud-panel hud-readout"><div class="ro-label">Batches</div><div class="ro-value mono">${n0(d.batch_counts?.done)}</div><div class="ro-sub mono">${n0(d.batch_counts?.failed)} failed · ${n0(d.batch_counts?.held)} held</div></div>
      </div>
    </div>

    <div class="hud-section-title">PIPELINE</div>
    <div class="hud-panel mt-pad">
      ${tracked ? step('Tracked in Drive', tracked, '') : ''}
      ${tracked ? step('In storage bucket', inStore, missing ? `${n0(missing)} missing from storage` : 'none missing', missing ? '#ff6b6a' : '') : ''}
      ${tracked ? step('Ingested', ingested, Number(c?.not_ingested) ? `${n0(c.not_ingested)} not ingested yet` : '') : ''}
      ${s ? step('Sources in matter database', total, 'documents after extraction and de-duplication, so this can differ from file counts') : ''}
      ${!tracked && !s ? '<div class="hud-empty">No data yet.</div>' : ''}
    </div>

    ${s ? `<div class="hud-section-title">MATTER DATABASE</div>
    <div class="hud-panel mt-pad"><div class="mt-stack">${stack}</div><div class="mt-legend">${legend}</div></div>` : ''}

    ${exHtml}

    <div class="hud-section-title">DRIVE LEDGER</div>
    <div class="hud-panel mt-pad">${ledChips || '<span class="hud-empty">No ledger rows.</span>'}</div>

    <div class="hud-section-title">RECENT BATCHES</div>
    <div class="hud-panel hud-list">${bat || '<div class="hud-empty">No batches yet.</div>'}</div>
    <div class="hud-foot mono">Updated ${when(d.server_time)}</div>`;

  requestAnimationFrame(() => document.querySelectorAll('#matter-body .g-fill').forEach((n) => (n.style.strokeDashoffset = n.dataset.offset)));
}

async function load() {
  if (!currentId) return;
  const { data, error } = await supabase.rpc('get_matter_detail', { p_project_id: currentId });
  if (error) {
    el('matter-body').innerHTML = `<div class="error-msg">Could not load matter: ${esc(error.message)}</div>`;
    return;
  }
  render(data);
}

export function initMatterView(id) {
  stopMatterView();
  currentId = id;
  el('matter-body').innerHTML = '<div class="glass-loading">Loading…</div>';
  load();
  timer = setInterval(load, 30000);
}

export function stopMatterView() {
  if (timer) clearInterval(timer);
  timer = null;
}
