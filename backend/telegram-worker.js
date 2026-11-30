import { randomUUID, createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { getDomain } from 'tldts';
import { Page, TelegramBot, TelegramSession, Website } from '../database/models.js';
import { ACTIVE_MS, SESSION_MS } from './analytics.js';
import { decryptToken, matchesPairing, telegramStatus } from './telegram-api.js';

const pollInterval = 3000;
const deliveryInterval = 10_000;
const minSendGap = 1200;
const leaseDuration = 120_000;
const day = 86_400_000;
const oldest = { enteredAt: 1, _id: 1 };
const batchSize = 100;
const individualLimit = 3;
const notices = {
  newVisitor: 'New visitor', returningVisitor: 'Returning visitor', pageView: 'Page view', sessionEnded: 'Session ended',
};
const help = [
  '/start — Show your connection status',
  '/stats — Show unique visitors and page views today (UTC)',
  '/live — Show the number of visitors active in the last minute',
  '/websites — List your connected websites',
  '/top — Show the most visited pages today (UTC)',
  '/help — Show available commands',
].join('\n');

const add = (time, ms) => new Date(+time + ms);
const display = (value, length = 100) => String(value || 'Unknown').replace(/[\p{C}]/gu, ' ').slice(0, length);
const count = amount => new Intl.NumberFormat('en').format(amount);
const identity = (connection, page) => ({
  connection, website: page.website, visitorId: page.visitorId, sessionId: page.sessionId,
});
const pageIdentity = ({ website, visitorId, sessionId }) => ({ website, visitorId, sessionId });
const isoTime = date => date.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';

function retryMs(error, failures) {
  if (error.code === 429 && Number.isSafeInteger(error.retryAfter) && error.retryAfter > 0) return error.retryAfter * 1000 + 1000;
  if ([401, 403, 409].includes(error.code)) return 15 * 60_000;
  return Math.min(5 * 60_000, 5000 * 2 ** Math.min(failures, 6));
}

function pageLabel(page, site, preferences, key) {
  let path;
  try { path = new URL(page.url).pathname; } catch { return 'Unknown page'; }
  if (path === '/' || preferences.publicPaths.includes(path)) return site.origin + path;
  const alias = createHmac('sha256', key).update(String(site._id) + '\0' + path).digest('hex').slice(0, 10);
  return `${site.origin} · Page #${alias}`;
}

function buttons(publicUrl, site) {
  const url = new URL(publicUrl);
  if (url.protocol !== 'https:' || !url.hostname.includes('.')) return undefined;
  const dashboard = [{ text: 'Dashboard', url: url.href }];
  url.searchParams.set('tab', 'overview');
  if (site) url.searchParams.set('website', site.trackingId);
  return { inline_keyboard: [[...dashboard, { text: 'Analytics', url: url.href }]] };
}

async function commandText(command, bot, now, key) {
  if (command === 'start') return 'Observatory is connected to this private chat. Use /help to see the commands.';
  if (command === 'help') return help;
  const sites = await Website.find({ owner: bot.owner, deleted: false }).sort({ name: 1 })
    .select('name origin enabled trackingId').lean();
  if (!sites.length) return 'There are no connected websites.';
  if (command === 'websites') {
    return ['Connected websites', ...sites.slice(0, 8).map(site =>
      `${display(site.name, 80)} — ${display(site.origin, 160)}${site.enabled ? '' : ' (disabled)'}`),
    ...(sites.length > 8 ? [`+ ${sites.length - 8} more in the dashboard.`] : [])].join('\n');
  }
  const midnight = new Date(now);
  midnight.setUTCHours(0, 0, 0, 0);
  const website = { $in: sites.map(site => site._id) };
  if (command === 'top') {
    const topPages = await Page.aggregate([
      { $match: { website, enteredAt: { $gte: midnight, $lte: now } } },
      { $group: { _id: { website: '$website', url: '$url' }, views: { $sum: 1 } } },
      { $sort: { views: -1, '_id.url': 1 } }, { $limit: 5 },
    ]).option({ maxTimeMS: 5000 });
    const byId = new Map(sites.map(site => [String(site._id), site]));
    return ['Top pages today (UTC)', ...topPages.map((entry, index) => {
      const site = byId.get(String(entry._id.website));
      return `${index + 1}. ${display(site.name, 80)} · ${display(pageLabel(entry._id, site, bot.preferences, key), 240)} — ${count(entry.views)}`;
    }), ...(topPages.length ? [] : ['No page views today.'])].join('\n');
  }
  const [result] = await Page.aggregate([
    { $match: command === 'live' ? { website, lastActivity: { $gte: add(now, -ACTIVE_MS), $lte: now } }
      : { website, enteredAt: { $gte: midnight, $lte: now } } },
    { $group: { _id: { website: '$website', visitorId: '$visitorId' }, views: { $sum: 1 } } },
    { $group: { _id: null, visitors: { $sum: 1 }, views: { $sum: '$views' } } },
  ]).option({ maxTimeMS: 5000 });
  return command === 'live' ? `Active visitors (last minute) — ${count(result?.visitors || 0)}`
    : `Visitors today (UTC) — ${count(result?.visitors || 0)} unique\nPage views — ${count(result?.views || 0)}`;
}

function formatEvent({ page, site, types, returning, timestamp }, preferences, key) {
  const location = [page.city, page.country].filter(Boolean).map(value => display(value, 60)).join(', ') || 'Unknown';
  const source = page.source === 'Direct' ? 'Direct' : getDomain(page.source || '', { allowPrivateDomains: true });
  return [
    types.map(type => notices[type]).join(' · '),
    `${display(site.name, 80)} · Visitor ${display(page.visitorId, 8)} (${returning ? 'returning' : 'new'})`,
    `${location} · ${display(page.device, 30)} · ${display(page.browser, 40)}`,
    `Page — ${display(pageLabel(page, site, preferences, key), 250)}`,
    `Referrer — ${display(source, 120)}`,
    isoTime(timestamp),
  ].join('\n');
}

async function pendingNotices(bot, now) {
  const preferences = bot.preferences;
  const connection = bot.connection;
  const siteCache = new Map();
  const visitorCache = new Map();
  const sessionCache = new Map();
  const getSite = website => {
    const id = String(website);
    if (!siteCache.has(id)) siteCache.set(id, Website.findOne({
      _id: website, owner: bot.owner, deleted: false, enabled: true,
    }).select('name origin trackingId').lean().exec());
    return siteCache.get(id);
  };
  const firstPage = page => {
    const id = `${page.website}:${page.visitorId}`;
    if (!visitorCache.has(id)) visitorCache.set(id, Page.findOne({
      website: page.website, visitorId: page.visitorId,
    }).sort(oldest).select('sessionId').lean().exec());
    return visitorCache.get(id);
  };
  const isReturning = async page => (await firstPage(page))?.sessionId !== page.sessionId;
  const firstInSession = page => {
    const id = `${page.website}:${page.visitorId}:${page.sessionId}`;
    if (!sessionCache.has(id)) sessionCache.set(id, Page.findOne(pageIdentity(page)).sort(oldest).select('_id').lean().exec());
    return sessionCache.get(id);
  };

  const recent = { telegramQueue: connection, enteredAt: { $gte: add(now, -day), $lte: now } };
  const pages = await Page.find(recent).sort(oldest).limit(batchSize)
    .select('website visitorId sessionId url source browser device city country enteredAt lastActivity').lean();
  const events = [];
  const sessionsToTrack = new Map();
  for (let offset = 0; offset < pages.length; offset += 10) {
    const group = await Promise.all(pages.slice(offset, offset + 10).map(async page => {
      const site = await getSite(page.website);
      if (!site) return;
      if (preferences.sessionEnded) {
        const sessionKey = `${page.website}:${page.visitorId}:${page.sessionId}`;
        sessionsToTrack.set(sessionKey, page);
      }
      const types = [];
      if (preferences.pageView) types.push('pageView');
      const arrival = preferences.newVisitor || preferences.returningVisitor;
      if (!arrival && !types.length) return;
      const returning = await isReturning(page);
      const arrivalType = returning ? 'returningVisitor' : 'newVisitor';
      if (preferences[arrivalType] && (await firstInSession(page))?._id.equals(page._id)) types.unshift(arrivalType);
      if (types.length) return { page, site, types, returning, timestamp: page.enteredAt };
    }));
    events.push(...group.filter(Boolean));
  }
  if (sessionsToTrack.size) {
    await TelegramSession.bulkWrite([...sessionsToTrack.values()].map(page => ({
      updateOne: {
        filter: identity(connection, page),
        update: { $setOnInsert: { dueAt: add(page.lastActivity, SESSION_MS), expiresAt: add(now, day) } },
        upsert: true,
      },
    })), { ordered: false });
  }

  const sessions = await TelegramSession.find({ connection, dueAt: { $lte: now } })
    .sort({ dueAt: 1 }).limit(batchSize).lean();
  const completed = [];
  const rescheduled = [];
  for (const session of sessions) {
    const site = preferences.sessionEnded && await getSite(session.website);
    const page = site && await Page.findOne(pageIdentity(session)).sort({ lastActivity: -1, enteredAt: -1 })
      .select('website visitorId sessionId url source browser device city country lastActivity').lean();
    if (!page || +now - +session.dueAt > day) {
      completed.push(session._id);
      continue;
    }
    const endedAt = add(page.lastActivity, SESSION_MS);
    if (endedAt > now) {
      rescheduled.push({ updateOne: {
        filter: { _id: session._id }, update: { $set: { dueAt: endedAt, expiresAt: add(endedAt, day) } },
      } });
      continue;
    }
    completed.push(session._id);
    events.push({ page, site, types: ['sessionEnded'], returning: await isReturning(page), timestamp: endedAt });
  }
  if (rescheduled.length) await TelegramSession.bulkWrite(rescheduled);
  return {
    events,
    async acknowledge() {
      await Promise.all([
        Page.updateMany({ telegramQueue: connection, _id: { $in: pages.map(page => page._id) } }, { $unset: { telegramQueue: 1 } }),
        TelegramSession.updateMany({ _id: { $in: completed } }, { $unset: { dueAt: 1 } }),
      ]);
    },
  };
}

function formatBatch(events, preferences, key) {
  const details = events.slice(0, individualLimit).map(event => formatEvent(event, preferences, key));
  if (events.length > individualLimit) {
    const totals = {};
    for (const event of events) for (const type of event.types) totals[type] = (totals[type] || 0) + 1;
    details.unshift(`Traffic summary · ${count(events.length)} updates\n` +
      Object.entries(totals).map(([type, amount]) => `${notices[type]} × ${count(amount)}`).join(' · ') +
      `\nShowing ${individualLimit} updates. Open the dashboard for more.`);
  }
  return details.join('\n\n');
}

export function createTelegramWorker({ key, request, publicUrl, clock = () => new Date(), serverless = false }) {
  let running;
  let timer;
  const activeLeaseDuration = serverless ? 15_000 : leaseDuration;

  function createSession(bot, filter, token) {
    const changes = {};
    const set = (field, value) => { bot[field] = value; changes[field] = value; };
    async function send(text, site) {
      // The lease (when used) and connection revision fence workers superseded by a reconnect.
      if (!await TelegramBot.exists({ ...filter, chatId: bot.chatId, verifiedAt: { $exists: true } })) return false;
      set('lastSentAt', clock());
      await request(token, 'sendMessage', {
        chat_id: bot.chatId, text,
        link_preview_options: { is_disabled: true },
        reply_markup: buttons(publicUrl, site),
      });
      return true;
    }
    function backoff(kind, error) {
      const failures = (bot[kind + 'Failures'] || 0) + 1;
      const resumeAt = add(clock(), retryMs(error, failures));
      set(kind + 'Failures', failures);
      set(kind + 'Error', telegramStatus(error));
      set(kind + 'At', resumeAt);
      if ([401, 403, 429].includes(error.code)) {
        const other = kind === 'poll' ? 'noticeAt' : 'pollAt';
        if (!bot[other] || bot[other] < resumeAt) set(other, resumeAt);
      }
    }
    return { changes, set, send, backoff };
  }

  async function applyUpdates({ bot, filter, updates, now, send, set, webhook = false }) {
    let offset = updates.length ? bot.nextUpdate : 0;
    for (const update of updates) {
      const message = update?.message;
      const chat = message?.chat;
      const match = /^\/(start|stats|live|websites|top|help)(?:@([\w]+))?(?:\s+(\S+))?\s*$/i.exec(message?.text || '');
      const privateChat = chat?.type === 'private' && Number.isSafeInteger(chat.id) && chat.id === message.from?.id;
      const matchesChat = !bot.chatId || String(chat?.id) === bot.chatId;
      const command = match?.[1].toLowerCase();
      const forBot = !match?.[2] || match[2].toLowerCase() === bot.username.toLowerCase();
      if (privateChat && matchesChat && command && forBot && message.date >= Math.floor((+now - day) / 1000)) {
        if (!bot.verifiedAt && command === 'start' && bot.pairingExpiresAt > now && matchesPairing(match[3], bot.pairingHash)) {
          const verifiedAt = clock();
          const chatId = String(chat.id);
          const linked = await TelegramBot.updateOne({ ...filter, pairingHash: bot.pairingHash, verifiedAt: { $exists: false } }, {
            $set: { chatId, verifiedAt }, $unset: { pairingHash: 1, pairingExpiresAt: 1 },
          });
          if (linked.modifiedCount) {
            bot.verifiedAt = verifiedAt;
            bot.chatId = chatId;
          }
        }
        if (bot.verifiedAt && String(chat.id) === bot.chatId && (command === 'start' || message.date >= Math.floor(+bot.verifiedAt / 1000))) {
          const elapsed = +clock() - +(bot.lastSentAt || 0);
          if (elapsed < minSendGap) {
            if (!webhook) break;
            await delay(minSendGap - elapsed);
          }
          if (!await send(await commandText(command, bot, now, key))) return { aborted: true };
          if (Number.isSafeInteger(update.update_id)) offset = update.update_id + 1;
          if (!webhook) break;
        }
      }
      if (Number.isSafeInteger(update.update_id)) offset = update.update_id + 1;
    }
    if (!webhook) set('nextUpdate', offset);
    set('pollAt', add(clock(), pollInterval));
    set('pollFailures', 0);
    set('pollError', '');
    return { aborted: false };
  }

  async function deliverNotices({ bot, now, send, set, immediate = false }) {
    const batch = await pendingNotices(bot, now);
    if (batch.events.length) {
      if (immediate) {
        const elapsed = +clock() - +(bot.lastSentAt || 0);
        if (elapsed < minSendGap) await delay(minSendGap - elapsed);
      }
      const firstSite = batch.events[0].site;
      const site = batch.events.every(event => event.site._id.equals(firstSite._id)) ? firstSite : undefined;
      if (!await send(formatBatch(batch.events, bot.preferences, key), site)) return { aborted: true };
    }
    await batch.acknowledge();
    set('noticeAt', add(clock(), batch.events.length ? deliveryInterval : pollInterval));
    set('noticeFailures', 0);
    set('noticeError', '');
    return { aborted: false };
  }

  async function processOne() {
    const now = clock();
    const lease = randomUUID();
    const bot = await TelegramBot.findOneAndUpdate({
      runAt: { $lte: now },
      $or: [{ verifiedAt: { $exists: true } }, { pairingExpiresAt: { $gt: now } }],
    }, { $set: { runAt: add(now, activeLeaseDuration), lease } }, { sort: { runAt: 1 }, returnDocument: 'after' })
      .select('+encryptedToken +pairingHash').lean();
    if (!bot) return;
    const filter = { _id: bot._id, connection: bot.connection, lease };
    let token;
    try {
      token = decryptToken(bot.encryptedToken, key, bot.connection);
    } catch {
      await TelegramBot.updateOne(filter, { $set: {
        runAt: add(now, 15 * 60_000), pollError: 'The token could not be decrypted. Reconnect the bot.',
      }, $unset: { lease: 1 } });
      return;
    }
    const { changes, set, send, backoff } = createSession(bot, filter, token);

    const canSendAt = add(bot.lastSentAt || new Date(0), minSendGap);
    if (bot.verifiedAt && bot.noticeAt < canSendAt) set('noticeAt', canSendAt);
    if (bot.verifiedAt && bot.noticeAt <= now) {
      try {
        if ((await deliverNotices({ bot, now, send, set })).aborted) return;
      } catch (error) {
        backoff('notice', error);
      }
    }

    if (bot.pollAt <= now) {
      try {
        const updates = await request(token, 'getUpdates', {
          offset: bot.nextUpdate, timeout: 0, limit: 50, allowed_updates: ['message'],
        });
        if ((await applyUpdates({ bot, filter, updates, now, send, set })).aborted) return;
      } catch (error) {
        backoff('poll', error);
      }
    }

    const runAt = bot.verifiedAt && bot.noticeAt < bot.pollAt ? bot.noticeAt : bot.pollAt;
    await TelegramBot.updateOne(filter, { $set: { ...changes, runAt }, $unset: { lease: 1 } });
  }

  async function deliverBot(owner) {
    const now = clock();
    const lease = randomUUID();
    const bot = await TelegramBot.findOneAndUpdate({
      owner,
      verifiedAt: { $exists: true },
      $and: [
        { $or: [{ lease: { $exists: false } }, { runAt: { $lte: now } }] },
        { $or: [{ noticeFailures: 0 }, { noticeAt: { $lte: now } }] },
      ],
    }, { $set: { runAt: add(now, activeLeaseDuration), lease } }, { returnDocument: 'after' })
      .select('+encryptedToken').lean();
    if (!bot) return;
    const filter = { _id: bot._id, connection: bot.connection, lease };
    let token;
    try {
      token = decryptToken(bot.encryptedToken, key, bot.connection);
    } catch {
      await TelegramBot.updateOne(filter, { $set: {
        runAt: add(now, 15 * 60_000), noticeError: 'The token could not be decrypted. Reconnect the bot.',
      }, $unset: { lease: 1 } });
      return;
    }
    const { changes, set, send, backoff } = createSession(bot, filter, token);
    let aborted = false;
    try {
      const result = await deliverNotices({ bot, now, send, set, immediate: true });
      aborted = result.aborted;
    } catch (error) {
      backoff('notice', error);
    }
    if (!aborted) {
      const runAt = bot.noticeFailures ? bot.noticeAt : clock();
      await TelegramBot.updateOne(filter, { $set: { ...changes, runAt }, $unset: { lease: 1 } });
    }
  }

  async function handleWebhookUpdate(connection, update) {
    const now = clock();
    const bot = await TelegramBot.findOne({
      connection,
      $or: [{ verifiedAt: { $exists: true } }, { pairingExpiresAt: { $gt: now } }],
    }).select('+encryptedToken +pairingHash').lean();
    if (!bot) return false;
    const filter = { _id: bot._id, connection: bot.connection };
    let token;
    try {
      token = decryptToken(bot.encryptedToken, key, bot.connection);
    } catch {
      await TelegramBot.updateOne(filter, { $set: {
        pollError: 'The token could not be decrypted. Reconnect the bot.',
      } });
      return true;
    }
    const { changes, set, send, backoff } = createSession(bot, filter, token);
    let aborted = false;
    try {
      const result = await applyUpdates({ bot, filter, updates: [update], now, send, set, webhook: true });
      aborted = result.aborted;
    } catch (error) {
      backoff('poll', error);
    }
    if (!aborted && Object.keys(changes).length) {
      await TelegramBot.updateOne(filter, { $set: changes });
    }
    return true;
  }

  function runOnce() {
    if (!running) running = Promise.allSettled(Array.from({ length: 4 }, () => processOne()))
      .then(results => {
        if (results.some(result => result.status === 'rejected')) console.error('Telegram worker could not process a connection.');
      }).finally(() => { running = undefined; });
    return running;
  }
  return {
    runOnce,
    deliverBot,
    handleWebhookUpdate,
    start() { timer ||= setInterval(runOnce, 1000).unref(); },
    async stop() { clearInterval(timer); timer = undefined; await running; },
  };
}
