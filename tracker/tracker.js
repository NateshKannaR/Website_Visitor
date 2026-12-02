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
  let clientHints;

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
  function readClientHints() {
    const data = navigator.userAgentData;
    if (!data) return {};
    const { mobile, platform, brands } = data;
    const low = { mobile, platform, brands };
    if (typeof data.getHighEntropyValues !== 'function') return low;
    // Bound the wait for analytics. Rendering and navigation never wait for hints.
    return new Promise(resolve => {
      const deadline = setTimeout(() => resolve(low), 120);
      Promise.resolve().then(() => data.getHighEntropyValues(['model', 'platformVersion', 'fullVersionList']))
        .then(values => resolve({ ...low, model: values.model, platformVersion: values.platformVersion,
          brands: values.fullVersionList?.length ? values.fullVersionList : brands }))
        .catch(() => resolve(low)).finally(() => clearTimeout(deadline));
    });
  }

  function dimensions(width, height) {
    if ([width, height].every(value => Number.isInteger(value) && value > 0 && value <= 32768)) return { width, height };
  }

  function send(type, details = {}) {
    const consentVersion = generation;
    const payload = { type, websiteId, visitorId: getVisitor(), sessionId: session, viewId: view, ...details };
    const enrich = type === 'page' && script.dataset.deviceIntelligence !== 'false';
    const screen = enrich ? dimensions(window.screen?.width, window.screen?.height) : undefined;
    const viewport = enrich ? dimensions(window.innerWidth, window.innerHeight) : undefined;
    queue = queue.then(async () => {
      if (!allowed || optedOut() || consentVersion !== generation) return;
      if (enrich) {
        const hints = await (clientHints ||= Promise.resolve().then(readClientHints).catch(() => ({})));
        const { mobile, platform, model, platformVersion, brands } = hints;
        const validVersion = value => typeof value === 'string' && /^\d{1,6}(?:\.\d{1,6}){0,4}$/.test(value);
        payload.deviceInfo = {
          mobile: typeof mobile === 'boolean' ? mobile : undefined,
          platform: ['Android', 'iOS', 'Windows', 'Linux', 'macOS', 'Chrome OS'].includes(platform) ? platform : undefined,
          model: typeof model === 'string' ? model.slice(0, 80) : undefined,
          platformVersion: validVersion(platformVersion) ? platformVersion : undefined,
          brands: Array.isArray(brands) ? brands.filter(item => typeof item?.brand === 'string' &&
            item.brand.length <= 40 && validVersion(item.version)).slice(0, 12).map(({ brand, version }) => ({ brand, version })) : undefined,
          screen, viewport,
        };
      }
      if (!allowed || optedOut() || consentVersion !== generation) return;
      return fetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        credentials: 'omit', keepalive: true, body: JSON.stringify(payload),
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
        clientHints = undefined;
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
