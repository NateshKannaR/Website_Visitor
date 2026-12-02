import { randomUUID, createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { getDomain } from 'tldts';
import { Page, TelegramBot, TelegramSession, Website } from '../database/models.js';
import { ACTIVE_MS, SESSION_MS, countryLabel } from './analytics.js';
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
  '/today — Show full breakdown for today',
  '/stats — Show unique visitors and page views today',
  '/live — Show visitors active in the last minute',
  '/websites — List your connected websites',
  '/top — Show the most visited pages today',
  '/referrers — Show top traffic sources & UTM campaigns today',
  '/mute [30m|2h|1d] — Mute visitor alerts temporarily (default 1h)',
  '/unmute — Resume visitor alerts',
  '/help — Show available commands',
].join('\n');

const add = (time, ms) => new Date(+time + ms);
const display = (value, length = 100) => String(value || 'Unknown').replace(/[\p{C}]/gu, ' ').slice(0, length);
const count = amount => new Intl.NumberFormat('en').format(amount);
const identity = (connection, page) => ({
  connection, website: page.website, visitorId: page.visitorId, sessionId: page.sessionId,
});
const pageIdentity = ({ website, visitorId, sessionId }) => ({ website, visitorId, sessionId });
const durationLabel = seconds => seconds >= 60 ? `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s` : `${Math.floor(seconds)}s`;

function safeTimezone(value, fallback = 'UTC') {
  for (const candidate of [value, fallback, 'UTC']) {
    if (!candidate) continue;
    try {
      Intl.DateTimeFormat(undefined, { timeZone: candidate });
      return candidate;
    } catch {}
  }
  return 'UTC';
}

function zoneTag(date, timezone) {
  if (timezone === 'UTC') return 'UTC';
  if (timezone === 'Asia/Kolkata') return 'IST';
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: timezone, timeZoneName: 'short' })
      .formatToParts(date).find(part => part.type === 'timeZoneName')?.value || timezone;
  } catch {
    return timezone;
  }
}

