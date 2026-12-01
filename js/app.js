import { initApprovalsView } from './approvals.js';
import { initHealthView, stopHealthView } from './health.js';
import { initTodayView, stopTodayView } from './today.js';
import { initMatterView, stopMatterView } from './matter.js';
import { initSearchView } from './search.js';
import { supabase } from './supabase-client.js';
import { signInWithGoogle, signOut, getSession, onAuthChange, getCachedGoogleToken, clearGoogleToken } from './auth.js';
import {
  loadProjects,
  loadFiles,
  projectExceeds,
  addProject,
  updateProject,
  setFileStatus,
  bulkSetFileStatus,
  syncProject,
  fileStage,
  loadProgressOverview,
  loadSingleProjectStats,
  verifyIngestion,
  downloadProjectAsZip,
  DOWNLOAD_ZIP_MAX_BYTES,
  setManualCompletion,
  deleteProject,
} from './ingestion.js';

const el = (id) => document.getElementById(id);

let state = {
  session: null,
  projects: [],
  activeProjectId: null,
  files: [],
  editingProjectId: null, // set when the dialog is open in "edit" mode
  selectedFileIds: new Set(),
  activeFilter: null, // null | 'missingFromGcs' | 'notIngested' | 'notTested'
  sortColumn: 'file_name',
  sortDirection: 'asc',
  priorSyncAt: null, // this project's last_synced_at as of when it was opened — the baseline for "new since last sync"
  projectProgress: new Map(), // project_id -> aggregate progress row, used for completion badges
  lastSyncReport: null, // most recent Sync all report (also persisted to localStorage)
};

const FILTER_LABELS = {
  missingFromGcs: 'in Drive, missing from GCS',
  notIngested: 'in GCS, not ingested',
  notTested: 'ingested, not yet verified or tested',
  newSinceSync: 'new in Drive since last sync',
};

function matchesFilter(file, filterKey) {
  if (!filterKey) return true;
  const { inDrive, inGcs, ingested, tested } = fileStage(file);
  if (filterKey === 'missingFromGcs') return inDrive && !inGcs;
  if (filterKey === 'notIngested') return inGcs && !ingested;
  if (filterKey === 'notTested') return ingested && !tested;
  if (filterKey === 'newSinceSync') return isNewSinceSync(file);
  return true;
}

function isNewSinceSync(file) {
  return !!(file.drive_created_time && state.priorSyncAt && new Date(file.drive_created_time) > new Date(state.priorSyncAt));
}

function getVisibleFiles() {
  const filtered = state.files.filter((f) => matchesFilter(f, state.activeFilter));
  const { sortColumn, sortDirection } = state;
  const dir = sortDirection === 'desc' ? -1 : 1;
  return [...filtered].sort((a, b) => {
    const av = a[sortColumn];
    const bv = b[sortColumn];
    // Nulls always sort last regardless of direction — an empty date isn't
    // meaningfully "earliest" or "latest", it's just not there yet.
    if (av == null && bv == null) return 0;
    if (av == null) return 1;
    if (bv == null) return -1;
    if (sortColumn === 'file_name') return av.localeCompare(bv) * dir;
    return (new Date(av) - new Date(bv)) * dir;
  });
}

// ---------------- Auth wiring ----------------

el('btn-sign-in').addEventListener('click', async () => {
  el('auth-error').hidden = true;
  try {
    await signInWithGoogle();
  } catch (err) {
    el('auth-error').textContent = err.message || 'Sign-in failed.';
    el('auth-error').hidden = false;
  }
});

el('btn-sign-out').addEventListener('click', async () => {
  await signOut();
  window.location.reload();
});

onAuthChange((_event, session) => {
  state.session = session;
  renderAuthState();
});

async function init() {
  checkForAuthErrorInUrl();
  try {
    state.session = await getSession();
  } catch (err) {
    console.error('getSession failed:', err);
    el('auth-error').textContent = `Session check failed: ${err.message || err}`;
    el('auth-error').hidden = false;
  }
  renderAuthState();
  if (state.session) {
    try {
      await bootApp();
    } catch (err) {
      console.error('bootApp failed:', err);
      el('no-project-state').hidden = false;
      el('no-project-state').innerHTML = `<p style="color:var(--danger)">Failed to load projects: ${escapeHtml(err.message || String(err))}</p><p class="empty-state-sub">Check the browser console for details.</p>`;
    }
  }
}

// Supabase appends ?error=...&error_description=... (or in the hash) to the
// redirect URL when the OAuth exchange fails, instead of throwing in JS.
// Surface it so failures aren't silent.
function checkForAuthErrorInUrl() {
  const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const queryParams = new URLSearchParams(window.location.search);
  const error = hashParams.get('error') || queryParams.get('error');
  const description =
    hashParams.get('error_description') || queryParams.get('error_description') || '';
  if (error) {
    el('auth-error').textContent = `${error}${description ? `: ${decodeURIComponent(description.replace(/\+/g, ' '))}` : ''}`;
    el('auth-error').hidden = false;
    // Clean the error out of the URL so a refresh doesn't keep showing it.
    window.history.replaceState({}, '', window.location.pathname);
  }
}

function renderAuthState() {
  const signedIn = !!state.session;
  el('auth-screen').hidden = signedIn;
  el('app-shell').hidden = !signedIn;
  if (signedIn) {
    el('user-email').textContent = state.session.user?.email || 'Signed in';
  }
}

async function bootApp() {
  await refreshProjects();
  if (window.location.hash.startsWith('#/approvals') || window.location.hash === '#approvals' || window.location.hash.startsWith('#/health') || window.location.hash.startsWith('#/matter/')) {
    handleRoute();
  } else {
    initTodayView(state.session?.user?.email);
  }
}

// ---------------- Nav ----------------

document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (btn.disabled) return;
    document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('is-active'));
    btn.classList.add('is-active');
    const view = btn.dataset.view;
    document.querySelectorAll('.view').forEach((v) => (v.hidden = true));
    el(`view-${view}`).hidden = false;
    if (view === 'overview') renderOverview();
    if (view === 'filetypes') initFiletypesView();
    if (view === 'config') renderConfigTable();
    if (view === 'approvals') initApprovalsView(state.projects, state.session?.user?.email);
    if (view === 'health') initHealthView();
    else stopHealthView();
    if (view === 'today') initTodayView(state.session?.user?.email);
    else stopTodayView();
    if (view === 'search') initSearchView();
    stopMatterView();
    syncTabbar(view);
    document.body.classList.remove('nav-open');
    window.scrollTo(0, 0);
  });
});

// ---------------- Overview ----------------

let overviewChart = null;
let overviewSizeChart = null;

el('btn-refresh-overview').addEventListener('click', () => renderOverview());

