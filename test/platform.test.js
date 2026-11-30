import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { io as connect } from 'socket.io-client';
import WebSocket from 'ws';
import { createPlatform } from '../backend/server.js';
import { Page, VisitorAddress } from '../database/models.js';
import { reportCsv } from '../frontend/src/report.js';

const publicUrl = 'http://localhost:3000';
const publisher = 'https://publisher.example';
const userAgent = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

test('cross-origin tracker feeds scoped realtime and dashboard analytics', { timeout: 180_000 }, async t => {
  const mongo = process.env.TEST_MONGODB_URI ? null : await MongoMemoryServer.create();
  t.after(async () => { await mongoose.disconnect(); await mongo?.stop(); });
  const { server, io } = await createPlatform({
    mongoUri: mongo?.getUri() || process.env.TEST_MONGODB_URI,
    secret: 'integration-secret-only-for-this-ephemeral-test',
    publicUrl, registrationKey: 'integration-invite',
    geoLookup: () => ({ country: 'Canada', region: 'Ontario', city: 'Toronto' }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => io.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  async function request(path, { body, cookie, origin = publicUrl, headers, method = body ? 'POST' : 'GET' } = {}) {
    const response = await fetch(base + path, {
      method, headers: { Origin: origin, ...(cookie && { Cookie: cookie }), ...(body && { 'Content-Type': 'application/json' }), ...headers },
      body: body && JSON.stringify(body),
    });
    return { response, json: response.headers.get('content-type')?.includes('application/json') ? await response.json() : null };
  }
  const register = email => request('/api/auth/register', { body: { email, password: 'lengthy-test-password', invite: 'integration-invite' } });
  const first = await register('owner@example.com');
  assert.equal(first.response.status, 200);
  assert.match(first.response.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/i);
  const cookie = first.response.headers.get('set-cookie').split(';')[0];
  const second = await register('other@example.com');
  const otherCookie = second.response.headers.get('set-cookie').split(';')[0];
  const login = await request('/api/auth/login', { body: { email: 'owner@example.com', password: 'lengthy-test-password' } });
  assert.equal(login.response.status, 200);
  assert.equal((await request('/api/websites')).response.status, 401);
  const created = await request('/api/websites', { cookie, body: { name: 'Publisher', domain: publisher } });
  assert.equal(created.response.status, 201);
  const id = created.json.trackingId;
  const site = '/api/websites/' + id;
  assert.equal((await request(site + '/live', { cookie: otherCookie })).response.status, 404);

  async function openSocket(session) {
    const socket = connect(base, { transports: ['websocket'], extraHeaders: { Cookie: session, Origin: publicUrl }, reconnection: false });
    t.after(() => socket.disconnect());
    await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); });
    return socket;
  }
  const [ownerSocket, otherSocket] = await Promise.all([openSocket(cookie), openSocket(otherCookie)]);
  assert.deepEqual(await ownerSocket.timeout(2000).emitWithAck('website:subscribe', id), { ok: true });
  assert.deepEqual(await otherSocket.timeout(2000).emitWithAck('website:subscribe', id), { ok: false });
  let leaked = false;
  otherSocket.on('activity', () => { leaked = true; });

  const served = await fetch(base + '/tracker.js');
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('cross-origin-resource-policy'), 'cross-origin');
  const scriptCode = await served.text();
  const preflight = await request('/api/track', { method: 'OPTIONS', origin: publisher });
  assert.equal(preflight.response.headers.get('access-control-allow-origin'), publisher);

  const dom = new JSDOM('<!doctype html><title>Documentation</title>', {
    url: publisher + '/docs?private=value#hidden', referrer: 'https://search.example/query?q=private',
    runScripts: 'outside-only', pretendToBeVisual: true,
  });
  t.after(() => dom.window.close());
  const { window } = dom;
  const script = window.document.createElement('script');
  script.src = base + '/tracker.js';
  script.dataset.websiteId = id;
  script.dataset.consent = 'required';
  Object.defineProperty(window.document, 'currentScript', { value: script });
  const payloads = [];
  const statuses = [];
  window.fetch = async (url, options) => {
    assert.equal(url, base + '/api/track');
    assert.equal(options.credentials, 'omit');
    payloads.push(JSON.parse(options.body));
    const response = await fetch(url, { ...options, headers: { ...options.headers, Origin: publisher, 'User-Agent': userAgent } });
    statuses.push(response.status);
    return response;
  };
  window.eval(scriptCode);
  assert.equal(payloads.length, 0);
  const html = await (await fetch(base)).text();
  const bundlePath = html.match(/<script type="module"[^>]+src="([^"]+)"/)[1];
  const dashboard = new JSDOM(html, { url: base, pretendToBeVisual: true });
  const realFetch = globalThis.fetch;
  const { window: dashboardWindow } = dashboard;
  if (!dashboardWindow.HTMLDialogElement.prototype.showModal) {
    dashboardWindow.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    dashboardWindow.HTMLDialogElement.prototype.close = function () {
      this.open = false;
      this.dispatchEvent(new dashboardWindow.Event('close'));
    };
  }
  class AuthenticatedSocket extends WebSocket {
    constructor(url, protocols) {
      super(url, protocols, { headers: { Cookie: cookie, Origin: publicUrl } });
    }
  }
  dashboardWindow.WebSocket = AuthenticatedSocket;
  const globals = {
    window: dashboardWindow, document: dashboardWindow.document,
    location: dashboardWindow.location, MutationObserver: dashboardWindow.MutationObserver,
    fetch: (url, options = {}) => typeof url === 'string' && url.startsWith('/')
      ? realFetch(new URL(url, base), { ...options, headers: { ...options.headers, Cookie: cookie, Origin: publicUrl } })
      : realFetch(url, options),
  };
  const originals = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  t.after(() => {
    dashboardWindow.close();
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    }
  });
  async function waitFor(predicate, description) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = predicate();
      if (result) return result;
      await delay(50);
    }
    assert.fail(description);
  }
  const dashboardText = () => dashboardWindow.document.body.textContent;
  await import(new URL('../frontend/dist' + bundlePath, import.meta.url));
  try {
    const liveTab = await waitFor(() => [...dashboardWindow.document.querySelectorAll('nav button')]
      .find(button => button.textContent === 'Live visitors'), 'Dashboard did not render its navigation');
    liveTab.click();
    await waitFor(() => dashboardText().includes('Live connection'), 'Dashboard did not join the website room');

    const activity = once(ownerSocket, 'activity', { signal: AbortSignal.timeout(3000) });
    window.VisitorTracker.setConsent(true);
    assert.deepEqual((await activity)[0], { type: 'page', trackingId: id });
    const firstPage = payloads[0];
    assert.equal(firstPage.url, publisher + '/docs');
    assert.equal(firstPage.referrer, 'https://search.example');
    assert.equal((await request(site + '/live', { cookie })).json.rows[0].ipAddress, undefined);
    assert.equal((await request('/api/track', { body: firstPage, origin: 'https://wrong.example' })).response.status, 403);
    assert.equal((await request('/api/track', { body: firstPage, origin: publisher })).response.status, 204);
    await Page.updateOne({ viewId: firstPage.viewId }, { lastActivity: new Date(Date.now() - 10_000) });
    const heartbeat = once(ownerSocket, 'activity', { signal: AbortSignal.timeout(3000) });
    window.document.dispatchEvent(new window.Event('visibilitychange'));
    assert.deepEqual((await heartbeat)[0], { type: 'heartbeat', trackingId: id });
    assert.equal((await request(site, { cookie: otherCookie, method: 'PATCH', body: { collectIp: true } })).response.status, 404);
    assert.equal((await request(site, { cookie, method: 'PATCH', body: { collectIp: true } })).response.status, 200);
    const editedWebsite = (await request('/api/websites', { cookie })).json[0];
    assert.equal(editedWebsite.collectIp, true);
    assert.equal(editedWebsite.ipCollectionKey, undefined);
    assert.equal((await request('/api/track', { body: firstPage, origin: publisher })).response.status, 204);
    assert.equal((await request(site + '/live', { cookie })).json.rows[0].ipAddress, undefined);
    const nextPage = once(ownerSocket, 'activity', { signal: AbortSignal.timeout(3000) });
    window.history.pushState({}, '', '/pricing');
    assert.deepEqual((await nextPage)[0], { type: 'page', trackingId: id });
    assert.equal(payloads.at(-1).sessionId, firstPage.sessionId);

    await waitFor(() => dashboardWindow.document.querySelector('td .page-cell')?.textContent === '/pricing',
      'Live visitor table did not update from the tracker without a reload');
    assert.match(dashboardText(), /1Active in the last minute/);
    assert.equal(dashboardWindow.document.querySelector('.ip-cell')?.textContent, '127.0.0.1');
    const status = dashboardWindow.document.querySelector('[aria-label="Visitor status"]');
    status.value = 'inactive';
    status.dispatchEvent(new dashboardWindow.Event('change', { bubbles: true }));
    await waitFor(() => dashboardText().includes('No visitors match these filters.'), 'Status filter did not hide active visitors');
    [...dashboardWindow.document.querySelectorAll('button')].find(button => button.textContent === 'Clear filters').click();

    const search = dashboardWindow.document.querySelector('[aria-label="Search visitors"]');
    const setValue = Object.getOwnPropertyDescriptor(dashboardWindow.HTMLInputElement.prototype, 'value').set;
    setValue.call(search, 'different-page');
    search.dispatchEvent(new dashboardWindow.Event('input', { bubbles: true }));
    await waitFor(() => dashboardText().includes('No visitors match these filters.'), 'Search did not filter visitors');
    setValue.call(search, '127.0.0.1');
    search.dispatchEvent(new dashboardWindow.Event('input', { bubbles: true }));
    const visitor = await waitFor(() => dashboardWindow.document.querySelector('.visitor-id'), 'Search did not match the visitor IP');
    visitor.click();
    const dialog = await waitFor(() => dashboardWindow.document.querySelector('dialog[open]'), 'Visitor details did not open');
    assert.ok(dialog.textContent.includes(publisher + '/pricing'));
    assert.ok(dialog.textContent.includes('Entry time'));
    assert.ok(dialog.textContent.includes('127.0.0.1'));
    assert.ok(dialog.textContent.includes('Session page views2'));
    dialog.querySelector('[aria-label="Close visitor details"]').click();
    [...dashboardWindow.document.querySelectorAll('nav button')]
      .find(button => button.textContent === 'Overview').click();
    await waitFor(() => [...dashboardWindow.document.querySelectorAll('.metric')]
      .some(card => card.textContent === 'Page views2'), 'Overview did not display the collected page-view total');

    dashboardWindow.history.replaceState(null, '', `/?tab=live&website=${id}&visitor=${firstPage.visitorId.slice(0, 8)}`);
    liveTab.click();
    const linked = await waitFor(() => dashboardWindow.document.querySelector('dialog[open]'), 'Telegram link did not open the matching visitor');
    assert.ok(linked.textContent.includes('127.0.0.1'));
    linked.querySelector('[aria-label="Close visitor details"]').click();
    dashboardWindow.history.replaceState(null, '', '/');
    [...dashboardWindow.document.querySelectorAll('nav button')].find(button => button.textContent === 'Overview').click();

    const live = (await request(site + '/live', { cookie })).json;
    assert.equal(live.active, 1);
    assert.equal(live.rows[0].url, publisher + '/pricing');
    assert.equal(live.rows[0].city, 'Toronto');
    assert.equal(live.rows[0].browser, 'Chrome');
    assert.equal(live.rows[0].ipAddress, '127.0.0.1');
    assert.equal((await request(site + '/live', { cookie: otherCookie })).response.status, 404);
    assert.deepEqual((await request(site + '/live?summary=true', { cookie })).json, { active: 1, rows: [] });
    assert.doesNotMatch(JSON.stringify((await request(site + '/pageviews', { cookie })).json), /127\.0\.0\.1/);
    const pricing = await Page.findOne({ viewId: payloads.at(-1).viewId }).lean();
    const savedAddress = await VisitorAddress.findById(pricing._id).select('+address').lean();
    assert.equal(savedAddress.address, '127.0.0.1');
    assert.equal(+savedAddress.expiresAt - +pricing.enteredAt, 86_400_000);
    // A previous capture generation never reappears after collection is turned back on.
    assert.equal((await request(site, { cookie, method: 'PATCH', body: { collectIp: false } })).response.status, 200);
    assert.equal((await request(site + '/live', { cookie })).json.rows[0].ipAddress, undefined);
    assert.equal((await request(site, { cookie, method: 'PATCH', body: { collectIp: true } })).response.status, 200);
    assert.equal((await request(site + '/live', { cookie })).json.rows[0].ipAddress, undefined);
    const stats = (await request(site + '/analytics?unit=hour', { cookie })).json;
    assert.equal(stats.visits, 1);
    assert.equal(stats.pageViews, 2);
    assert.equal(stats.newVisitors, 1);
    assert.equal(stats.unique, 1);
    assert.equal(stats.breakdowns.sources[0].name, 'search.example');
    assert.equal(stats.breakdowns.pages.length, 2);
    assert.equal(stats.trend[0].count, 1);
    assert.equal(stats.trend.reduce((sum, point) => sum + point.pageViews, 0), 2);
    assert.equal((await request('/api/websites', { cookie })).json[0].lastSeen, live.rows[0].lastActivity);
    assert.equal(leaked, false);
    assert.ok(statuses.every(status => status === 204));

    const to = new Date();
    const from = new Date(+to - 7 * 86_400_000);
    const past = new Date(+from - 86_400_000);
    const { _id, ...priorPage } = await Page.findOne({ viewId: firstPage.viewId }).lean();
    await Page.create({
      ...priorPage, viewId: randomUUID(), visitorId: randomUUID(), sessionId: randomUUID(),
      enteredAt: past, lastActivity: new Date(+past + 15_000),
    });
    const params = new URLSearchParams({ compare: 'true', from: from.toISOString(), to: to.toISOString() });
    const compared = await request(site + '/analytics?' + params, { cookie });
    assert.equal(compared.response.status, 200);
    assert.equal(compared.json.pageViews, 2);
    assert.deepEqual(compared.json.comparison, {
      unique: 1, visits: 1, pageViews: 1, duration: 15,
      from: new Date(+from - 7 * 86_400_000).toISOString(), to: from.toISOString(),
    });
    assert.equal((await request(site + '/analytics?' + params, { cookie: otherCookie })).response.status, 404);
    assert.equal((await request(site + '/analytics?compare=yes', { cookie })).response.status, 400);
    [...dashboardWindow.document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Compare').click();
    await waitFor(() => dashboardText().includes('+100%'), 'Comparison did not show the page-view change');
    const exportButton = dashboardWindow.document.querySelector('.export-button');
    assert.equal(exportButton.disabled, false);
    const csv = reportCsv({ ...created.json, name: '=SUM(1,1) "Example"' }, {
      data: compared.json, range: { from, to, unit: 'day' },
    });
    assert.ok(csv.includes(`"Website","'=SUM(1,1) ""Example"""`));
    assert.ok(csv.includes('"Previous totals","Page views",1'));
    assert.ok(csv.includes('"Top pages","https://publisher.example/pricing"'));
    assert.ok(!csv.includes(firstPage.visitorId));

    await Page.updateMany({ enteredAt: { $gte: from } }, { lastActivity: new Date(Date.now() - 65_000) });
    const expired = (await request(site + '/live', { cookie })).json;
    assert.equal(expired.active, 0);
    assert.equal(expired.rows[0].active, false);

    window.VisitorTracker.setConsent(false);
    const sent = payloads.length;
    window.history.pushState({}, '', '/untracked');
    await delay(30);
    assert.equal(payloads.length, sent);
    assert.equal(window.localStorage.length, 0);
    assert.equal(window.sessionStorage.length, 0);

    assert.equal((await request(site, { cookie, method: 'PATCH', body: { enabled: false } })).response.status, 200);
    assert.equal((await request('/api/track', { origin: publisher, body: firstPage })).response.status, 403);
    assert.equal((await request(site, { cookie, method: 'DELETE' })).response.status, 204);
    assert.equal((await request(site + '/analytics', { cookie })).response.status, 404);
    assert.equal((await request('/api/websites', { cookie })).json.length, 0);

    [...dashboardWindow.document.querySelectorAll('nav button')]
      .find(button => button.textContent === 'Telegram').click();
    await waitFor(() => dashboardText().includes('Telegram is disabled'), 'Telegram settings did not render server availability');
  } finally {
    const signOut = dashboardWindow.document.querySelector('[aria-label="Sign out"]');
    if (signOut) {
      signOut.click();
      await waitFor(() => dashboardWindow.document.querySelector('h1')?.textContent === 'Sign in',
        'Dashboard did not sign out');
    }
  }

  const index = await readFile(new URL('../frontend/dist/index.html', import.meta.url), 'utf8');
  assert.equal(await (await fetch(base)).text(), index);
});
