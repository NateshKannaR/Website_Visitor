import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createPlatform } from '../backend/server.js';
import { VisitorAddress, Page } from '../database/models.js';
import { createVercelConfig, vercelGeoLookup } from '../api/index.js';

test('createVercelConfig resolves production origin and decodes Vercel geo headers', () => {
  assert.throws(() => createVercelConfig({}), /MONGODB_URI/);
  const cfg = createVercelConfig({
    MONGODB_URI: 'mongodb://127.0.0.1:27017/observatory',
    JWT_SECRET: 's'.repeat(32),
    VERCEL_PROJECT_PRODUCTION_URL: 'websitevisitor.vercel.app',
    VERCEL_URL: 'websitevisitor-git-main.vercel.app',
    CRON_SECRET: 'cron-secret',
  });
  assert.equal(cfg.publicUrl, 'https://websitevisitor.vercel.app');
  assert.deepEqual(cfg.allowedOrigins, [
    'https://websitevisitor-git-main.vercel.app',
    'https://websitevisitor.vercel.app',
  ]);
  assert.equal(cfg.trustProxy, 1);
  assert.equal(cfg.telegramTimezone, 'Asia/Kolkata');
  assert.equal(cfg.cronSecret, 'cron-secret');
  assert.equal(cfg.serverless, true);
  assert.deepEqual(
    vercelGeoLookup('1.2.3.4', {
      headers: {
        'x-vercel-ip-country': 'IN',
        'x-vercel-ip-country-region': 'TN',
        'x-vercel-ip-city': 'Coimbatore%20City',
      },
    }),
    { country: 'IN', region: 'TN', city: 'Coimbatore City' },
  );
});

test('tracker.js extracts allowlisted UTM parameters while keeping arbitrary query strings stripped', async t => {
  const code = await readFile(new URL('../tracker/tracker.js', import.meta.url), 'utf8');
  const dom = new JSDOM('<!doctype html><title>Portfolio</title>', {
    url: 'https://publisher.example.test/?utm_source=linkedin&utm_medium=profile&utm_campaign=hire2026&secret_token=dropme',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  t.after(() => dom.window.close());
  const payloads = [];
  const script = dom.window.document.createElement('script');
  script.src = 'https://observatory.example.test/tracker.js';
  script.dataset.websiteId = randomUUID();
  Object.defineProperty(dom.window.document, 'currentScript', { value: script });
  dom.window.fetch = async (_url, options) => {
    payloads.push(JSON.parse(options.body));
    return { ok: true, status: 204 };
  };
  dom.window.eval(code);
  await delay(10);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].url, 'https://publisher.example.test/');
  assert.deepEqual(payloads[0].utm, { source: 'linkedin', medium: 'profile', campaign: 'hire2026' });
  assert.equal(JSON.stringify(payloads[0]).includes('dropme'), false);
});