async function renderOverview() {
  const kpiRow = el('overview-kpi-row');
  const note = el('overview-note');
  note.textContent = '';

  let rows;
  try {
    rows = await loadProgressOverview();
  } catch (err) {
    kpiRow.innerHTML = '';
    note.textContent = `Could not load overview: ${err.message || err}`;
    return;
  }

  const synced = rows.filter((r) => Number(r.total_files) > 0);
  const notSynced = rows.filter((r) => Number(r.total_files) === 0);
  // Projects at MJN's scale (millions of files) would visually swallow
  // every other project on a shared chart — break them out separately so
  // the comparison charts stay meaningful for everything else.
  const chartable = synced.filter((r) => Number(r.total_files) <= LARGE_PROJECT_THRESHOLD);
  const largeScale = synced.filter((r) => Number(r.total_files) > LARGE_PROJECT_THRESHOLD);

  const totals = synced.reduce(
    (acc, r) => {
      acc.total += Number(r.total_files);
      acc.missing += Number(r.missing_from_gcs);
      acc.notIngested += Number(r.not_ingested);
      acc.notTested += Number(r.not_tested);
      acc.tested += Number(r.fully_tested);
      acc.bytes += Number(r.total_bytes);
      return acc;
    },
    { total: 0, missing: 0, notIngested: 0, notTested: 0, tested: 0, bytes: 0 }
  );

  const kpi = (label, value, color) => `
    <div class="kpi-card">
      <p class="kpi-label">${escapeHtml(label)}</p>
      <p class="kpi-num mono"${color ? ` style="color:${color}"` : ''}>${value}</p>
    </div>`;
  kpiRow.innerHTML =
    kpi('Files tracked', totals.total.toLocaleString()) +
    kpi('Total data volume', formatBytes(totals.bytes)) +
    kpi('Verified / tested', totals.tested.toLocaleString(), 'var(--stage-tested)') +
    kpi('Queued for ingestion', totals.notIngested.toLocaleString(), 'var(--stage-not-ingested)') +
    kpi('Needs Drive → GCS copy', totals.missing.toLocaleString(), 'var(--stage-missing)');

  note.textContent = notSynced.length
    ? `Not yet synced: ${notSynced.map((r) => r.display_name).join(', ')}.`
    : '';

  const largeSection = el('overview-large-scale');
  if (largeScale.length === 0) {
    largeSection.hidden = true;
  } else {
    largeSection.hidden = false;
    largeSection.innerHTML =
      '<h2 class="section-heading">Large-scale projects (shown separately — too large for the comparison charts)</h2>' +
      '<div class="kpi-row">' +
      largeScale
        .map(
          (r) => `
        <div class="kpi-card large-scale-card">
          <p class="kpi-label">${escapeHtml(r.display_name)}</p>
          <p class="kpi-num mono">${Number(r.total_files).toLocaleString()} files</p>
          <p class="kpi-label">${formatBytes(r.total_bytes)} · ${Number(r.missing_from_gcs).toLocaleString()} need GCS copy · ${Number(r.not_ingested).toLocaleString()} queued</p>
        </div>`
        )
        .join('') +
      '</div>';
  }

  // Sort ascending so the largest project ends up at the top of the
  // horizontal bar (Chart.js renders category index 0 at the bottom).
  const sorted = [...chartable].sort((a, b) => Number(a.total_files) - Number(b.total_files));

  const ctx = document.getElementById('overview-chart');
  const chartData = {
    labels: sorted.map((r) => r.display_name),
    datasets: [
      { label: 'Missing from GCS', data: sorted.map((r) => Number(r.missing_from_gcs)), backgroundColor: '#ff6b6a', stack: 's' },
      { label: 'Not yet ingested', data: sorted.map((r) => Number(r.not_ingested)), backgroundColor: '#ff9552', stack: 's' },
      { label: 'Ingested, not yet verified', data: sorted.map((r) => Number(r.not_tested)), backgroundColor: '#ffd166', stack: 's' },
      { label: 'Verified / tested', data: sorted.map((r) => Number(r.fully_tested)), backgroundColor: '#5ee7ff', stack: 's' },
    ],
  };

  if (overviewChart) {
    overviewChart.data = chartData;
    overviewChart.update();
  } else {
    overviewChart = new Chart(ctx, {
      type: 'bar',
      data: chartData,
      options: {
        indexAxis: 'y',
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { stacked: true, grid: { color: 'rgba(255,255,255,0.08)' }, ticks: { color: '#9a9ca3' } },
          y: { stacked: true, grid: { display: false }, ticks: { color: '#9a9ca3' } },
        },
      },
    });
  }

  // Second chart: data volume by project, sorted independently by size
  // (biggest file count and biggest data volume aren't always the same
  // project — e.g. many small files vs. a few huge ones).
  const sortedBySize = [...chartable].sort((a, b) => Number(a.total_bytes) - Number(b.total_bytes));
  const sizeCtx = document.getElementById('overview-size-chart');
  const sizeData = {
    labels: sortedBySize.map((r) => r.display_name),
    datasets: [
      {
        label: 'Data volume',
        data: sortedBySize.map((r) => Number(r.total_bytes)),
        backgroundColor: '#5ee7ff',
      },
    ],
  };

  if (overviewSizeChart) {
    overviewSizeChart.data = sizeData;
    overviewSizeChart.update();
  } else {
    overviewSizeChart = new Chart(sizeCtx, {
      type: 'bar',
      data: sizeData,
      options: {
        indexAxis: 'y',
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: { label: (ctx) => formatBytes(ctx.parsed.x) } },
        },
        scales: {
          x: {
            grid: { color: 'rgba(255,255,255,0.08)' },
            ticks: { color: '#9a9ca3', callback: (value) => formatBytes(value) },
          },
          y: { grid: { display: false }, ticks: { color: '#9a9ca3' } },
        },
      },
    });
  }
}

async function refreshProjects() {
  state.projects = await loadProjects();
  renderProjectBar();
  renderConfigTable();
  if (!state.activeProjectId && state.projects.length > 0) {
    selectProject(state.projects[0].id);
  } else if (state.projects.length === 0) {
    el('project-panel').hidden = true;
    el('no-project-state').hidden = false;
  }
  // Completion badges depend on a cross-project aggregate that can take a
  // few seconds once any one project reaches hundreds of thousands of rows
  // (MJN-scale). Let it load in the background rather than blocking the
  // whole app on it — chips and the selected project are already usable.
  refreshProjectProgress();
}

async function refreshProjectProgress() {
  try {
    const rows = await loadProgressOverview();
    state.projectProgress = new Map(rows.map((r) => [r.project_id, r]));
  } catch {
    // non-fatal — completion badges just won't show if this fails
  }
  renderProjectBar();
  if (state.activeProjectId) {
    el('project-complete-badge').hidden = !isProjectComplete(state.projectProgress.get(state.activeProjectId));
    renderMarkCompleteButton(state.activeProjectId);
  }
}

// Cheaper alternative for actions that only change one project's numbers
// (a single toggle, a bulk mark within one project, a manual completion
// flip) — avoids re-scanning every other project's files, which matters a
// lot once any one project gets into the hundreds of thousands of rows.
async function refreshSingleProjectProgress(projectId) {
  try {
    const stats = await loadSingleProjectStats(projectId);
    if (stats) state.projectProgress.set(projectId, stats);
  } catch {
    // non-fatal — completion badges just won't show if this fails
  }
  renderProjectBar();
  if (state.activeProjectId === projectId) {
    el('project-complete-badge').hidden = !isProjectComplete(state.projectProgress.get(projectId));
    renderMarkCompleteButton(projectId);
  }
}

// A project is "complete" once every tracked file has cleared its
// strongest available confirmation signal: verified + tested where a case
// database is connected, or ingested + tested (self-reported) otherwise.
// A manual override (for work confirmed offline — e.g. projects too large
// to browse file-by-file in this app) takes precedence over both.
function isProjectComplete(progress) {
  if (!progress) return false;
  if (progress.manually_completed_at) return true;
  if (Number(progress.total_files) === 0) return false;
  const total = Number(progress.total_files);
  // fully_tested counts files that are tested by a person OR verified by the runner
  return Number(progress.fully_tested) === total;
}

function renderProjectBar() {
  const bar = el('project-bar');
  bar.innerHTML = '';
  for (const p of state.projects) {
    const progress = state.projectProgress.get(p.id);
    const complete = isProjectComplete(progress);
    const chip = document.createElement('button');
    chip.className = 'project-chip' + (p.id === state.activeProjectId ? ' is-active' : '') + (complete ? ' is-complete' : '');
    chip.innerHTML = (complete ? '<span class="chip-check">✓</span> ' : '') + escapeHtml(p.display_name);
    if (complete) {
      chip.title = progress?.manually_completed_at
        ? `Marked complete manually by ${progress.manually_completed_by || 'someone'} on ${formatDate(progress.manually_completed_at)}`
        : 'Complete — every file verified/ingested and tested';
    }
    chip.addEventListener('click', () => selectProject(p.id));
    bar.appendChild(chip);
  }
}

const LARGE_PROJECT_THRESHOLD = 20000; // files — loading/rendering more than this in the browser risks a crash

// Loads a project's files for the table view, unless it's too large to
// safely load and render — in which case it shows accurate aggregate stats
// (a cheap server-side query) instead of ever attempting to pull millions
// of individual rows into the browser. Used both when selecting a project
// and after a sync completes.
async function loadAndRenderProjectFiles(projectId) {
  let stats = null;
  try {
    stats = await loadSingleProjectStats(projectId);
    if (stats) state.projectProgress.set(projectId, stats);
  } catch {
    // stats failed — size is probed below before any full load
  }
  renderProjectBar();
  if (state.activeProjectId === projectId) {
    el('project-complete-badge').hidden = !isProjectComplete(stats);
    renderMarkCompleteButton(projectId);
  }

  if (stats && Number(stats.total_files) > LARGE_PROJECT_THRESHOLD) {
    state.files = [];
    state.selectedFileIds = new Set();
    state.activeFilter = null;
    renderLargeProjectStats(stats);
    return;
  }
  // Stats unavailable: never fall back to pulling every row blind — probe size first.
  if (!stats && (await projectExceeds(projectId, LARGE_PROJECT_THRESHOLD))) {
    state.files = [];
    state.selectedFileIds = new Set();
    state.activeFilter = null;
    renderStatsUnavailable();
    return;
  }

  state.files = await loadFiles(projectId);
  state.selectedFileIds = new Set();
  state.activeFilter = null;
  renderFileTable();
}

function renderStatsUnavailable() {
  el('filter-bar').hidden = true;
  el('bulk-bar').hidden = true;
  el('file-table').hidden = true;
  el('empty-state').hidden = false;
  el('empty-state').innerHTML = `
    <p>More than ${LARGE_PROJECT_THRESHOLD.toLocaleString()} files tracked — too many to list here.</p>
    <p class="empty-state-sub">The totals query didn't respond in time, so totals aren't shown right now. Your sync results are saved. Refresh in a minute to see totals.</p>
  `;
}

function renderLargeProjectStats(stats) {
  renderStats(
    Number(stats.total_files),
    Number(stats.missing_from_gcs),
    Number(stats.not_ingested),
    Number(stats.not_tested),
    Number(stats.total_bytes)
  );
  el('filter-bar').hidden = true;
  el('bulk-bar').hidden = true;
  el('file-table').hidden = true;
  el('empty-state').hidden = false;
  el('empty-state').innerHTML = `
    <p>${Number(stats.total_files).toLocaleString()} files tracked — too many to list individually here.</p>
    <p class="empty-state-sub">Loading or rendering this many rows would crash the browser tab, so this view shows complete, accurate totals only, computed directly in the database. Sync, Verify ingestion, and auto-copy to GCS all still work normally regardless of scale.</p>
  `;
}

async function selectProject(projectId) {
  state.activeProjectId = projectId;
  renderProjectBar();
  const project = state.projects.find((p) => p.id === projectId);
  if (!project) return;

  el('no-project-state').hidden = true;
  el('project-panel').hidden = false;
  el('sync-status').hidden = true;

  el('project-title').textContent = project.display_name;
  el('project-complete-badge').hidden = !isProjectComplete(state.projectProgress.get(projectId));
  renderMarkCompleteButton(projectId);
  el('project-meta').textContent =
    `bucket: ${project.gcs_bucket_name || '—'}` +
    `  ·  drive folder: ${project.drive_folder_id || 'not set'}` +
    (project.gcp_project_id ? `  ·  gcp: ${project.gcp_project_id}` : '') +
    (project.exclude_from_sync_all ? '  ·  excluded from Sync all' : '');

  // Captured now, before any sync in this viewing session can move it —
  // this is the baseline "new since last sync" compares against, so it
  // stays meaningful even if you sync a few times while looking at this
  // project, rather than resetting to ~0 immediately after each sync.
  state.priorSyncAt = project.last_synced_at || null;

  await loadAndRenderProjectFiles(projectId);
}

