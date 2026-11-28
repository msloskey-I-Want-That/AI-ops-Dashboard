import { supabase } from './supabase-client.js';

const el = (id) => document.getElementById(id);
const esc = (s) => (s == null ? '' : String(s).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])));
const nf = new Intl.NumberFormat('en-US');
let timer = null;
let seq = 0;
let bound = false;

const LABEL = {
  ingested: ['In the matter', 'ok'],
  copied: ['In storage, not yet ingested', 'warn'],
  approved: ['Approved, waiting for the runner', 'warn'],
  pending_approval: ['Waiting for your approval', 'warn'],
  held_unprovisioned: ['Held: matter not set up', 'warn'],
  held_unrouted: ['Held: no matter chosen', 'warn'],
  held_conflict: ['Held: conflict', 'warn'],
  skipped_duplicate: ['Skipped: exact duplicate', 'info'],
  ignored: ['Ignored / superseded', 'info'],
  failed: ['Failed', 'bad'],
};

function bytes(b) {
  b = Number(b || 0);
  if (!b) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
  return `${(b / 1024 ** i).toFixed(i > 1 ? 1 : 0)} ${u[i]}`;
}

async function run(q) {
  const my = ++seq;
  const out = el('search-body');
  if (q.trim().length < 2) {
    out.innerHTML = '<div class="hud-empty">Type at least 2 characters.</div>';
    return;
  }
  out.innerHTML = '<div class="glass-loading">Searching…</div>';
  const { data, error } = await supabase.rpc('search_files', { q });
  if (my !== seq) return;
  if (error) {
    out.innerHTML = `<div class="error-msg">Search failed: ${esc(error.message)}</div>`;
    return;
  }
  if (!data.length) {
    out.innerHTML = '<div class="hud-empty">No files match. Only files the Drive sync has seen are searchable here.</div>';
    return;
  }
  out.innerHTML =
    `<div class="hud-section-title">${data.length}${data.length === 60 ? '+' : ''} RESULT${data.length === 1 ? '' : 'S'}</div><div class="hud-panel hud-list">` +
    data
      .map((r) => {
        const [label, tone] = LABEL[r.status] || [r.status, 'info'];
        return `<div class="hud-row hud-${tone}">
          <div class="hud-row-main">
            <div class="hud-row-title">${esc(r.name)}${r.is_revision ? ' <span class="mt-acked">newer version</span>' : ''}</div>
            <div class="hud-row-sub">${r.project_id ? `<a class="hud-link-inline" href="#/matter/${esc(r.project_id)}">${esc(r.project)}</a>` : 'No matter'} · ${esc(label)}${r.size_bytes ? ' · ' + bytes(r.size_bytes) : ''}</div>
            <div class="hud-row-sub mono">${esc(r.drive_rel_path || '')}</div>
            ${r.gcs_object ? `<div class="hud-row-sub mono">${esc(r.gcs_object)}</div>` : ''}
          </div></div>`;
      })
      .join('') +
    '</div>';
}

export function initSearchView() {
  const input = el('search-q');
  if (!bound) {
    bound = true;
    input.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => run(input.value), 300);
    });
  }
  if (!input.value) el('search-body').innerHTML = '<div class="hud-empty">Start typing a file name.</div>';
  setTimeout(() => input.focus(), 50);
}
export function stopSearchView() {
  clearTimeout(timer);
}
