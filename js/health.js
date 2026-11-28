import { supabase } from './supabase-client.js';

const el = (id) => document.getElementById(id);
const esc = (s) => (s == null ? '' : String(s).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])));
const num = (n) => Number(n || 0).toLocaleString();

let timer = null;

function ago(sec) {
  if (sec == null) return 'never';
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  return `${Math.floor(sec / 86400)}d ago`;
}

function agoFrom(iso, now) {
  if (!iso) return '—';
  return ago(Math.max(0, Math.floor((now - new Date(iso).getTime()) / 1000)));
}

// Runner is "up" if it reported within 10 min — the same threshold the offline push uses.
function runnerState(r) {
  if (!r || r.age_sec == null) return { cls: 'health-warn', label: 'Not reporting yet', detail: 'No heartbeat has been received.' };
  if (r.age_sec > 600) return { cls: 'health-bad', label: 'OFFLINE', detail: `Last heard from ${r.host || 'runner'} ${ago(r.age_sec)}.` };
  return { cls: 'health-ok', label: 'Running', detail: `${r.host || 'runner'} · version ${r.version || '?'} · last check-in ${ago(r.age_sec)}` };
}

const SEV = { bad: 'health-bad', warn: 'health-warn', info: 'health-info' };

function render(h) {
  const now = new Date(h.server_time).getTime();
  const rs = runnerState(h.runner);
  const att = h.attention || [];
  const bad = att.filter((a) => a.severity === 'bad').length;
  const warn = att.filter((a) => a.severity === 'warn').length;
  const cacheAge = h.cache_refreshed_at ? Math.floor((now - new Date(h.cache_refreshed_at).getTime()) / 1000) : null;
  const counts = h.batch_counts || {};

  const overall =
    rs.cls === 'health-bad' || bad
      ? { cls: 'health-bad', text: 'Needs attention' }
      : warn || rs.cls === 'health-warn'
      ? { cls: 'health-warn', text: 'Waiting on you' }
      : { cls: 'health-ok', text: 'All clear' };

  const attHtml = att.length
    ? att
        .map(
          (a) => `
      <div class="health-item ${SEV[a.severity] || ''}">
        <div class="health-item-main">
          <div class="health-item-title"><strong>${esc(a.project)}</strong> · ${esc(a.title)}</div>
          <div class="health-item-detail">${esc(a.detail)} · ${agoFrom(a.ts, now)}</div>
        </div>
        <div class="health-item-actions">
          ${a.kind === 'pending_approval' && a.batch_id ? `<a class="btn btn-primary btn-xs" href="#/approvals?batch=${esc(a.batch_id)}">Review</a>` : ''}
          ${a.kind === 'held' ? `<a class="btn btn-secondary btn-xs" href="#/approvals?batch=${esc(a.batch_id)}">Open</a>` : ''}
          ${a.kind === 'failed' || a.kind === 'stalled' ? `<button class="btn btn-secondary btn-xs" data-ack="${esc(a.batch_id)}">Acknowledge</button>` : ''}
        </div>
      </div>`
        )
        .join('')
    : '<div class="health-empty">Nothing needs you right now.</div>';

  const rows = (h.projects || [])
    .map((p) => {
      const stale = Number(p.not_ingested || 0) + Number(p.missing_from_gcs || 0);
      return `<tr>
        <td><a class="hud-link-inline" href="#/matter/${esc(p.id)}">${esc(p.display_name)}</a></td>
        <td class="num">${num(p.total_files)}</td>
        <td class="num ${Number(p.missing_from_gcs) ? 'text-danger' : ''}">${num(p.missing_from_gcs)}</td>
        <td class="num">${num(p.not_ingested)}</td>
        <td class="num">${num(p.led_pending)}</td>
        <td class="num">${num(p.led_ingested)}</td>
        <td class="num ${p.check_error ? 'text-danger' : ''}">${p.matter_checked_at ? num(p.sources_total) : '—'}</td>
        <td class="num ${Number(p.needs_ocr) ? 'text-danger' : ''}">${p.matter_checked_at ? num(p.needs_ocr) : '—'}</td>
        <td class="num">${p.matter_checked_at ? num(Number(p.stored_unparsed || 0) + Number(p.unprocessable || 0)) : '—'}</td>
        <td>${p.matter_checked_at ? agoFrom(p.matter_checked_at, now) : 'not reported yet'}</td>
        <td>${agoFrom(p.last_done, now)}</td>
      </tr>`;
    })
    .join('');

  el('health-body').innerHTML = `
    <div class="health-top">
      <div class="glass-panel health-hero ${overall.cls}">
        <div class="health-hero-label">Overall</div>
        <div class="health-hero-value">${overall.text}</div>
      </div>
      <div class="glass-panel health-hero ${rs.cls}">
        <div class="health-hero-label">Runner</div>
        <div class="health-hero-value">${rs.label}</div>
        <div class="health-hero-sub">${esc(rs.detail)}</div>
      </div>
      <div class="glass-panel health-hero">
        <div class="health-hero-label">Batches</div>
        <div class="health-hero-value">${num(counts.done)} done</div>
        <div class="health-hero-sub">${num(counts.pending_approval)} awaiting approval · ${num(counts.held)} held · ${num(counts.running)} running</div>
      </div>
    </div>

    <div class="approvals-section">
      <h2>Needs attention (${att.length})</h2>
      <div class="glass-panel health-list">${attHtml}</div>
    </div>

    <div class="approvals-section">
      <h2>By matter</h2>
      <div class="glass-panel">
        <table class="data-table">
          <thead><tr><th>Matter</th><th class="num">Files tracked</th><th class="num">Missing from GCS</th><th class="num">Not ingested</th><th class="num">Awaiting approval</th><th class="num">Ingested via runner</th><th class="num">In matter DB</th><th class="num">Needs OCR</th><th class="num">Stored, unreadable</th><th>Matter checked</th><th>Last batch done</th></tr></thead>
          <tbody>${rows || '<tr><td colspan="11" class="text-muted">No matters.</td></tr>'}</tbody>
        </table>
      </div>
      <p class="health-foot">Tracker counts refreshed ${cacheAge == null ? 'never' : ago(cacheAge)} (updates every 5 minutes).${h.unmapped_ledger_files ? ` ${num(h.unmapped_ledger_files)} files are in folders not yet mapped to a matter.` : ''}</p>
    </div>`;

  document.querySelectorAll('[data-ack]').forEach((b) =>
    b.addEventListener('click', async () => {
      b.disabled = true;
      b.textContent = '…';
      const { error } = await supabase.rpc('ack_health_item', { p_batch_id: b.dataset.ack });
      if (error) {
        b.textContent = 'Failed';
        return;
      }
      loadHealth();
    })
  );
}

async function loadHealth() {
  const { data, error } = await supabase.rpc('get_health_overview');
  if (error) {
    el('health-body').innerHTML = `<div class="error-msg">Could not load health: ${esc(error.message)}</div>`;
    return;
  }
  render(data);
}

export function initHealthView() {
  stopHealthView();
  loadHealth();
  timer = setInterval(loadHealth, 30000);
}

export function stopHealthView() {
  if (timer) clearInterval(timer);
  timer = null;
}