document.querySelectorAll('#file-table thead th.sortable').forEach((th) => {
  th.addEventListener('click', () => {
    const column = th.dataset.sort;
    if (state.sortColumn === column) {
      state.sortDirection = state.sortDirection === 'asc' ? 'desc' : 'asc';
    } else {
      state.sortColumn = column;
      state.sortDirection = 'asc';
    }
    renderFileTable();
  });
});

function renderSortHeaders() {
  document.querySelectorAll('#file-table thead th.sortable').forEach((th) => {
    const isActive = th.dataset.sort === state.sortColumn;
    th.classList.toggle('is-active', isActive);
    th.classList.toggle('is-asc', isActive && state.sortDirection === 'asc');
    th.classList.toggle('is-desc', isActive && state.sortDirection === 'desc');
  });
}

// ---------------- Sync progress dialog ----------------

function openProgressDialog(title) {
  el('sync-progress-title').textContent = title;
  el('sync-progress-phase').textContent = 'Starting…';
  el('sync-progress-log').innerHTML = '';
  const bar = el('sync-progress-bar');
  bar.style.width = '0%';
  bar.classList.add('is-indeterminate');
  el('sync-progress-dialog').showModal();
}

function setProgressPhase(text) {
  el('sync-progress-phase').textContent = text;
}

function setProgressBar(pct) {
  const bar = el('sync-progress-bar');
  bar.classList.remove('is-indeterminate');
  bar.style.width = `${Math.min(100, Math.max(0, pct))}%`;
}

function setProgressIndeterminate() {
  el('sync-progress-bar').classList.add('is-indeterminate');
}

function appendProgressLog(text, cls) {
  const log = el('sync-progress-log');
  const line = document.createElement('div');
  line.className = 'progress-log-line' + (cls ? ` is-${cls}` : '');
  line.textContent = text;
  log.appendChild(line);
  while (log.children.length > 300) log.removeChild(log.firstChild);
  log.scrollTop = log.scrollHeight;
}

el('btn-close-sync-progress').addEventListener('click', () => el('sync-progress-dialog').close());

// Shared handler for syncProject's progress events — used by both the
// single-project Sync button and Sync all. `prefix` lets Sync all tag log
// lines with which project they belong to.
function handleSyncProgressEvent(event, prefix = '') {
  if (event.phase === 'listing') {
    setProgressPhase(`${prefix}Listing Drive and Cloud Storage…`);
    setProgressIndeterminate();
  } else if (event.phase === 'listed') {
    appendProgressLog(`${prefix}Found ${event.driveCount} file(s) in Drive, ${event.gcsCount} object(s) in GCS.`);
  } else if (event.phase === 'copy-start') {
    setProgressPhase(`${prefix}Copying ${event.total} missing file(s) to GCS…`);
  } else if (event.phase === 'copy') {
    setProgressPhase(`${prefix}Copying to GCS — ${event.index}/${event.total}`);
    setProgressBar((event.index / event.total) * 100);
    if (event.outcome === 'copied') appendProgressLog(`${prefix}Copied: ${event.name}`, 'copied');
    else if (event.outcome === 'skipped-exists') appendProgressLog(`${prefix}Already existed: ${event.name}`, 'skipped');
    else if (event.outcome === 'skipped-native') appendProgressLog(`${prefix}Skipped (native Google Doc): ${event.name}`, 'skipped');
    else if (event.outcome === 'failed') appendProgressLog(`${prefix}Failed: ${event.name} — ${event.message}`, 'failed');
  } else if (event.phase === 'save-start') {
    setProgressPhase(`${prefix}Saving ${event.total} file record(s)…`);
    setProgressIndeterminate();
  } else if (event.phase === 'save') {
    setProgressPhase(`${prefix}Saving file records — ${event.done}/${event.total}`);
    setProgressBar((event.done / event.total) * 100);
  }
}

// ---------------- Sync ----------------

el('btn-sync').addEventListener('click', async () => {
  const project = state.projects.find((p) => p.id === state.activeProjectId);
  if (!project) return;

  if (!project.drive_folder_id || !project.gcs_bucket_name) {
    showSyncStatus('Set a Drive folder ID and GCS bucket name for this project first (Edit).', true);
    return;
  }

  const token = getCachedGoogleToken();
  if (!token) {
    showSyncStatusWithAction(
      'Your Google session for Drive/Cloud Storage has expired. ',
      'Reconnect Google',
      () => signInWithGoogle()
    );
    return;
  }

  const btn = el('btn-sync');
  btn.disabled = true;
  btn.textContent = 'Syncing…';
  showSyncStatus('Syncing… see progress window.', false);
  openProgressDialog(`Syncing ${project.display_name}`);

  try {
    const result = await syncProject(project, token, (event) => handleSyncProgressEvent(event));
    if (result.syncedAt) project.last_synced_at = result.syncedAt;
    await loadAndRenderProjectFiles(project.id);

    const copyParts = [];
    if (result.copied) copyParts.push(`${result.copied} copied to GCS`);
    if (result.skippedExists) copyParts.push(`${result.skippedExists} already existed`);
    if (result.skippedNative) copyParts.push(`${result.skippedNative} skipped (native Google Docs)`);
    if (result.failed && result.failed.length) copyParts.push(`${result.failed.length} failed`);
    const copySummary = copyParts.length ? ` — ${copyParts.join(', ')}.` : '';

    setProgressPhase('Done.');
    setProgressBar(100);
    appendProgressLog(`Finished — ${result.driveCount} in Drive, ${result.gcsCount} in GCS.${copySummary}`, 'copied');

    showSyncStatus(
      `Synced — ${result.driveCount} file(s) in Drive, ${result.gcsCount} object(s) in GCS.${copySummary}`,
      result.failed && result.failed.length > 0,
      !(result.failed && result.failed.length > 0)
    );
  } catch (err) {
    if (err.isGoogleAuthError) {
      clearGoogleToken();
      showSyncStatusWithAction(err.message + ' ', 'Reconnect Google', () => signInWithGoogle());
      setProgressPhase('Stopped — Google session expired.');
      appendProgressLog(err.message || 'Google session expired.', 'failed');
    } else {
      showSyncStatus(err.message || 'Sync failed.', true);
      setProgressPhase('Failed.');
      appendProgressLog(err.message || 'Sync failed.', 'failed');
    }
  } finally {
    btn.disabled = false;
    btn.textContent = 'Sync now';
  }
});

