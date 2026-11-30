import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createPlatform } from '../backend/server.js';
import { TelegramError } from '../backend/telegram-api.js';
import { Page, TelegramBot } from '../database/models.js';

test('Telegram pairs one admin chat, queues real page events, and handles commands, batching and retry', { timeout: 120_000 }, async t => {
  const mongo = process.env.TEST_MONGODB_URI ? null : await MongoMemoryServer.create();
  const mongoUri = mongo?.getUri() || process.env.TEST_MONGODB_URI;
  let now = Date.now() + 1000;
  const inbox = [];
  const sent = [];
  const attempts = [];
  let failNext = false;
  let updateId = 100;
  const chatId = 475901;
  const foreignChat = 467902;
  const token = '123456789:' + 'x'.repeat(38);
  const publicUrl = 'https://dashboard.example.test';
  const origin = 'https://publisher.example.test';
  const { server, io, telegramWorker } = await createPlatform({
    mongoUri,
    publicUrl,
    secret: 'secret-only-for-telegram-integration-tests',
    registrationKey: 'invite-only-for-telegram-integration-tests',
    geoLookup: () => ({ city: 'Toronto', country: 'Canada' }),
    telegramKey: 'ab'.repeat(32),
    telegramClock: () => new Date(now),
    startTelegramWorker: false,
    async telegramRequest(credential, method, payload) {
      assert.equal(credential, token);
      if (method === 'getMe') return { is_bot: true, id: 123456789, username: 'observatory_test_bot' };
      if (method === 'getWebhookInfo') return { url: '' };
      if (method === 'getUpdates') {
        while (inbox[0]?.update_id < payload.offset) inbox.shift();
        return inbox.slice(0, payload.limit);
      }
      assert.equal(method, 'sendMessage');
      attempts.push(payload);
      if (failNext) {
        failNext = false;
        throw new TelegramError(429, 12);
      }
      sent.push(payload);
      return { message_id: sent.length };
    },
  });
  t.after(async () => {
    await telegramWorker.stop();
    await io.close();
    await mongoose.disconnect();
    await mongo?.stop();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;

  async function call(path, { method = 'GET', cookie, body, trackingOrigin } = {}) {
    const response = await fetch(base + '/api' + path, {
      method,
      headers: {
        Origin: trackingOrigin || publicUrl,
        ...(cookie && { Cookie: cookie }),
        ...(body && { 'Content-Type': 'application/json' }),
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
      },
      body: body && JSON.stringify(body),
    });
    const json = response.headers.get('content-type')?.includes('application/json') ? await response.json() : null;
    return { response, status: response.status, json };
  }
  async function signup(email) {
    const response = await call('/auth/register', { method: 'POST', body: {
      email, password: 'long-passphrase-only-for-testing', invite: 'invite-only-for-telegram-integration-tests',
    } });
    assert.equal(response.status, 200);
    return response.response.headers.get('set-cookie').split(';')[0];
  }
  async function tick(ms = 3100) {
    now += ms;
    await telegramWorker.runOnce();
  }
  function message(text, id = chatId, type = 'private') {
    inbox.push({
      update_id: updateId++,
      message: { date: Math.floor(now / 1000), text, chat: { id, type }, from: { id } },
    });
  }

  const cookie = await signup('telegram-owner@example.test');
  const other = await signup('telegram-other@example.test');
  assert.equal((await call('/telegram')).status, 401);
  const website = await call('/websites', { method: 'POST', cookie, body: { name: 'Publisher', domain: origin } });
  assert.equal(website.status, 201);
  const { trackingId } = website.json;
  await call('/websites', { method: 'POST', cookie: other, body: { name: 'Other site', domain: 'https://other.example.test' } });
  const connect = await call('/telegram', { method: 'PUT', cookie, body: { token, chatId: String(chatId) } });
  assert.equal(connect.status, 200);
  assert.equal(connect.json.bot.verified, false);
  assert.ok(!JSON.stringify(connect.json).includes(token));
  const pairing = new URL(connect.json.pairingLink).searchParams.get('start');
  assert.ok(pairing);
  const stored = await TelegramBot.collection.findOne({ chatId: String(chatId) });
  assert.ok(stored.encryptedToken);
  assert.ok(!JSON.stringify(stored).includes(token));
  assert.notEqual(stored.pairingHash, pairing);
  assert.deepEqual((await call('/telegram', { cookie: other })).json, { available: true, bot: null });
  assert.equal((await call('/telegram', { method: 'PUT', cookie: other, body: { token, chatId: String(foreignChat) } })).status, 409);

  const preferences = { newVisitor: true, returningVisitor: true, pageView: true, sessionEnded: true, publicPaths: ['/pricing'] };
  assert.equal((await call('/telegram/preferences', { method: 'PATCH', cookie, body: preferences })).status, 200);
  message('/stats');
  message('/start ' + pairing, foreignChat);
  message('/start ' + pairing, chatId, 'group');
  await tick();
  assert.equal(sent.length, 0);
  message('/start ' + pairing);
  await tick();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /connected to this private chat/);
  assert.equal((await call('/telegram', { cookie })).json.bot.verified, true);

  const visitorId = randomUUID();
  const firstSession = randomUUID();
  const returningSession = randomUUID();
  function page(path, sessionId = firstSession) {
    return {
      type: 'page', websiteId: trackingId, viewId: randomUUID(), visitorId, sessionId,
      url: origin + path, title: 'Personal title that should stay out of Telegram',
      referrer: 'https://personal-subdomain.search.example.com/?user=hidden',
    };
  }
  async function track(body) {
    const response = await call('/track', { method: 'POST', body, trackingOrigin: origin });
    assert.equal(response.status, 204);
  }
  const firstPage = page('/pricing?personal=hidden#secret');
  await track(firstPage);
  await track(firstPage);
  const waiting = await Page.findOne({ viewId: firstPage.viewId }).lean();
  assert.ok(waiting.telegramQueue);
  assert.equal(await Page.countDocuments({ viewId: firstPage.viewId }), 1);
  await tick();
  assert.equal(sent.length, 2);
  const first = sent.at(-1);
  assert.equal(first.chat_id, String(chatId));
  assert.match(first.text, /New visitor · Page view/);
  assert.ok(first.text.includes(`Publisher · Visitor ${visitorId.slice(0, 8)} (new)`));
  assert.match(first.text, /Toronto, Canada · Desktop · Chrome/);
  assert.ok(first.text.includes(origin + '/pricing'));
  assert.match(first.text, /Referrer — example\.com/);
  assert.match(first.text, / UTC$/);
  assert.doesNotMatch(first.text, /hidden|secret|title|personal-subdomain/);
  assert.equal(first.reply_markup.inline_keyboard[0][1].url, publicUrl + '/?tab=overview&website=' + trackingId);

  for (let index = 0; index < 5; index++) await track(page('/account/private-name-' + index));
  await tick(5000);
  assert.equal(sent.length, 2);
  failNext = true;
  await tick(6000);
  assert.equal(attempts.length, 3);
  assert.equal(sent.length, 2);
  assert.match((await call('/telegram', { cookie })).json.bot.error, /rate limit/);
  await tick(10_000);
  assert.equal(attempts.length, 3);
  await tick(4000);
  assert.equal(sent.length, 3);
  assert.match(sent.at(-1).text, /Traffic summary · 5 updates/);
  assert.match(sent.at(-1).text, /Page #[a-f0-9]{10}/);
  assert.doesNotMatch(sent.at(-1).text, /private-name|New visitor/);

  await track(page('/pricing', returningSession));
  await tick(11_000);
  assert.equal(sent.length, 4);
  assert.match(sent.at(-1).text, /Returning visitor · Page view/);
  assert.match(sent.at(-1).text, /\(returning\)/);

  message('/stats', foreignChat);
  message('/stats', chatId, 'group');
  message('/live');
  await tick();
  assert.equal(sent.length, 5);
  assert.match(sent.at(-1).text, /Active visitors \(last minute\) — 1/);
  for (const [command, expected] of [
    ['/stats', /Visitors today \(UTC\) — 1 unique/], ['/websites', /Publisher/],
    ['/top', /Top pages today \(UTC\)/], ['/help', /\/stats/], ['/start', /connected to this private chat/],
  ]) {
    message(command);
    await tick();
    assert.match(sent.at(-1).text, expected);
    assert.doesNotMatch(sent.at(-1).text, /Other site|private-name/);
  }
  assert.equal(sent.length, 10);
  assert.ok(sent.every(item => item.chat_id === String(chatId)));

  await tick(31 * 60_000);
  assert.equal(sent.length, 11);
  assert.equal(sent.at(-1).text.match(/Session ended/g).length, 2);
  assert.match(sent.at(-1).text, /Session — 6 page views/);
  assert.match(sent.at(-1).text, /Last active — .* UTC/);
  await tick(11_000);
  assert.equal(sent.length, 11);

  const muted = { ...preferences, newVisitor: false, returningVisitor: false, pageView: false, sessionEnded: false };
  assert.equal((await call('/telegram/preferences', { method: 'PATCH', cookie, body: muted })).status, 200);
  const quietView = page('/pricing');
  await track(quietView);
  assert.equal((await Page.findOne({ viewId: quietView.viewId }).lean()).telegramQueue, undefined);
  assert.equal((await call('/telegram', { method: 'DELETE', cookie })).status, 204);
  await tick(11_000);
  assert.equal(sent.length, 11);
});
