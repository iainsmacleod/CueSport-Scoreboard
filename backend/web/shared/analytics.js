/**
 * GA4 for hosted pages. Loads only when /api/config/public returns a measurement ID.
 * Events stay non-identifying: no email, account id, names, URLs, tokens, or keys.
 */

const MEASUREMENT_ID_RE = /^G-[A-Z0-9]+$/;
const EVENT_NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;
const PARAM_KEYS = new Set([
  'game_type',
  'ball_type',
  'feature',
  'enabled',
  'race',
  'method',
  'tier',
]);

let surface = 'web';
let ready = null;
let measurementId = '';

function cleanParams(params) {
  const clean = {};
  if (!params || typeof params !== 'object') return clean;
  for (const key of PARAM_KEYS) {
    if (params[key] == null || params[key] === '') continue;
    const value = String(params[key]).replace(/[\r\n]/g, ' ').trim().slice(0, 80);
    if (value) clean[key] = value;
  }
  return clean;
}

function installGtag(id) {
  window.dataLayer = window.dataLayer || [];
  window.gtag = window.gtag || function gtag() { window.dataLayer.push(arguments); };
  const script = document.createElement('script');
  script.async = true;
  script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(id)}`;
  document.head.appendChild(script);
  window.gtag('js', new Date());
  window.gtag('config', id, { send_page_view: false });
}

async function loadAnalytics() {
  try {
    const res = await fetch('/api/config/public');
    if (!res.ok) return;
    const data = await res.json().catch(() => ({}));
    const id = String(data?.gaMeasurementId || '').trim();
    if (!MEASUREMENT_ID_RE.test(id)) return;
    measurementId = id;
    installGtag(id);
    window.gtag('event', 'page_view', {
      surface,
      page_location: window.location.href,
      page_title: document.title,
    });
  } catch {
    measurementId = '';
  }
}

export function initAnalytics(nextSurface) {
  if (nextSurface) surface = String(nextSurface);
  if (!ready) ready = loadAnalytics();
  return ready;
}

export function track(name, params) {
  const eventName = String(name || '').trim();
  if (!EVENT_NAME_RE.test(eventName)) return;
  const payload = cleanParams(params);
  const send = () => {
    if (!measurementId || typeof window.gtag !== 'function') return;
    window.gtag('event', eventName, { surface, ...payload });
  };
  if (ready) ready.then(send, () => {});
}