el('btn-verify').addEventListener('click', async () => {
  const project = state.projects.find((p) => p.id === state.activeProjectId);
  if (!project) return;

  if (!project.verify_supabase_url) {
    showSyncStatus('No verification database configured for this project yet.', true);
    return;
  }

  const btn = el('btn-verify');
  btn.disabled = true;
  btn.textContent = 'Verifying…';
  showSyncStatus('Checking against the case database…', false);

  try {
    const result = await verifyIngestion(project, (count) => {
      showSyncStatus(`Checking against the case database — ${count} record(s) read so far…`, false);
    });
    await loadAndRenderProjectFiles(project.id);
    const statusSummary = Object.entries(result.statusCounts)
      .map(([status, count]) => `${status}: ${count}`)
      .join(', ');
    showSyncStatus(
      `Verified against ${result.externalRecords} case-database record(s) (${statusSummary}) — ${result.newlyVerified} newly confirmed here.`,
      false,
      true
    );
  } catch (err) {
    showSyncStatus(err.message || 'Verification failed.', true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Verify ingestion';
  }
});

function renderConfigTable() {
  const tbody = el('config-table-body');
  if (!tbody) return;
  tbody.innerHTML = '';
  for (const p of state.projects) {
    const hasVerify = !!p.verify_supabase_url;
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="file-name">${escapeHtml(p.display_name)}</td>
      <td class="mono">${escapeHtml(p.gcs_bucket_name || '—')}</td>
      <td class="mono">${escapeHtml(p.drive_folder_id || 'not set')}</td>
      <td>${pillHtml(hasVerify, hasVerify ? escapeHtml(p.verify_table || 'configured') : 'not configured')}</td>
      <td class="mono">${hasVerify ? escapeHtml(p.verify_match_mode || 'path') : '—'}</td>
      <td></td>
      <td></td>
    `;
    const editCell = tr.children[5];
    const editBtn = document.createElement('button');
    editBtn.className = 'btn btn-ghost btn-sm';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', () => openProjectDialog(p));
    editCell.appendChild(editBtn);

    const deleteCell = tr.children[6];
    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'btn btn-ghost btn-sm btn-delete';
    deleteBtn.textContent = 'Delete';
    deleteBtn.addEventListener('click', () => handleDeleteProject(p));
    deleteCell.appendChild(deleteBtn);

    tbody.appendChild(tr);
  }
}

async function handleDeleteProject(project) {
  let fileCountNote = '';
  try {
    const stats = await loadSingleProjectStats(project.id);
    if (stats && Number(stats.total_files) > 0) {
      fileCountNote = ` and all ${Number(stats.total_files).toLocaleString()} of its tracked file records`;
    }
  } catch {
    // if the count check fails, still allow deleting — just without the specific number
  }

  const ok = window.confirm(
    `Permanently delete "${project.display_name}"${fileCountNote}?\n\nThis only removes this app's tracking data — it does NOT delete anything from Google Drive or Cloud Storage. This cannot be undone.`
  );
  if (!ok) return;

  try {
    await deleteProject(project.id);
    if (state.activeProjectId === project.id) {
      state.activeProjectId = null;
      state.files = [];
    }
    state.projectProgress.delete(project.id);
    await refreshProjects();
    showSyncStatus(`Deleted "${project.display_name}".`, false, true);
  } catch (err) {
    showSyncStatus(err.message || 'Could not delete project.', true);
  }
}

el('btn-add-project-config').addEventListener('click', () => openProjectDialog(null));

function renderMarkCompleteButton(projectId) {
  const progress = state.projectProgress.get(projectId);
  const btn = el('btn-mark-complete');
  if (progress?.manually_completed_at) {
    btn.textContent = 'Remove manual completion';
    btn.classList.add('is-marked-complete');
  } else {
    btn.textContent = 'Mark project complete';
    btn.classList.remove('is-marked-complete');
  }
}

el('btn-mark-complete').addEventListener('click', async () => {
  const project = state.projects.find((p) => p.id === state.activeProjectId);
  if (!project) return;
  const progress = state.projectProgress.get(project.id);
  const currentlyMarked = !!progress?.manually_completed_at;

  if (!currentlyMarked) {
    const ok = window.confirm(
      `Mark "${project.display_name}" as fully ingested and tested?\n\nThis overrides the automatic per-file check — use it when you've confirmed the work offline (e.g. outside this app, or for a project too large to browse file-by-file here).`
    );
    if (!ok) return;
  }

  const btn = el('btn-mark-complete');
  btn.disabled = true;
  try {
    await setManualCompletion(project.id, !currentlyMarked, state.session?.user?.email || null);
    await refreshSingleProjectProgress(project.id);
    renderMarkCompleteButton(project.id);
    showSyncStatus(
      currentlyMarked ? 'Manual completion removed.' : 'Marked as fully ingested and tested.',
      false,
      true
    );
  } catch (err) {
    showSyncStatus(err.message || 'Could not update completion status.', true);
  } finally {
    btn.disabled = false;
  }
});

el('btn-download-all').addEventListener('click', async () => {
  const project = state.projects.find((p) => p.id === state.activeProjectId);
  if (!project) return;

  let stats;
  try {
    stats = await loadSingleProjectStats(project.id);
  } catch (err) {
    showSyncStatus(err.message || 'Could not check project size.', true);
    return;
  }

  if (!stats || Number(stats.total_bytes) === 0) {
    showSyncStatus('Nothing to download yet — sync this project first.', true);
    return;
  }

  if (Number(stats.total_bytes) > DOWNLOAD_ZIP_MAX_BYTES) {
    showSyncStatus(
      `This project is ${formatBytes(stats.total_bytes)} — too large to zip in the browser (limit ~2GB). Use the gcloud/gsutil command-line method for this one instead.`,
      true
    );
    return;
  }

  const token = getCachedGoogleToken();
  if (!token) {
    showSyncStatusWithAction(
      'Your Google session for Drive/Cloud Storage has expired. ',
      'Reconnect Google',
      () => signInWithGoogle()
    );
    return;
  }

  // Files with actual GCS objects — use the already-loaded list if this
  // project is small enough to have one; otherwise (shouldn't normally
  // happen given the size check above, but just in case) load it fresh.
  const files = state.files.length > 0 && state.activeProjectId === project.id ? state.files : await loadFiles(project.id);

  const btn = el('btn-download-all');
  btn.disabled = true;
  btn.textContent = 'Preparing…';
  openProgressDialog(`Downloading ${project.display_name}`);

  try {
    const result = await downloadProjectAsZip(project, files, token, (event) => {
      if (event.phase === 'download') {
        setProgressPhase(`Downloading files — ${event.index}/${event.total}`);
        setProgressBar((event.index / event.total) * 50); // downloads are the first half of the bar
        appendProgressLog(event.name);
      } else if (event.phase === 'compress') {
        setProgressPhase(event.percent != null ? `Compressing — ${Math.round(event.percent)}%` : 'Compressing…');
        if (event.percent != null) setProgressBar(50 + event.percent / 2); // second half of the bar
      }
    });

    const url = URL.createObjectURL(result.blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${project.slug || project.display_name}.zip`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    setProgressPhase('Done — download started.');
    setProgressBar(100);
    const failNote = result.failed.length ? ` (${result.failed.length} file(s) failed and were skipped)` : '';
    appendProgressLog(`Zipped ${result.fileCount} file(s)${failNote}.`, result.failed.length ? 'failed' : 'copied');
    showSyncStatus(`Downloaded ${result.fileCount} file(s) as a ZIP.${failNote}`, result.failed.length > 0, result.failed.length === 0);
  } catch (err) {
    if (err.isGoogleAuthError) {
      showSyncStatusWithAction(err.message + ' ', 'Reconnect Google', () => signInWithGoogle());
    } else {
      showSyncStatus(err.message || 'Download failed.', true);
    }
    appendProgressLog(err.message || 'Download failed.', 'failed');
    setProgressPhase('Failed.');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Download all (ZIP)';
  }
});

function showSyncStatus(message, isError, isSuccess) {
  const box = el('sync-status');
  box.innerHTML = '';
  box.textContent = message;
  box.hidden = false;
  box.classList.toggle('is-error', !!isError);
  box.classList.toggle('is-success', !!isSuccess);
}

function showSyncStatusWithAction(message, actionLabel, onAction) {
  const box = el('sync-status');
  box.innerHTML = '';
  box.hidden = false;
  box.classList.add('is-error');
  box.classList.remove('is-success');

  const span = document.createElement('span');
  span.textContent = message;
  const btn = document.createElement('button');
  btn.className = 'btn btn-secondary btn-sm';
  btn.textContent = actionLabel;
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = 'Reconnecting…';
    try {
      await onAction();
    } catch (err) {
      showSyncStatus(err.message || 'Reconnect failed.', true);
    }
  });
  box.appendChild(span);
  box.appendChild(btn);
}

// ---------------- File Types ----------------

let filetypesState = { activeProjectId: null, files: [], activeType: null };

function getFileExtension(fileName) {
  const base = fileName.split('/').pop() || fileName;
  const idx = base.lastIndexOf('.');
  if (idx <= 0) return 'no extension';
  return base.slice(idx + 1).toLowerCase();
}

async function initFiletypesView() {
  renderFiletypesProjectBar();
  el('filetypes-empty').hidden = true;
  el('filetypes-panel').hidden = true;

  if (state.projects.length === 0) {
    el('filetypes-empty').hidden = false;
    el('filetypes-empty').innerHTML = '<p>No projects yet.</p><p class="empty-state-sub">Add a project in Ingestion Tracker first.</p>';
    return;
  }

  try {
    if (filetypesState.activeProjectId) {
      await selectFiletypesProject(filetypesState.activeProjectId);
    } else {
      await selectFiletypesProject(state.projects[0].id);
    }
  } catch (err) {
    console.error('initFiletypesView failed:', err);
    el('filetypes-empty').hidden = false;
    el('filetypes-panel').hidden = true;
    el('filetypes-empty').innerHTML = `<p style="color:var(--danger)">Failed to load: ${escapeHtml(err.message || String(err))}</p><p class="empty-state-sub">Check the browser console for details.</p>`;
  }
}

function renderFiletypesProjectBar() {
  const bar = el('filetypes-project-bar');
  bar.innerHTML = '';
  for (const p of state.projects) {
    const chip = document.createElement('button');
    chip.className = 'project-chip' + (p.id === filetypesState.activeProjectId ? ' is-active' : '');
    chip.textContent = p.display_name;
    chip.addEventListener('click', () => selectFiletypesProject(p.id));
    bar.appendChild(chip);
  }
}

async function selectFiletypesProject(projectId) {
  filetypesState.activeProjectId = projectId;
  filetypesState.activeType = null;
  renderFiletypesProjectBar();
  el('filetypes-empty').hidden = true;
  el('filetypes-panel').hidden = false;

  let stats = null;
  try {
    stats = await loadSingleProjectStats(projectId);
  } catch {
    // stats failed — size is probed below before any full load
  }
  let tooLarge = stats && Number(stats.total_files) > LARGE_PROJECT_THRESHOLD;
  if (!stats) {
    try { tooLarge = await projectExceeds(projectId, LARGE_PROJECT_THRESHOLD); } catch { tooLarge = true; }
  }
  if (tooLarge) {
    filetypesState.files = [];
    el('filetypes-panel').hidden = true;
    el('filetypes-empty').hidden = false;
    el('filetypes-empty').innerHTML = `<p>${stats ? Number(stats.total_files).toLocaleString() : 'More than ' + LARGE_PROJECT_THRESHOLD.toLocaleString()} files tracked — too many to break down by type here.</p><p class="empty-state-sub">Loading this many rows would crash the browser tab. Use the Ingestion Tracker's stats for this project instead.</p>`;
    return;
  }

  try {
    filetypesState.files = await loadFiles(projectId);
  } catch (err) {
    console.error('selectFiletypesProject failed:', err);
    el('filetypes-panel').hidden = true;
    el('filetypes-empty').hidden = false;
    el('filetypes-empty').innerHTML = `<p style="color:var(--danger)">Failed to load files: ${escapeHtml(err.message || String(err))}</p>`;
    return;
  }
  renderFiletypesTypeChips();
  renderFiletypesTable();
}

function renderFiletypesTypeChips() {
  const counts = new Map();
  for (const f of filetypesState.files) {
    const ext = getFileExtension(f.file_name);
    counts.set(ext, (counts.get(ext) || 0) + 1);
  }
  const sorted = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);

  const row = el('type-chip-row');
  row.innerHTML = '';
  const allChip = document.createElement('button');
  allChip.className = 'project-chip' + (filetypesState.activeType === null ? ' is-active' : '');
  allChip.textContent = `All (${filetypesState.files.length})`;
  allChip.addEventListener('click', () => {
    filetypesState.activeType = null;
    renderFiletypesTypeChips();
    renderFiletypesTable();
  });
  row.appendChild(allChip);

  for (const [ext, count] of sorted) {
    const chip = document.createElement('button');
    chip.className = 'project-chip' + (filetypesState.activeType === ext ? ' is-active' : '');
    chip.textContent = `.${ext} (${count})`;
    chip.addEventListener('click', () => {
      filetypesState.activeType = filetypesState.activeType === ext ? null : ext;
      renderFiletypesTypeChips();
      renderFiletypesTable();
    });
    row.appendChild(chip);
  }
}

function renderFiletypesTable() {
  const tbody = el('filetypes-table-body');
  tbody.innerHTML = '';
  const visible =
    filetypesState.activeType === null
      ? filetypesState.files
      : filetypesState.files.filter((f) => getFileExtension(f.file_name) === filetypesState.activeType);

  for (const file of visible) {
    const { inDrive, inGcs, ingested, tested } = fileStage(file);
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="file-name">${escapeHtml(file.file_name)}</td>
      <td class="mono">${escapeHtml(getFileExtension(file.file_name))}</td>
      <td class="mono">${formatBytes(file.gcs_size_bytes)}</td>
      <td>${pillHtml(inDrive, inDrive ? 'seen' : 'missing', inDrive ? formatDate(file.drive_created_time) : '', inDrive && file.drive_modified_time ? `Modified ${formatDate(file.drive_modified_time)}` : '')}</td>
      <td>${pillHtml(inGcs, inGcs ? 'seen' : 'missing', inGcs ? formatDate(file.gcs_last_seen_at) : '')}</td>
      <td>${pillHtml(ingested, ingested ? 'yes' : 'no', ingested ? formatDate(file.ingested_at) : '')}</td>
      <td>${pillHtml(tested, tested ? 'yes' : 'no', tested ? formatDate(file.tested_at || file.verified_ingested_at) : '')}</td>
    `;
    tbody.appendChild(tr);
  }
}

function renderFileTable() {
  const tbody = el('file-table-body');
  tbody.innerHTML = '';
  renderSortHeaders();

  const visible = getVisibleFiles();
  el('empty-state').hidden = visible.length > 0;
  el('file-table').hidden = visible.length === 0;

  let missingFromGcs = 0;
  let notIngested = 0;
  let notTested = 0;
  let totalBytes = 0;
  let newSinceSync = 0;

  // Stats always reflect the whole project, regardless of the active filter.
  for (const file of state.files) {
    const { inDrive, inGcs, ingested, tested } = fileStage(file);
    if (inDrive && !inGcs) missingFromGcs++;
    if (inGcs && !ingested) notIngested++;
    if (ingested && !tested) notTested++;
    if (isNewSinceSync(file)) newSinceSync++;
    totalBytes += Number(file.gcs_size_bytes) || 0;
  }

  for (const file of visible) {
    const { inDrive, inGcs, ingested, tested } = fileStage(file);

    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td></td>
      <td class="file-name">${escapeHtml(file.file_name)}</td>
      <td>${pipelineHtml(inDrive, inGcs, ingested, tested)}</td>
      <td>${pillHtml(inDrive, inDrive ? 'seen' : 'missing', inDrive ? formatDate(file.drive_created_time) : '', inDrive && file.drive_modified_time ? `Modified ${formatDate(file.drive_modified_time)}` : '')}</td>
      <td>${pillHtml(inGcs, inGcs ? 'seen' : 'missing', inGcs ? formatDate(file.gcs_last_seen_at) : '')}</td>
      <td></td>
      <td></td>
    `;
    const checkCell = tr.children[0];
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'row-check';
    checkbox.checked = state.selectedFileIds.has(file.id);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) state.selectedFileIds.add(file.id);
      else state.selectedFileIds.delete(file.id);
      renderBulkBar();
      syncCheckAllState();
    });
    checkCell.appendChild(checkbox);

    const ingestedCell = tr.children[5];
    const testedCell = tr.children[6];
    ingestedCell.appendChild(toggleButton(ingested, 'Ingested', () => toggleStatus(file, 'ingested', !ingested)));
    if (ingested && file.ingested_at) {
      const dateSpan = document.createElement('div');
      dateSpan.className = 'cell-date mono';
      dateSpan.textContent = formatDate(file.ingested_at);
      ingestedCell.appendChild(dateSpan);
    }
    if (file.verified_ingested_at) {
      const badge = document.createElement('span');
      badge.className = 'verified-badge';
      badge.title = `Confirmed in the case database as of ${new Date(file.verified_ingested_at).toLocaleString()}`;
      badge.textContent = '✓ verified';
      ingestedCell.appendChild(badge);
    }
    testedCell.appendChild(toggleButton(tested, 'Tested', () => toggleStatus(file, 'tested', !tested), !ingested));
    if (tested && file.tested_at) {
      const dateSpan = document.createElement('div');
      dateSpan.className = 'cell-date mono';
      dateSpan.textContent = formatDate(file.tested_at);
      testedCell.appendChild(dateSpan);
    }
    tbody.appendChild(tr);
  }

  renderStats(state.files.length, missingFromGcs, notIngested, notTested, totalBytes, newSinceSync);
  renderFilterBar();
  renderBulkBar();
  syncCheckAllState();
}