function dateParts(date, timezone) {
  const parts = {};
  for (const part of new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  return parts;
}

const formatTime = (date, timezone = 'UTC') => {
  const tz = safeTimezone(timezone);
  const p = dateParts(date, tz);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} ${zoneTag(date, tz)}`;
};

const dayKey = (date, timezone = 'UTC') => {
  const p = dateParts(date, safeTimezone(timezone));
  return `${p.year}-${p.month}-${p.day}`;
};

function startOfDay(date, timezone = 'UTC') {
  const tz = safeTimezone(timezone);
  if (tz === 'UTC') {
    const d = new Date(date);
    d.setUTCHours(0, 0, 0, 0);
    return d;
  }
  const p = dateParts(date, tz);
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  const offsetMs = asUtc - Math.floor(+date / 1000) * 1000;
  return new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day)) - offsetMs);
}

function parseMuteDuration(arg) {
  if (!arg) return 3_600_000;
  const match = /^(\d{1,4})(m|h|d)?$/i.exec(arg.trim());
  if (!match) return null;
  const value = Number(match[1]);
  const unit = (match[2] || 'm').toLowerCase();
  const multiplier = unit === 'd' ? day : unit === 'h' ? 3_600_000 : 60_000;
  const ms = value * multiplier;
  if (!Number.isFinite(ms) || ms < 60_000 || ms > 7 * day) return null;
  return ms;
}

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

function buttons(publicUrl, site, visitor) {
  const url = new URL(publicUrl);
  if (url.protocol !== 'https:' || !url.hostname.includes('.')) return undefined;
  const dashboard = [{ text: 'Dashboard', url: url.href }];
  url.searchParams.set('tab', 'overview');
  if (site) url.searchParams.set('website', site.trackingId);
  const inline_keyboard = [[...dashboard, { text: 'Analytics', url: url.href }]];
  if (site) {
    url.searchParams.set('tab', 'live');
    const prefix = visitor?.slice(0, 8);
    if (/^[a-f\d]{8}$/i.test(prefix || '')) url.searchParams.set('visitor', prefix);
    inline_keyboard.push([{ text: url.searchParams.has('visitor') ? 'View visitor' : 'Live visitors', url: url.href }]);
  }
  return { inline_keyboard };
}

function sourceDisplay(page) {
  if (page.utmSource) return page.utmSource;
  if (page.source === 'Direct') return 'Direct';
  return page.source ? getDomain(page.source, { allowPrivateDomains: true }) || 'Unknown' : 'Direct';
}

async function digestSummary(sites, preferences, key, from, to, timezone, heading) {
  const website = { $in: sites.map(site => site._id) };
  const tz = safeTimezone(timezone);
  const tag = zoneTag(to, tz);
  const [totals] = await Page.aggregate([
    { $match: { website, enteredAt: { $gte: from, $lte: to } } },
    { $facet: {
      counts: [
        { $group: { _id: { website: '$website', visitorId: '$visitorId' }, views: { $sum: 1 } } },
        { $group: { _id: null, visitors: { $sum: 1 }, views: { $sum: '$views' } } },
      ],
      topPages: [
        { $group: { _id: { website: '$website', url: '$url' }, views: { $sum: 1 } } },
        { $sort: { views: -1, '_id.url': 1 } }, { $limit: 3 },
      ],
      topSources: [
        { $group: { _id: { source: '$source', campaign: '$utmCampaign' }, views: { $sum: 1 } } },
        { $sort: { views: -1, '_id.source': 1 } }, { $limit: 4 },
      ],
      topCountries: [
        { $match: { country: { $exists: true, $ne: '' } } },
        { $group: { _id: '$country', views: { $sum: 1 } } },
        { $sort: { views: -1, _id: 1 } }, { $limit: 3 },
      ],
    } },
  ]).option({ maxTimeMS: 5000 });
  const summary = totals.counts[0] || { visitors: 0, views: 0 };
  const byId = new Map(sites.map(site => [String(site._id), site]));
  const lines = [
    `${heading} (${tag})`,
    `Unique visitors — ${count(summary.visitors)} · Page views — ${count(summary.views)}`,
  ];
  if (totals.topCountries.length) {
    lines.push('Countries — ' + totals.topCountries.map(entry => `${display(countryLabel(entry._id), 40)} (${count(entry.views)})`).join(', '));
  }
  if (totals.topSources.length) {
    lines.push('Sources — ' + totals.topSources.map(entry => {
      const label = entry._id.campaign ? `${display(entry._id.source, 40)} (${display(entry._id.campaign, 30)})` : display(entry._id.source, 40);
      return `${label} (${count(entry.views)})`;
    }).join(', '));
  }
  if (totals.topPages.length) {
    lines.push('Top pages:');
    for (const [index, entry] of totals.topPages.entries()) {
      const site = byId.get(String(entry._id.website));
      if (site) lines.push(`${index + 1}. ${display(site.name, 50)} · ${display(pageLabel(entry._id, site, preferences, key), 160)} — ${count(entry.views)}`);
    }
  }
  return lines.join('\n');
}

async function commandText(command, arg, bot, now, key, defaultTimezone) {
  if (command === 'start') return 'Observatory is connected to this private chat. Use /help to see the commands.';
  if (command === 'help') return help;
  const tz = safeTimezone(bot.preferences?.timezone, defaultTimezone);
  const tag = zoneTag(now, tz);
  if (command === 'mute') {
    const ms = parseMuteDuration(arg);
    if (!ms) return 'Use /mute with a duration like /mute 30m, /mute 2h, or /mute 1d (up to 7d).';
    const until = add(now, ms);
    await TelegramBot.updateOne({ _id: bot._id, connection: bot.connection }, { $set: { mutedUntil: until } });
    bot.mutedUntil = until;
    return `Visitor alerts muted until ${formatTime(until, tz)}. Commands still work; send /unmute to resume early.`;
  }
  if (command === 'unmute') {
    await TelegramBot.updateOne({ _id: bot._id, connection: bot.connection }, { $unset: { mutedUntil: 1 } });
    bot.mutedUntil = undefined;
    return 'Visitor alerts resumed.';
  }
  const sites = await Website.find({ owner: bot.owner, deleted: false }).sort({ name: 1 })
    .select('name origin enabled trackingId').lean();
  if (!sites.length) return 'There are no connected websites.';
  if (command === 'websites') {
    return ['Connected websites', ...sites.slice(0, 8).map(site =>
      `${display(site.name, 80)} — ${display(site.origin, 160)}${site.enabled ? '' : ' (disabled)'}`),
    ...(sites.length > 8 ? [`+ ${sites.length - 8} more in the dashboard.`] : [])].join('\n');
  }
  const midnight = startOfDay(now, tz);
  const website = { $in: sites.map(site => site._id) };
  if (command === 'today') {
    return digestSummary(sites, bot.preferences, key, midnight, now, tz, `Today's summary · ${dayKey(now, tz)}`);
  }
  if (command === 'referrers') {
    const sources = await Page.aggregate([
      { $match: { website, enteredAt: { $gte: midnight, $lte: now } } },
      { $group: { _id: { source: '$source', medium: '$utmMedium', campaign: '$utmCampaign' }, views: { $sum: 1 } } },
      { $sort: { views: -1, '_id.source': 1 } }, { $limit: 8 },
    ]).option({ maxTimeMS: 5000 });
    if (!sources.length) return `Top sources today (${tag})\nNo page views today.`;
    return [`Top sources today (${tag})`, ...sources.map((entry, index) => {
      const extra = [entry._id.medium, entry._id.campaign].filter(Boolean).map(v => display(v, 30)).join(' / ');
      const label = extra ? `${display(entry._id.source, 60)} (${extra})` : display(entry._id.source, 60);
      return `${index + 1}. ${label} — ${count(entry.views)}`;
    })].join('\n');
  }
  if (command === 'top') {
    const topPages = await Page.aggregate([
      { $match: { website, enteredAt: { $gte: midnight, $lte: now } } },
      { $group: { _id: { website: '$website', url: '$url' }, views: { $sum: 1 } } },
      { $sort: { views: -1, '_id.url': 1 } }, { $limit: 5 },
    ]).option({ maxTimeMS: 5000 });
    const byId = new Map(sites.map(site => [String(site._id), site]));
    return [`Top pages today (${tag})`, ...topPages.map((entry, index) => {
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
    : `Visitors today (${tag}) — ${count(result?.visitors || 0)} unique\nPage views — ${count(result?.views || 0)}`;
}

async function formatEvent({ page, site, types, returning, visitCount = 1, timestamp, heading }, preferences, key, timezone) {
  const location = [...new Set([page.city, page.region, countryLabel(page.country)].filter(Boolean))]
    .map(value => display(value, 45)).join(', ') || 'Unknown';
  const info = page.intelligence || {};
  const dimensions = size => size?.width && size?.height ? `${size.width}×${size.height}` : 'Unknown';
  const versioned = (name, version) => [display(name, 32), display(version, 36)].join(' / ');
  const visits = returning && visitCount > 1 ? ` · ${visitCount >= 3 ? 'Frequent (' : ''}${count(visitCount)} visits${visitCount >= 3 ? ')' : ''}` : '';
  const campaign = [page.utmMedium, page.utmCampaign].filter(Boolean).map(value => display(value, 40)).join(' / ');
  const [session] = await Page.aggregate([
    { $match: { ...pageIdentity(page), enteredAt: { $lte: timestamp } } },
    { $group: { _id: null, entry: { $min: '$enteredAt' }, last: { $max: '$lastActivity' }, views: { $sum: 1 } } },
  ]).option({ maxTimeMS: 3000 }).catch(() => []);
  const lines = [
    heading || types.map(type => notices[type]).join(' · '),
    `${display(site.name, 70)} · Visitor ${display(page.visitorId, 8)}${returning === undefined ? '' : ` (${returning ? 'returning' : 'new'})`}${visits}`,
    `${location} · ${display(page.device, 24)}`,
    `Manufacturer — ${display(info.manufacturer, 32)} · Device name — ${display(info.commercialName, 45)}`,
    `Model identifier — ${display(info.model, 45)}`,
    `OS — ${versioned(page.os, info.osVersion)} · Browser — ${versioned(page.browser, info.browserVersion)}`,
    `Screen — ${dimensions(info.screen)} · Viewport — ${dimensions(info.viewport)} (CSS px)`,
    `Page — ${display(pageLabel(page, site, preferences, key), 185)}`,
    `Referrer — ${display(sourceDisplay(page), 80)}${page.sourceType ? ` (${display(page.sourceType, 16)})` : ''}`,
  ];
  if (campaign) lines.push(`Campaign — ${campaign}`);
  if (session?.entry && session.last) {
    const observed = Math.max(0, Math.min(+session.last, +timestamp) - +session.entry);
    lines.push(`Session — ${count(session.views)} page ${session.views === 1 ? 'view' : 'views'} · ${durationLabel(observed / 1000)} observed`);
    if (+session.entry !== +timestamp) lines.push(`Started — ${formatTime(session.entry, timezone)}`);
    if (types.includes('sessionEnded')) lines.push(`Last active — ${formatTime(session.last, timezone)}`);
  }
  lines.push(`${types.includes('sessionEnded') ? 'Ended' : 'Event'} — ${formatTime(timestamp, timezone)}`);
  return lines.join('\n');
}

async function pendingNotices(bot, now) {
  const preferences = bot.preferences;
  const connection = bot.connection;
  const muted = Boolean(bot.mutedUntil && new Date(bot.mutedUntil) > now);
  const siteCache = new Map();
  const visitorCache = new Map();
  const sessionCountCache = new Map();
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
  const sessionCount = page => {
    const id = `${page.website}:${page.visitorId}`;
    if (!sessionCountCache.has(id)) {
      sessionCountCache.set(id, Page.distinct('sessionId', { website: page.website, visitorId: page.visitorId }).then(list => list.length));
    }
    return sessionCountCache.get(id);
  };
  const isReturning = async page => (await firstPage(page))?.sessionId !== page.sessionId;
  const firstInSession = page => {
    const id = `${page.website}:${page.visitorId}:${page.sessionId}`;
    if (!sessionCache.has(id)) sessionCache.set(id, Page.findOne(pageIdentity(page)).sort(oldest).select('_id').lean().exec());
    return sessionCache.get(id);
  };

  const recent = { telegramQueue: connection, enteredAt: { $gte: add(now, -day), $lte: now } };
  const pages = await Page.find(recent).sort(oldest).limit(batchSize)
    .select('website visitorId sessionId url source sourceType intelligence utmSource utmMedium utmCampaign browser os device city region country enteredAt lastActivity').lean();
  const events = [];
  const sessionsToTrack = new Map();
  if (!muted) {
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
        if (types.length) {
          const visitCount = returning ? await sessionCount(page) : 1;
          return { page, site, types, returning, visitCount, timestamp: page.enteredAt };
        }
      }));
      events.push(...group.filter(Boolean));
    }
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
      .select('website visitorId sessionId url source sourceType intelligence utmSource utmMedium utmCampaign browser os device city region country lastActivity').lean();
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
    if (!muted) {
      const returning = await isReturning(page);
      const visitCount = returning ? await sessionCount(page) : 1;
      events.push({ page, site, types: ['sessionEnded'], returning, visitCount, timestamp: endedAt });
    }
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

async function formatBatch(events, preferences, key, timezone) {
  const details = await Promise.all(events.slice(0, individualLimit).map(event => formatEvent(event, preferences, key, timezone)));
  if (events.length > individualLimit) {
    const totals = {};
    for (const event of events) for (const type of event.types) totals[type] = (totals[type] || 0) + 1;
    details.unshift(`Traffic summary · ${count(events.length)} updates\n` +
      Object.entries(totals).map(([type, amount]) => `${notices[type]} × ${count(amount)}`).join(' · ') +
      `\nShowing ${individualLimit} updates. Open the dashboard for more.`);
  }
  return details.join('\n\n');
}

export function createTelegramWorker({ key, request, publicUrl, clock = () => new Date(), serverless = false, timezone: defaultTimezone = 'UTC' }) {
  let running;
  let timer;
  const activeLeaseDuration = serverless ? 15_000 : leaseDuration;

  function createSession(bot, filter, token) {
    const changes = {};
    const set = (field, value) => { bot[field] = value; changes[field] = value; };
    async function send(text, site, visitor) {
      // The lease (when used) and connection revision fence workers superseded by a reconnect.
      if (!await TelegramBot.exists({ ...filter, chatId: bot.chatId, verifiedAt: { $exists: true } })) return false;
      set('lastSentAt', clock());
      await request(token, 'sendMessage', {
        chat_id: bot.chatId, text,
        entities: [{ type: 'bold', offset: 0, length: text.split('\n', 1)[0].length }],
        link_preview_options: { is_disabled: true },
        reply_markup: buttons(publicUrl, site, visitor),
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
      const match = /^\/(start|stats|live|websites|top|today|referrers|mute|unmute|help)(?:@([\w]+))?(?:\s+(\S+))?\s*$/i.exec(message?.text || '');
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
          if (!await send(await commandText(command, match[3], bot, now, key, defaultTimezone))) return { aborted: true };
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
      const tz = safeTimezone(bot.preferences?.timezone, defaultTimezone);
      const firstVisitor = batch.events[0].page.visitorId;
      const visitor = site && batch.events.every(event => event.page.visitorId === firstVisitor) ? firstVisitor : undefined;
      const text = await formatBatch(batch.events, bot.preferences, key, tz);
      if (!await send(text, site, visitor)) return { aborted: true };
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

  async function notifyEngaged({ owner, site, page }) {
    const now = clock();
    const bot = await TelegramBot.findOne({
      owner,
      verifiedAt: { $exists: true },
      $or: [{ mutedUntil: { $exists: false } }, { mutedUntil: { $lte: now } }],
    }).select('+encryptedToken').lean();
    if (!bot) return false;
    const anyAlert = bot.preferences?.newVisitor || bot.preferences?.returningVisitor || bot.preferences?.pageView;
    if (!anyAlert) return false;
    let token;
    try {
      token = decryptToken(bot.encryptedToken, key, bot.connection);
    } catch {
      return false;
    }
    const tz = safeTimezone(bot.preferences?.timezone, defaultTimezone);
    const text = await formatEvent({
      page, site, types: [], timestamp: now, heading: 'Engaged visitor (1m+)',
    }, bot.preferences, key, tz);
    const elapsed = +clock() - +(bot.lastSentAt || 0);
    if (elapsed < minSendGap) await delay(minSendGap - elapsed);
    const { send } = createSession(bot, { _id: bot._id, connection: bot.connection }, token);
    const sent = await send(text, site, page.visitorId);
    if (sent) await TelegramBot.updateOne({ _id: bot._id, connection: bot.connection }, { $set: { lastSentAt: clock() } });
    return sent;
  }

  async function sendDailyDigests() {
    const now = clock();
    const bots = await TelegramBot.find({ verifiedAt: { $exists: true } }).select('+encryptedToken').lean();
    let delivered = 0;
    for (const bot of bots) {
      if (bot.mutedUntil && new Date(bot.mutedUntil) > now) continue;
      const tz = safeTimezone(bot.preferences?.timezone, defaultTimezone);
      const today = dayKey(now, tz);
      if (bot.lastDigestKey === today) continue;
      const sites = await Website.find({ owner: bot.owner, deleted: false }).sort({ name: 1 })
        .select('name origin enabled trackingId').lean();
      if (!sites.length) continue;
      let token;
      try {
        token = decryptToken(bot.encryptedToken, key, bot.connection);
      } catch {
        continue;
      }
      const midnight = startOfDay(now, tz);
      const heading = now.getUTCDay() === 0 ? `Weekly & daily digest · ${today}` : `Daily Observatory digest · ${today}`;
      const text = await digestSummary(sites, bot.preferences, key, midnight, now, tz, heading);
      const { send } = createSession(bot, { _id: bot._id, connection: bot.connection }, token);
      try {
        if (await send(text)) {
          await TelegramBot.updateOne({ _id: bot._id, connection: bot.connection }, {
            $set: { lastDigestKey: today, lastSentAt: clock() },
          });
          delivered++;
        }
      } catch {}
    }
    return delivered;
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
    notifyEngaged,
    sendDailyDigests,
    handleWebhookUpdate,
    start() { timer ||= setInterval(runOnce, 1000).unref(); },
    async stop() { clearInterval(timer); timer = undefined; await running; },
  };
}