test('tracker defers hints until consent and falls back after a rejected hint request', async t => {
  const code = await readFile(new URL('../tracker/tracker.js', import.meta.url), 'utf8');
  const dom = new JSDOM('<!doctype html>', {
    url: 'https://publisher.example.test/', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  t.after(() => dom.window.close());
  const { window } = dom;
  const script = window.document.createElement('script');
  script.src = 'https://observatory.example.test/tracker.js';
  script.dataset.websiteId = randomUUID();
  script.dataset.consent = 'required';
  Object.defineProperty(window.document, 'currentScript', { value: script });
  let calls = 0;
  Object.defineProperty(window.navigator, 'userAgentData', {
    value: {
      mobile: true, platform: 'Android', brands: [{ brand: 'Google Chrome', version: '156' }],
      async getHighEntropyValues(keys) {
        calls++;
        assert.deepEqual(Array.from(keys), ['model', 'platformVersion', 'fullVersionList']);
        throw new Error('Hints unavailable');
      },
    },
  });
  const payload = new Promise(resolve => {
    window.fetch = async (_url, options) => { resolve(JSON.parse(options.body)); };
  });
  window.eval(code);
  assert.equal(calls, 0);
  window.VisitorTracker.setConsent(true);
  const event = await payload;
  assert.equal(calls, 1);
  assert.equal(event.deviceInfo.platform, 'Android');
  assert.equal(event.deviceInfo.model, undefined);
  assert.equal(event.deviceInfo.viewport.width, window.innerWidth);
});

test('serverless mode handles Telegram webhooks, UTM attribution, IST formatting, /mute, engaged alerts, and daily digest', { timeout: 120_000 }, async t => {
  const mongo = process.env.TEST_MONGODB_URI ? null : await MongoMemoryServer.create();
  const mongoUri = mongo?.getUri() || process.env.TEST_MONGODB_URI;
  const sent = [];
  let webhookConfig = null;
  let webhookDeleted = false;
  let updateId = 500;
  const chatId = 987654;
  const token = '123456789:' + 'a'.repeat(38);
  const publicUrl = 'https://observatory.example.test';
  const portfolioOrigin = 'https://publisher.example.test';
  const cronSecret = 'test-cron-secret-value';

  const { app, server } = await createPlatform({
    mongoUri,
    publicUrl,
    secret: 'serverless-test-secret-with-at-least-32-bytes',
    registrationKey: 'serverless-invite-key',
    telegramKey: 'cd'.repeat(32),
    telegramTimezone: 'Asia/Kolkata',
    cronSecret,
    serverless: true,
    trustProxy: 1,
    geoLookup: vercelGeoLookup,
    async telegramRequest(credential, method, payload) {
      assert.equal(credential, token);
      if (method === 'getMe') return { is_bot: true, id: 123456789, username: 'observatory_vercel_test_bot' };
      if (method === 'setWebhook') {
        webhookConfig = payload;
        return true;
      }
      if (method === 'deleteWebhook') {
        webhookDeleted = true;
        return true;
      }
      assert.equal(method, 'sendMessage');
      sent.push(payload);
      return { message_id: sent.length };
    },
  });
  t.after(async () => {
    await mongoose.disconnect();
    await mongo?.stop();
  });

  const listener = server.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => listener.close());
  const base = 'http://127.0.0.1:' + listener.address().port;

  async function call(path, { method = 'GET', cookie, body, headers = {}, origin = publicUrl } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(origin ? { Origin: origin } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = response.headers.get('content-type')?.includes('application/json') ? await response.json() : null;
    return { response, status: response.status, json };
  }

  const reg = await call('/api/auth/register', {
    method: 'POST',
    body: { email: 'owner@example.test', password: 'serverless-long-password', invite: 'serverless-invite-key' },
  });
  assert.equal(reg.status, 200);
  assert.equal(reg.json.realtime, false);
  const cookie = reg.response.headers.get('set-cookie').split(';')[0];

  const me = await call('/api/auth/me', { cookie });
  assert.equal(me.status, 200);
  assert.equal(me.json.realtime, false);

  const siteRes = await call('/api/websites', {
    method: 'POST',
    cookie,
    body: { name: 'Portfolio', domain: portfolioOrigin },
  });
  assert.equal(siteRes.status, 201);
  const { trackingId } = siteRes.json;
  const sitePath = '/api/websites/' + trackingId;
  assert.equal((await call(sitePath, { method: 'PATCH', cookie, body: { collectIp: true } })).status, 200);

  const tgRes = await call('/api/telegram', {
    method: 'PUT',
    cookie,
    body: { token, chatId: String(chatId) },
  });
  assert.equal(tgRes.status, 200);
  assert.ok(webhookConfig?.url?.startsWith(`${publicUrl}/api/telegram/webhook/`));
  assert.ok(webhookConfig?.secret_token);

  const webhookPath = new URL(webhookConfig.url).pathname;
  const pairingCode = new URL(tgRes.json.pairingLink).searchParams.get('start');

  const sendWebhook = (text, secretHeader = webhookConfig.secret_token) =>
    call(webhookPath, {
      method: 'POST',
      origin: null,
      headers: secretHeader ? { 'x-telegram-bot-api-secret-token': secretHeader } : {},
      body: {
        update_id: updateId++,
        message: { date: Math.floor(Date.now() / 1000), text, chat: { id: chatId, type: 'private' }, from: { id: chatId } },
      },
    });

  assert.equal((await sendWebhook('/start ' + pairingCode, 'wrong-secret')).status, 401);
  assert.equal((await sendWebhook('/start ' + pairingCode)).status, 200);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /connected to this private chat/);

  const visitorId = randomUUID();
  const session1 = randomUUID();
  const view1 = randomUUID();
  const trackHeaders = {
    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
    'x-vercel-ip-country': 'IN',
    'x-vercel-ip-city': 'Coimbatore',
    'X-Forwarded-For': '198.51.100.9, 2001:db8::42',
  };
  const trackRes = await call('/api/track', {
    method: 'POST',
    origin: portfolioOrigin,
    headers: trackHeaders,
    body: {
      type: 'page',
      websiteId: trackingId,
      visitorId,
      sessionId: session1,
      viewId: view1,
      url: portfolioOrigin + '/',
      title: 'Natesh Portfolio',
      ipAddress: '192.0.2.1',
      deviceInfo: {
        platform: 'Linux', brands: [{ brand: 'Google Chrome', version: '130.0.6723.91' }],
        screen: { width: 1920, height: 1080 }, viewport: { width: 1200, height: 800 },
      },
      utm: { source: 'linkedin', medium: 'bio', campaign: 'hire2026' },
    },
  });
  assert.equal(trackRes.status, 204);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /New visitor/);
  assert.match(sent[1].text, /Coimbatore, India · Desktop/);
  assert.match(sent[1].text, /OS — Linux \/ Unknown · Browser — Chrome \/ 130\.0\.6723\.91/);
  assert.match(sent[1].text, /Screen — 1920×1080 · Viewport — 1200×800/);
  assert.match(sent[1].text, /Referrer — linkedin \(Campaign\)/);
  assert.match(sent[1].text, /Campaign — bio \/ hire2026/);
  assert.match(sent[1].text, / IST$/);
  assert.match(sent[1].text, /Session — 1 page view · 0s observed/);
  assert.doesNotMatch(JSON.stringify(sent[1]), /2001:db8::42|192\.0\.2\.1/);
  const visitorLink = new URL(sent[1].reply_markup.inline_keyboard[1][0].url);
  assert.equal(visitorLink.searchParams.get('tab'), 'live');
  assert.equal(visitorLink.searchParams.get('website'), trackingId);
  assert.equal(visitorLink.searchParams.get('visitor'), visitorId.slice(0, 8));
  assert.equal((await call(sitePath + '/live', { cookie })).json.rows[0].ipAddress, '2001:db8::42');
  const firstView = await Page.findOne({ viewId: view1 }).select('_id').lean();
  await VisitorAddress.updateOne({ _id: firstView._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  assert.equal((await call(sitePath + '/live', { cookie })).json.rows[0].ipAddress, undefined);
  assert.equal(await Page.countDocuments({ telegramQueue: { $exists: true } }), 0);

  // Simulate 75s elapsed on first view and send heartbeat -> triggers Engaged visitor (1m+) once
  await Page.updateOne(
    { viewId: view1 },
    { enteredAt: new Date(Date.now() - 75_000), lastActivity: new Date(Date.now() - 15_000) },
  );
  assert.equal((await call('/api/track', {
    method: 'POST',
    origin: portfolioOrigin,
    headers: trackHeaders,
    body: { type: 'heartbeat', websiteId: trackingId, visitorId, sessionId: session1, viewId: view1 },
  })).status, 204);
  assert.equal(sent.length, 3);
  assert.match(sent[2].text, /Engaged visitor \(1m\+\)/);
  assert.match(sent[2].text, /Started — .* IST/);

  // Repeated heartbeat in same session does not duplicate Engaged signal
  await Page.updateOne({ viewId: view1 }, { lastActivity: new Date(Date.now() - 15_000) });
  assert.equal((await call('/api/track', {
    method: 'POST',
    origin: portfolioOrigin,
    headers: trackHeaders,
    body: { type: 'heartbeat', websiteId: trackingId, visitorId, sessionId: session1, viewId: view1 },
  })).status, 204);
  assert.equal(sent.length, 3);

  // Check 3rd session frequent returning signal
  for (const sessionId of [randomUUID(), randomUUID()]) {
    await call('/api/track', {
      method: 'POST',
      origin: portfolioOrigin,
      headers: trackHeaders,
      body: {
        type: 'page',
        websiteId: trackingId,
        visitorId,
        sessionId,
        viewId: randomUUID(),
        url: portfolioOrigin + '/',
        utm: { source: 'resume' },
      },
    });
  }
  assert.equal(sent.length, 5);
  assert.match(sent[4].text, /\(returning\) · Frequent \(3 visits\)/);
  assert.match(sent[4].text, /Referrer — resume/);

  // Analytics breakdowns include campaigns and readable India country name
  const stats = (await call(`/api/websites/${trackingId}/analytics?unit=day`, { cookie })).json;
  assert.equal(stats.breakdowns.countries[0].name, 'India');
  assert.ok(stats.breakdowns.campaigns.some(item => item.name === 'linkedin / bio / hire2026'));

  // Bot commands: /today, /referrers, /mute 2h, /unmute
  assert.equal((await sendWebhook('/today')).status, 200);
  assert.match(sent.at(-1).text, /Today's summary/);
  assert.match(sent.at(-1).text, /India \(3\)/);

  assert.equal((await sendWebhook('/referrers')).status, 200);
  assert.match(sent.at(-1).text, /Top sources today \(IST\)/);
  assert.match(sent.at(-1).text, /linkedin \(bio \/ hire2026\)/);

  assert.equal((await sendWebhook('/mute 2h')).status, 200);
  assert.match(sent.at(-1).text, /alerts muted/i);
  const countWhileMuted = sent.length;
  await call('/api/track', {
    method: 'POST',
    origin: portfolioOrigin,
    headers: trackHeaders,
    body: {
      type: 'page',
      websiteId: trackingId,
      visitorId: randomUUID(),
      sessionId: randomUUID(),
      viewId: randomUUID(),
      url: portfolioOrigin + '/',
    },
  });
  assert.equal(sent.length, countWhileMuted);

  assert.equal((await sendWebhook('/unmute')).status, 200);
  assert.match(sent.at(-1).text, /Visitor alerts resumed/);

  // Daily digest cron endpoint requires Bearer CRON_SECRET and sends once per day
  assert.equal((await call('/api/cron/digest', { origin: null })).status, 401);
  const digest1 = await call('/api/cron/digest', {
    origin: null,
    headers: { Authorization: `Bearer ${cronSecret}` },
  });
  assert.equal(digest1.status, 200);
  assert.equal(digest1.json.sent, 1);
  assert.match(sent.at(-1).text, /digest/i);

  const digest2 = await call('/api/cron/digest', {
    origin: null,
    headers: { Authorization: `Bearer ${cronSecret}` },
  });
  assert.equal(digest2.status, 200);
  assert.equal(digest2.json.sent, 0);

  assert.equal((await call('/api/telegram', { method: 'DELETE', cookie })).status, 204);
  assert.equal(webhookDeleted, true);
  assert.equal(typeof app, 'function');
});