function renderFilterBar() {
  const bar = el('filter-bar');
  if (!state.activeFilter) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const count = getVisibleFiles().length;
  el('filter-label').textContent = `${count} file(s) — ${FILTER_LABELS[state.activeFilter]}`;
}

el('btn-clear-filter').addEventListener('click', () => {
  state.activeFilter = null;
  state.selectedFileIds = new Set();
  renderFileTable();
});

el('btn-copy-filtered').addEventListener('click', async () => {
  const names = getVisibleFiles().map((f) => f.file_name);
  const text = names.join('\n');
  try {
    await navigator.clipboard.writeText(text);
    showSyncStatus(`Copied ${names.length} file name(s) to clipboard.`, false, true);
  } catch {
    showSyncStatus('Could not copy automatically — select and copy the list below.', true);
    // Fallback: show it in a prompt so it can still be copied manually.
    window.prompt('Copy this list:', text);
  }
});

function syncCheckAllState() {
  const checkAll = el('check-all');
  const visible = getVisibleFiles();
  const total = visible.length;
  const selected = visible.filter((f) => state.selectedFileIds.has(f.id)).length;
  checkAll.checked = total > 0 && selected === total;
  checkAll.indeterminate = selected > 0 && selected < total;
}

function renderBulkBar() {
  const count = state.selectedFileIds.size;
  el('bulk-bar').hidden = count === 0;
  el('bulk-count').textContent = `${count} selected`;
}

el('check-all').addEventListener('change', (e) => {
  const visibleIds = getVisibleFiles().map((f) => f.id);
  if (e.target.checked) {
    visibleIds.forEach((id) => state.selectedFileIds.add(id));
  } else {
    visibleIds.forEach((id) => state.selectedFileIds.delete(id));
  }
  renderFileTable();
});

el('btn-bulk-clear').addEventListener('click', () => {
  state.selectedFileIds = new Set();
  renderFileTable();
});

el('btn-bulk-ingested').addEventListener('click', () => bulkApply('ingested'));
el('btn-bulk-tested').addEventListener('click', () => bulkApply('tested'));

const BULK_PROGRESS_THRESHOLD = 40;

async function bulkApply(stage) {
  const ids = Array.from(state.selectedFileIds);
  if (ids.length === 0) return;
  const email = state.session?.user?.email || null;
  const btn = stage === 'ingested' ? el('btn-bulk-ingested') : el('btn-bulk-tested');
  const originalText = btn.textContent;
  btn.disabled = true;
  const onProgress = (done, total) => {
    btn.textContent = total > BULK_PROGRESS_THRESHOLD ? `Applying ${done}/${total}…` : 'Applying…';
  };
  onProgress(0, ids.length);
  try {
    let updated;
    if (stage === 'tested') {
      // Tested implies ingested — stamp both so the pipeline stays consistent,
      // same rule the individual per-row toggle enforces.
      await bulkSetFileStatus(ids, 'ingested', true, email, onProgress);
      updated = await bulkSetFileStatus(ids, 'tested', true, email, onProgress);
    } else {
      updated = await bulkSetFileStatus(ids, 'ingested', true, email, onProgress);
    }
    const byId = new Map(updated.map((f) => [f.id, f]));
    state.files = state.files.map((f) => byId.get(f.id) || f);
    state.selectedFileIds = new Set();
    renderFileTable();
    refreshSingleProjectProgress(state.activeProjectId);
    showSyncStatus(`Marked ${ids.length} file(s) as ${stage}.`, false, true);
  } catch (err) {
    showSyncStatus(err.message || `Could not mark files as ${stage}.`, true);
  } finally {
    btn.disabled = false;
    btn.textContent = originalText;
  }
}

