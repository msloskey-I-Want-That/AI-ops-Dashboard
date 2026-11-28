// Phone push alerts: registers the service worker, subscribes this device, and stores the
// subscription in Supabase (push_subscriptions). The server side sends when a batch needs
// approval, fails, stalls or finishes.
import { supabase } from './supabase-client.js';

const VAPID_PUBLIC = 'BAo8ynKIKpE_wHbhnGBTyDRl0O105IPedPKpPOnozL0-oKXu8LFpXMluF7P-hsuxXIGut5yqdc6I8cc1P8V6XGk';

const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;

function b64ToU8(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

async function getRegistration() {
  await navigator.serviceWorker.register('sw.js', { scope: './' });
  return navigator.serviceWorker.ready;
}

async function saveSubscription(sub, email) {
  const j = sub.toJSON();
  const { error } = await supabase.from('push_subscriptions').upsert(
    { user_email: email, endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, user_agent: navigator.userAgent.slice(0, 200) },
    { onConflict: 'endpoint' }
  );
  if (error) throw error;
}

async function enable(email) {
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('Notifications were not allowed.');
  const reg = await getRegistration();
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8(VAPID_PUBLIC) });
  await saveSubscription(sub, email);
}

async function disable() {
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = reg && (await reg.pushManager.getSubscription());
  if (sub) {
    await supabase.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
    await sub.unsubscribe();
  }
}

async function isOn() {
  if (!supported || Notification.permission !== 'granted') return false;
  const reg = await navigator.serviceWorker.getRegistration();
  return !!(reg && (await reg.pushManager.getSubscription()));
}

function mountUI(email) {
  const bottom = document.querySelector('.sidebar-bottom');
  if (!bottom || document.getElementById('push-box')) return;
  const box = document.createElement('div');
  box.id = 'push-box';
  box.className = 'push-box';
  const btn = document.createElement('button');
  btn.className = 'btn btn-ghost btn-sm';
  const note = document.createElement('div');
  note.className = 'push-note';
  box.append(btn, note);
  bottom.insertBefore(box, document.getElementById('btn-sign-out'));

  async function render() {
    btn.disabled = false;
    note.textContent = '';
    if (!supported) {
      btn.textContent = '🔔 Alerts unavailable';
      btn.disabled = true;
      note.textContent = isIOS && !standalone ? 'On iPhone: Share > Add to Home Screen, then open the app from there.' : 'This browser does not support push.';
      return;
    }
    if (Notification.permission === 'denied') {
      btn.textContent = '🔕 Alerts blocked';
      btn.disabled = true;
      note.textContent = 'Allow notifications for this site in your browser or phone settings.';
      return;
    }
    btn.textContent = (await isOn()) ? '🔔 Alerts on (tap to turn off)' : '🔔 Enable phone alerts';
  }

  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      if (await isOn()) await disable();
      else await enable(email);
    } catch (err) {
      note.textContent = err.message || String(err);
    }
    await render();
  });

  render();
  // Keep this device's row fresh if it is already subscribed.
  isOn().then(async (on) => {
    if (!on) return;
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = await reg.pushManager.getSubscription();
      if (sub) await saveSubscription(sub, email);
    } catch { /* non-fatal */ }
  });
}

if (supported) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'open-url') {
      try { window.location.hash = new URL(e.data.url).hash || '#/approvals'; } catch { /* ignore */ }
    }
  });
}

async function start() {
  const { data } = await supabase.auth.getSession();
  if (data.session) mountUI(data.session.user.email);
  supabase.auth.onAuthStateChange((_evt, session) => {
    if (session) mountUI(session.user.email);
  });
}
start();
