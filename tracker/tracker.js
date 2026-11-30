(() => {
  'use strict';
  const script = document.currentScript;
  const websiteId = script?.dataset.websiteId;
  if (!websiteId || window.VisitorTracker) return;
  const endpoint = new URL('/api/track', script.src).href;
  const key = 'observatory:' + websiteId;
  const timeout = 30 * 60 * 1000;
  let allowed = false;
  let visitor;
  let session;
  let view;
  let current;
  let last = 0;
  let timer;
  let generation = 0;
  let queue = Promise.resolve();

  const optedOut = () => navigator.globalPrivacyControl === true || navigator.doNotTrack === '1';
  const uuid = () => crypto.randomUUID();
  function getVisitor() {
    if (visitor) return visitor;
    try {
      const saved = localStorage.getItem(key);
      if (saved && /^[0-9a-f-]{36}$/i.test(saved)) return saved;
      visitor = uuid();
      localStorage.setItem(key, visitor);
    } catch { visitor ||= uuid(); }
    return visitor;
  }
  function send(type, details = {}) {
    const consentVersion = generation;
    const payload = JSON.stringify({ type, websiteId, visitorId: getVisitor(), sessionId: session, viewId: view, ...details });
    queue = queue.then(() => {
      if (!allowed || optedOut() || consentVersion !== generation) return;
      return fetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        credentials: 'omit', keepalive: true, body: payload,
      });
    }).catch(() => {});
  }
  function saveSession() {
    try { sessionStorage.setItem(key, JSON.stringify({ session, last })); } catch {}
  }
  function restoreSession() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(key));
      if (saved && /^[0-9a-f-]{36}$/i.test(saved.session) && Number.isFinite(saved.last) &&
          saved.last <= Date.now() && Date.now() - saved.last < timeout) {
        session = saved.session;
        last = saved.last;
      }
    } catch {}
  }
  function readUtm() {
    try {
      const params = new URLSearchParams(location.search);
      const clean = name => (params.get(name) || '').trim().slice(0, 64);
      const utmSource = clean('utm_source') || clean('ref');
      const utmMedium = clean('utm_medium');
      const utmCampaign = clean('utm_campaign');
      if (!utmSource && !utmMedium && !utmCampaign) return undefined;
      return {
        ...(utmSource ? { source: utmSource } : {}),
        ...(utmMedium ? { medium: utmMedium } : {}),
        ...(utmCampaign ? { campaign: utmCampaign } : {}),
      };
    } catch {
      return undefined;
    }
  }
  function trackPage() {
    if (!allowed || optedOut() || document.visibilityState === 'hidden') return;
    const now = Date.now();
    const url = location.origin + (script.dataset.trackPath === 'false' ? '/' : location.pathname);
    if (location.pathname === current && now - last < timeout) return;
    if (!session || now - last >= timeout) session = uuid();
    view = uuid();
    current = location.pathname;
    last = now;
    saveSession();
    let referrer = '';
    try { referrer = new URL(document.referrer).origin; } catch {}
    const utm = readUtm();
    send('page', {
      url,
      title: script.dataset.trackTitle === 'false' ? '' : document.title.slice(0, 250),
      referrer,
      ...(utm ? { utm } : {}),
    });
  }
  function tick() {
    if (!allowed || optedOut() || document.visibilityState === 'hidden') return;
    trackPage();
    if (view) {
      send('heartbeat');
      last = Date.now();
      saveSession();
    }
  }
  window.VisitorTracker = {
    trackPage,
    setConsent(consent) {
      const next = consent === true && !optedOut();
      if (next !== allowed) generation++;
      if (next && !allowed) restoreSession();
      allowed = next;
      clearInterval(timer);
      if (allowed) {
        trackPage();
        timer = setInterval(tick, 15_000);
      } else {
        visitor = session = view = current = undefined;
        last = 0;
        try { localStorage.removeItem(key); sessionStorage.removeItem(key); } catch {}
      }
    },
  };
  for (const method of ['pushState', 'replaceState']) {
    const original = history[method];
    history[method] = function (...args) {
      const result = original.apply(this, args);
      setTimeout(trackPage, 0);
      return result;
    };
  }
  addEventListener('popstate', trackPage);
  document.addEventListener('visibilitychange', tick);
  if (script.dataset.consent !== 'required' && !optedOut()) window.VisitorTracker.setConsent(true);
})();