function pipelineHtml(inDrive, inGcs, ingested, tested) {
  const seg = (on, isGapCandidate) => {
    const cls = on ? 'is-on' : isGapCandidate ? 'is-gap' : '';
    return `<span class="pipe-seg ${cls}"></span>`;
  };
  return `<span class="pipeline">
    ${seg(inDrive, false)}
    ${seg(inGcs, inDrive && !inGcs)}
    ${seg(ingested, inGcs && !ingested)}
    ${seg(tested, ingested && !tested)}
  </span>`;
}

function pillHtml(on, label, dateStr, titleStr) {
  const dateHtml = dateStr ? `<div class="cell-date mono">${escapeHtml(dateStr)}</div>` : '';
  const titleAttr = titleStr ? ` title="${escapeHtml(titleStr)}"` : '';
  return `<div${titleAttr}><span class="status-pill ${on ? 'is-on' : ''}"><span class="status-dot"></span>${label}</span>${dateHtml}</div>`;
}

function toggleButton(on, label, onClick, disabled) {
  const btn = document.createElement('button');
  btn.className = 'status-toggle' + (on ? ' is-on' : '');
  btn.innerHTML = `<span class="status-toggle-check"></span>${label}`;
  btn.disabled = !!disabled;
  btn.title = disabled ? 'Mark ingested first' : '';
  btn.addEventListener('click', onClick);
  return btn;
}

async function toggleStatus(file, stage, on) {
  const email = state.session?.user?.email || null;
  try {
    const updated = await setFileStatus(file.id, stage, on, email);
    const idx = state.files.findIndex((f) => f.id === file.id);
    if (idx !== -1) state.files[idx] = updated;
    renderFileTable();
    refreshSingleProjectProgress(state.activeProjectId);
  } catch (err) {
    showSyncStatus(err.message || 'Could not update status.', true);
  }
}

function renderStats(total, missingFromGcs, notIngested, notTested, totalBytes, newSinceSync) {
  const row = el('stat-row');
  row.innerHTML = '';

  const makeStat = (num, label, flagged, filterKey, displayValue) => {
    const btn = document.createElement('button');
    btn.className = 'stat' + (flagged && num > 0 ? ' is-flagged' : '') + (state.activeFilter === filterKey ? ' is-selected' : '');
    btn.innerHTML = `<div class="stat-num mono">${displayValue ?? num}</div><div class="stat-label">${label}</div>`;
    btn.addEventListener('click', () => {
      if (!filterKey || num === 0) return;
      state.activeFilter = state.activeFilter === filterKey ? null : filterKey;
      state.selectedFileIds = new Set();
      renderFileTable();
    });
    if (!filterKey || num === 0) btn.style.cursor = 'default';
    return btn;
  };

  row.appendChild(makeStat(total, 'files tracked', false, null));
  row.appendChild(makeStat(0, 'total size', false, null, formatBytes(totalBytes)));
  row.appendChild(makeStat(missingFromGcs, 'in Drive, missing from GCS', true, 'missingFromGcs'));
  row.appendChild(makeStat(notIngested, 'in GCS, not ingested', true, 'notIngested'));
  row.appendChild(makeStat(notTested, 'ingested, not tested', true, 'notTested'));
  if (state.priorSyncAt && newSinceSync !== undefined) {
    row.appendChild(makeStat(newSinceSync, `new in Drive since ${formatDate(state.priorSyncAt)}`, true, 'newSinceSync'));
  }
}

// ---------------- Add / edit project dialog ----------------

// ---------------- Sync report ----------------
// After Sync all, shows exactly what was copied from Drive into each
// project's GCS bucket — the list to work from when re-running ingestion.

const REPORT_STORAGE_KEY = 'ai-ops:lastSyncReport';
const REPORT_FILE_DISPLAY_CAP = 500; // the CSV always has everything

function saveSyncReport(report) {
  state.lastSyncReport = report;
  try {
    localStorage.setItem(REPORT_STORAGE_KEY, JSON.stringify(report));
  } catch {
    // Too large or storage unavailable. Remove any older saved report so a
    // reload doesn't resurface a stale one; the in-memory copy still works.
    try { localStorage.removeItem(REPORT_STORAGE_KEY); } catch { /* ignore */ }
  }
  el('btn-sync-report').hidden = false;
}

function loadSavedSyncReport() {
  try {
    const raw = localStorage.getItem(REPORT_STORAGE_KEY);
    if (!raw) return;
    state.lastSyncReport = JSON.parse(raw);
    el('btn-sync-report').hidden = false;
  } catch {
    // corrupt or unavailable — just start without one
  }
}

// Builds a per-project collector fed by syncProject's progress events. Using
// the events (rather than the function's return value) means files copied
// before a mid-sync failure still make it into the report.
function makeReportCollector(project) {
  return {
    name: project.display_name,
    bucket: project.gcs_bucket_name,
    status: 'ok',
    error: null,
    copiedFiles: [],
    failedFiles: [],
    nativeSkipped: [],
    alreadyThereCount: 0,
    record(event) {
      if (event.phase !== 'copy') return;
      if (event.outcome === 'copied') this.copiedFiles.push({ name: event.name, bytes: event.bytes ?? null });
      else if (event.outcome === 'failed') this.failedFiles.push({ name: event.name, message: event.message || '' });
      else if (event.outcome === 'skipped-native') this.nativeSkipped.push({ name: event.name, mimeType: event.mimeType || '' });
      else if (event.outcome === 'skipped-exists') this.alreadyThereCount++;
    },
  };
}

function reportCopiedBytes(entry) {
  return entry.copiedFiles.reduce((sum, f) => sum + (Number(f.bytes) || 0), 0);
}

function reportEntryHasProblems(entry) {
  return entry.status === 'error' || entry.failedFiles.length > 0;
}

function renderSyncReport(report) {
  const when = new Date(report.generatedAt).toLocaleString();
  el('report-meta').textContent = report.stoppedAt
    ? `${when} — stopped early at ${report.stoppedAt} (Google session expired). Projects after it were not synced.`
    : `${when} — ${report.entries.length} project(s) synced.`;

  const needsReingest = report.entries.filter((e) => e.copiedFiles.length > 0);
  const problems = report.entries.filter(reportEntryHasProblems);
  const unchanged = report.entries.filter((e) => e.copiedFiles.length === 0 && e.nativeSkipped.length === 0 && !reportEntryHasProblems(e));

  const summary = el('report-summary');
  summary.innerHTML = '';
  const addLine = (text, cls) => {
    const div = document.createElement('div');
    if (cls) div.className = cls;
    div.textContent = text;
    summary.appendChild(div);
  };
  if (needsReingest.length > 0) {
    const total = needsReingest.reduce((n, e) => n + e.copiedFiles.length, 0);
    addLine(`Re-ingest needed for ${needsReingest.length} project(s) — ${total.toLocaleString()} new file(s) copied to GCS:`, 'is-reingest');
    for (const e of needsReingest) {
      addLine(`• ${e.name} — ${e.copiedFiles.length.toLocaleString()} file(s), ${formatBytes(reportCopiedBytes(e))} → gs://${e.bucket}`);
    }
  } else {
    addLine('Nothing new was copied — no re-ingest needed from this sync.', 'is-reingest');
  }
  for (const e of problems) {
    const bits = [];
    if (e.status === 'error') bits.push(`sync failed: ${e.error}`);
    if (e.failedFiles.length) bits.push(`${e.failedFiles.length} file(s) failed to copy`);
    addLine(`⚠ ${e.name} — ${bits.join('; ')}`, 'is-problem');
  }
  const nativeTotal = report.entries.reduce((n, e) => n + e.nativeSkipped.length, 0);
  if (nativeTotal > 0) {
    addLine(`${nativeTotal} native Google Doc/Sheet/Slide file(s) can't be copied directly and are NOT in GCS — export them to a normal file type if they belong in the case.`);
  }
  if (unchanged.length > 0) addLine(`No changes: ${unchanged.map((e) => e.name).join(', ')}`);
  if (report.skippedProjects.length > 0) addLine(`Not synced (no Drive folder or bucket set): ${report.skippedProjects.join(', ')}`);
  if ((report.excludedProjects || []).length > 0) addLine(`Excluded from Sync all (monitor only): ${report.excludedProjects.join(', ')}`);

  const list = el('report-projects');
  list.innerHTML = '';
  for (const e of report.entries) {
    if (e.copiedFiles.length === 0 && !reportEntryHasProblems(e) && e.nativeSkipped.length === 0) continue;
    const details = document.createElement('details');
    details.className = 'report-project' + (e.copiedFiles.length ? ' has-copies' : '') + (reportEntryHasProblems(e) ? ' has-problems' : '');
    const sum = document.createElement('summary');
    sum.innerHTML = `<span class="rp-name"></span><span class="rp-bucket mono"></span><span class="rp-counts"></span>`;
    sum.querySelector('.rp-name').textContent = e.name;
    sum.querySelector('.rp-bucket').textContent = `gs://${e.bucket}`;
    const counts = [];
    if (e.copiedFiles.length) counts.push(`${e.copiedFiles.length.toLocaleString()} copied`);
    if (e.failedFiles.length) counts.push(`${e.failedFiles.length} failed`);
    if (e.nativeSkipped.length) counts.push(`${e.nativeSkipped.length} not copyable`);
    if (e.status === 'error') counts.push('sync error');
    sum.querySelector('.rp-counts').textContent = counts.join(' · ');
    details.appendChild(sum);

    // File lists can be thousands long — only build them when opened.
    let built = false;
    details.addEventListener('toggle', () => {
      if (!details.open || built) return;
      built = true;
      const box = document.createElement('div');
      box.className = 'report-files mono';
      const rows = [
        ...e.copiedFiles.map((f) => ({ cls: '', text: f.name, extra: f.bytes != null ? formatBytes(f.bytes) : '' })),
        ...e.failedFiles.map((f) => ({ cls: 'is-failed', text: `FAILED: ${f.name}`, extra: f.message })),
        ...e.nativeSkipped.map((f) => ({ cls: 'is-skipped', text: `NOT COPIED (native Google file): ${f.name}`, extra: '' })),
      ];
      for (const r of rows.slice(0, REPORT_FILE_DISPLAY_CAP)) {
        const row = document.createElement('div');
        row.className = `report-file ${r.cls}`;
        row.textContent = r.text;
        if (r.extra) {
          const sz = document.createElement('span');
          sz.className = 'rf-size';
          sz.textContent = r.extra;
          row.appendChild(sz);
        }
        box.appendChild(row);
      }
      if (rows.length > REPORT_FILE_DISPLAY_CAP) {
        const more = document.createElement('div');
        more.className = 'report-more';
        more.textContent = `…and ${(rows.length - REPORT_FILE_DISPLAY_CAP).toLocaleString()} more — download the CSV for the full list.`;
        box.appendChild(more);
      }
      details.appendChild(box);
    });
    list.appendChild(details);
  }
}

function syncReportToText(report) {
  const lines = [`Sync report — ${new Date(report.generatedAt).toLocaleString()}`];
  if (report.stoppedAt) lines.push(`(Stopped early at ${report.stoppedAt} — Google session expired.)`);
  const needs = report.entries.filter((e) => e.copiedFiles.length > 0);
  lines.push('');
  if (needs.length) {
    lines.push('RE-INGEST NEEDED:');
    for (const e of needs) lines.push(`  ${e.name} — ${e.copiedFiles.length} file(s), ${formatBytes(reportCopiedBytes(e))} → gs://${e.bucket}`);
  } else {
    lines.push('Nothing new copied — no re-ingest needed.');
  }
  const problems = report.entries.filter(reportEntryHasProblems);
  if (problems.length) {
    lines.push('', 'PROBLEMS:');
    for (const e of problems) {
      const bits = [];
      if (e.status === 'error') bits.push(`sync failed: ${e.error}`);
      if (e.failedFiles.length) bits.push(`${e.failedFiles.length} file(s) failed to copy`);
      lines.push(`  ${e.name} — ${bits.join('; ')}`);
    }
  }
  const unchanged = report.entries.filter((e) => e.copiedFiles.length === 0 && e.nativeSkipped.length === 0 && !reportEntryHasProblems(e));
  if (unchanged.length) lines.push('', `No changes: ${unchanged.map((e) => e.name).join(', ')}`);
  if (report.skippedProjects.length) lines.push(`Not synced (no Drive folder/bucket): ${report.skippedProjects.join(', ')}`);
  if ((report.excludedProjects || []).length) lines.push(`Excluded from Sync all (monitor only): ${report.excludedProjects.join(', ')}`);
  return lines.join('\n');
}

function syncReportToCsv(report) {
  const esc = (v) => {
    const str = v == null ? '' : String(v);
    return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
  };
  const rows = [['synced_at', 'project', 'bucket', 'outcome', 'file', 'gcs_path', 'size_bytes', 'message']];
  for (const e of report.entries) {
    const base = [report.generatedAt, e.name, e.bucket];
    const path = (name) => `gs://${e.bucket}/${name}`;
    for (const f of e.copiedFiles) rows.push([...base, 'copied', f.name, path(f.name), f.bytes ?? '', '']);
    for (const f of e.failedFiles) rows.push([...base, 'failed', f.name, '', '', f.message]);
    for (const f of e.nativeSkipped) rows.push([...base, 'not-copied-native-google-file', f.name, '', '', f.mimeType]);
    if (e.status === 'error') rows.push([...base, 'sync-error', '', '', '', e.error]);
    if (e.copiedFiles.length === 0 && e.failedFiles.length === 0 && e.nativeSkipped.length === 0 && e.status === 'ok') {
      rows.push([...base, 'no-changes', '', '', '', '']);
    }
  }
  return '\uFEFF' + rows.map((r) => r.map(esc).join(',')).join('\r\n');
}

function openSyncReport(report) {
  if (!report) return;
  renderSyncReport(report);
  el('btn-report-copy').textContent = 'Copy summary';
  el('sync-report-dialog').showModal();
}

el('btn-sync-report').addEventListener('click', () => openSyncReport(state.lastSyncReport));
el('btn-report-close').addEventListener('click', () => el('sync-report-dialog').close());
el('btn-report-copy').addEventListener('click', async () => {
  if (!state.lastSyncReport) return;
  try {
    await navigator.clipboard.writeText(syncReportToText(state.lastSyncReport));
    el('btn-report-copy').textContent = 'Copied ✓';
  } catch {
    el('btn-report-copy').textContent = 'Copy failed';
  }
});
el('btn-report-csv').addEventListener('click', () => {
  if (!state.lastSyncReport) return;
  const blob = new Blob([syncReportToCsv(state.lastSyncReport)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `sync-report-${state.lastSyncReport.generatedAt.slice(0, 16).replace(/[:T]/g, '-')}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
});
loadSavedSyncReport();

el('btn-sync-all').addEventListener('click', syncAllProjects);

async function syncAllProjects() {
  const syncable = state.projects.filter((p) => p.drive_folder_id && p.gcs_bucket_name);
  const excluded = syncable.filter((p) => p.exclude_from_sync_all); // monitor-only
  const eligible = syncable.filter((p) => !p.exclude_from_sync_all);
  const skipped = state.projects.filter((p) => !p.drive_folder_id || !p.gcs_bucket_name);
  const statusBox = el('sync-all-status');
  const btn = el('btn-sync-all');

  if (eligible.length === 0) {
    statusBox.hidden = false;
    statusBox.classList.add('is-error');
    statusBox.textContent = 'No projects are set up for Sync all (each needs a Drive folder and GCS bucket, and not be excluded) — nothing to sync.';
    return;
  }

  let token = getCachedGoogleToken();
  if (!token) {
    statusBox.hidden = false;
    statusBox.innerHTML = '';
    statusBox.classList.add('is-error');
    const span = document.createElement('span');
    span.textContent = 'Your Google session for Drive/Cloud Storage has expired. ';
    const reconnectBtn = document.createElement('button');
    reconnectBtn.className = 'btn btn-secondary btn-sm';
    reconnectBtn.textContent = 'Reconnect Google';
    reconnectBtn.addEventListener('click', () => signInWithGoogle());
    statusBox.appendChild(span);
    statusBox.appendChild(reconnectBtn);
    return;
  }

  btn.disabled = true;
  statusBox.hidden = false;
  statusBox.classList.remove('is-error', 'is-success');
  openProgressDialog(`Syncing ${eligible.length} project(s)`);

  const failures = [];
  const copyNotes = [];
  const reportEntries = [];
  const skippedNames = skipped.map((p) => p.display_name);
  const excludedNames = excluded.map((p) => p.display_name);
  for (let i = 0; i < eligible.length; i++) {
    const project = eligible[i];
    statusBox.textContent = `Syncing ${i + 1}/${eligible.length}: ${project.display_name}…`;
    const prefix = `[${i + 1}/${eligible.length}] ${project.display_name}: `;
    const collector = makeReportCollector(project);
    reportEntries.push(collector);
    try {
      const result = await syncProject(project, token, (event) => {
        collector.record(event);
        handleSyncProgressEvent(event, prefix);
      });
      if (result.syncedAt) project.last_synced_at = result.syncedAt;
      if (result.copied) copyNotes.push(`${project.display_name}: ${result.copied} copied to GCS`);
      if (result.failed && result.failed.length) {
        failures.push({ name: project.display_name, message: `${result.failed.length} file copy failure(s)` });
      }
      // Keep the on-screen table current if this project happens to be the
      // one currently selected.
      if (project.id === state.activeProjectId) {
        await loadAndRenderProjectFiles(project.id);
      }
    } catch (err) {
      if (err.isGoogleAuthError) {
        clearGoogleToken();
        statusBox.innerHTML = '';
        const span = document.createElement('span');
        span.textContent = `Google session expired partway through (stopped at ${project.display_name}). `;
        const reconnectBtn = document.createElement('button');
        reconnectBtn.className = 'btn btn-secondary btn-sm';
        reconnectBtn.textContent = 'Reconnect Google';
        reconnectBtn.addEventListener('click', () => signInWithGoogle());
        statusBox.appendChild(span);
        statusBox.appendChild(reconnectBtn);
        statusBox.classList.add('is-error');
        btn.disabled = false;
        setProgressPhase(`Stopped — Google session expired at ${project.display_name}.`);
        appendProgressLog(err.message || 'Google session expired.', 'failed');
        collector.status = 'error';
        collector.error = 'Google session expired partway through';
        finishSyncReport(reportEntries, skippedNames, project.display_name, excludedNames);
        return;
      }
      appendProgressLog(`${prefix}${err.message || String(err)}`, 'failed');
      collector.status = 'error';
      collector.error = err.message || String(err);
      failures.push({ name: project.display_name, message: err.message || String(err) });
    }
  }

  btn.disabled = false;
  const skippedNote = (skipped.length ? ` (${skipped.length} skipped — no Drive folder/bucket set: ${skipped.map((p) => p.display_name).join(', ')})` : '')
    + (excluded.length ? ` Excluded from Sync all: ${excluded.map((p) => p.display_name).join(', ')}.` : '');
  const copyNote = copyNotes.length ? ` ${copyNotes.join('; ')}.` : '';
  setProgressPhase('Done.');
  setProgressBar(100);
  if (failures.length === 0) {
    statusBox.classList.remove('is-error');
    statusBox.classList.add('is-success');
    statusBox.textContent = `Synced ${eligible.length} project(s).${copyNote}${skippedNote}`;
    appendProgressLog(`All done — ${eligible.length} project(s) synced.${copyNote}`, 'copied');
  } else {
    statusBox.classList.add('is-error');
    statusBox.classList.remove('is-success');
    statusBox.textContent = `Synced ${eligible.length - failures.length}/${eligible.length} project(s). Failed: ${failures.map((f) => `${f.name} (${f.message})`).join('; ')}${copyNote}${skippedNote}`;
    appendProgressLog(`Finished with ${failures.length} failure(s).`, 'failed');
  }
  finishSyncReport(reportEntries, skippedNames, null, excludedNames);
}

// Saves the report and opens it in place of the progress window.
function finishSyncReport(entries, skippedProjects, stoppedAt, excludedProjects = []) {
  const report = {
    generatedAt: new Date().toISOString(),
    stoppedAt,
    skippedProjects,
    excludedProjects,
    entries: entries.map(({ record, ...data }) => data), // drop the collector's method before saving
  };
  saveSyncReport(report);
  el('sync-progress-dialog').close();
  openSyncReport(report);
}

el('btn-add-project').addEventListener('click', () => openProjectDialog(null));
el('btn-edit-project').addEventListener('click', () => {
  const project = state.projects.find((p) => p.id === state.activeProjectId);
  if (project) openProjectDialog(project);
});
el('btn-cancel-dialog').addEventListener('click', () => el('project-dialog').close());

function openProjectDialog(project) {
  state.editingProjectId = project?.id || null;
  el('dialog-title').textContent = project ? 'Edit project' : 'Add project';
  el('f-display-name').value = project?.display_name || '';
  el('f-slug').value = project?.slug || '';
  el('f-drive-folder').value = project?.drive_folder_id || '';
  el('f-gcs-bucket').value = project?.gcs_bucket_name || '';
  el('f-gcp-project').value = project?.gcp_project_id || '';
  el('f-notes').value = project?.notes || '';
  el('f-exclude-sync-all').checked = !!project?.exclude_from_sync_all;
  el('f-verify-url').value = project?.verify_supabase_url || '';
  el('f-verify-key').value = project?.verify_supabase_anon_key || '';
  el('f-verify-table').value = project?.verify_table || '';
  el('f-verify-path-col').value = project?.verify_path_column || '';
  el('f-verify-status-col').value = project?.verify_status_column || '';
  el('f-verify-success').value = project?.verify_success_value || '';
  el('f-verify-prefix').value = project?.verify_path_prefix || '';
  el('f-verify-match-mode').value = project?.verify_match_mode || 'path';
  el('f-verify-filter-col').value = project?.verify_filter_column || '';
  el('f-verify-filter-val').value = project?.verify_filter_value || '';
  el('project-dialog').showModal();
}

// Accepts a bare Drive folder ID or a pasted Drive URL and returns just the ID.
// Handles .../folders/<id>?usp=..., ...open?id=<id>, and stray "?lfhs=2"-style suffixes.
function normalizeDriveFolderId(raw) {
  const s = (raw || '').trim();
  if (!s) return null;
  const fromPath = s.match(/\/folders\/([A-Za-z0-9_-]+)/);
  if (fromPath) return fromPath[1];
  const fromQuery = s.match(/[?&]id=([A-Za-z0-9_-]+)/);
  if (fromQuery) return fromQuery[1];
  const bare = s.split(/[?#&\s/]/)[0];
  return bare || null;
}

// Accepts "bucket", "gs://bucket", "gs://bucket/" or a console URL and returns just the bucket name.
function normalizeBucketName(raw) {
  let s = (raw || '').trim();
  const fromConsole = s.match(/storage\/browser\/([^/?#]+)/);
  if (fromConsole) return fromConsole[1];
  s = s.replace(/^gs:\/\//i, '');
  return s.split(/[/?#\s]/)[0];
}

el('project-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const driveRaw = el('f-drive-folder').value;
  const driveId = normalizeDriveFolderId(driveRaw);
  if (driveId && !/^[A-Za-z0-9_-]{10,}$/.test(driveId)) {
    alert(`"${driveRaw.trim()}" doesn't look like a Drive folder ID or link. Paste the folder's link from Drive.`);
    return;
  }
  el('f-drive-folder').value = driveId || '';
  const bucket = normalizeBucketName(el('f-gcs-bucket').value);
  el('f-gcs-bucket').value = bucket;
  const fields = {
    slug: el('f-slug').value.trim(),
    display_name: el('f-display-name').value.trim(),
    drive_folder_id: driveId,
    gcs_bucket_name: bucket,
    gcp_project_id: el('f-gcp-project').value.trim() || null,
    notes: el('f-notes').value.trim() || null,
    exclude_from_sync_all: el('f-exclude-sync-all').checked,
    verify_supabase_url: el('f-verify-url').value.trim() || null,
    verify_supabase_anon_key: el('f-verify-key').value.trim() || null,
    verify_table: el('f-verify-table').value.trim() || null,
    verify_path_column: el('f-verify-path-col').value.trim() || null,
    verify_status_column: el('f-verify-status-col').value.trim() || null,
    verify_success_value: el('f-verify-success').value.trim() || null,
    verify_path_prefix: el('f-verify-prefix').value.trim() || null,
    verify_match_mode: el('f-verify-match-mode').value || 'path',
    verify_filter_column: el('f-verify-filter-col').value.trim() || null,
    verify_filter_value: el('f-verify-filter-val').value.trim() || null,
  };

  try {
    if (state.editingProjectId) {
      await updateProject(state.editingProjectId, fields);
    } else {
      await addProject(fields);
    }
    el('project-dialog').close();
    const keepId = state.editingProjectId || null;
    await refreshProjects();
    if (keepId) selectProject(keepId);
  } catch (err) {
    alert(err.message || 'Could not save project.');
  }
});

// ---------------- Utils ----------------

function formatDate(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString('en-US', { year: '2-digit', month: 'numeric', day: 'numeric' });
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str ?? '';
  return div.innerHTML;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
  const value = n / Math.pow(1024, i);
  return `${i === 0 ? value : value.toFixed(1)} ${units[i]}`;
}

init();

// ---------------- Approvals ----------------
el('btn-refresh-approvals')?.addEventListener('click', () => {
  initApprovalsView(state.projects, state.session?.user?.email);
});

function showMatterRoute(id) {
  document.querySelectorAll('.view').forEach((v) => (v.hidden = true));
  el('view-matter').hidden = false;
  document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('is-active'));
  document.querySelectorAll('#tabbar .tab').forEach((b) => b.classList.remove('is-active'));
  stopTodayView();
  stopHealthView();
  document.body.classList.remove('nav-open');
  window.scrollTo(0, 0);
  initMatterView(id);
}

function handleRoute() {
  const hash = window.location.hash;
  if (hash.startsWith('#/matter/')) {
    showMatterRoute(hash.slice('#/matter/'.length).split('?')[0]);
    return;
  }
  stopMatterView();
  if (hash === '#/today') {
    document.querySelector('.nav-item[data-view="today"]')?.click();
    return;
  }
  if (hash.startsWith('#/health')) {
    const hb = document.querySelector('.nav-item[data-view="health"]');
    if (hb && !hb.classList.contains('is-active')) hb.click();
    return;
  }
  if (hash.startsWith('#/approvals') || hash === '#approvals') {
    const btn = document.querySelector('.nav-item[data-view="approvals"]');
    if (btn && !btn.classList.contains('is-active')) {
      btn.click();
    } else if (btn) {
      initApprovalsView(state.projects, state.session?.user?.email);
    }
  }
}
window.addEventListener('hashchange', handleRoute);

// ---------------- Phone tab bar ----------------
function syncTabbar(view) {
  document.querySelectorAll('#tabbar .tab').forEach((tb) => tb.classList.toggle('is-active', tb.dataset.go === view));
}
document.querySelectorAll('#tabbar .tab').forEach((tb) => {
  tb.addEventListener('click', () => {
    const go = tb.dataset.go;
    if (go === 'more') {
      document.body.classList.toggle('nav-open');
      return;
    }
    document.querySelector(`.nav-item[data-view="${go}"]`)?.click();
  });
});
el('btn-refresh-today')?.addEventListener('click', () => initTodayView(state.session?.user?.email));
async function updateApproveBadge() {
  try {
    const { count } = await supabase.from('ingest_batches').select('id', { count: 'exact', head: true }).eq('status', 'pending_approval');
    const b = el('tab-badge-approve');
    if (b) {
      b.textContent = count || '';
      b.classList.toggle('is-on', !!count);
    }
  } catch (_) {}
}
setInterval(() => state.session && updateApproveBadge(), 60000);
setTimeout(() => state.session && updateApproveBadge(), 3000);
el('btn-refresh-health')?.addEventListener('click', () => initHealthView());


// ---------------- Boot overlay ----------------
(function boot() {
  const b = document.getElementById('boot');
  if (!b) return;
  let seen = false;
  try { seen = sessionStorage.getItem('aiops-booted') === '1'; sessionStorage.setItem('aiops-booted', '1'); } catch { /* ignore */ }
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (seen || reduce) { b.remove(); return; }
  setTimeout(() => b.classList.add('is-done'), 1700);
  setTimeout(() => b.remove(), 2400);
})();
