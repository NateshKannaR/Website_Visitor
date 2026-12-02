import express from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import mongoose from 'mongoose';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { Server } from 'socket.io';
import { deviceInput, identifyDevice } from './device-intelligence.js';
import { Admin, Website, Page, VisitorAddress, TelegramBot, TelegramSession } from '../database/models.js';
import { analytics, live, SESSION_MS } from './analytics.js';
import { parseEncryptionKey, telegramRequest } from './telegram-api.js';
import { mountTelegram, notificationConnection } from './telegram-routes.js';
import { createTelegramWorker } from './telegram-worker.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const cookie = 'observatory_session';
const sessionSeconds = 8 * 3600;
const credentials = z.object({ email: z.email().max(254).transform(value => value.toLowerCase()), password: z.string().min(12).refine(value => Buffer.byteLength(value) <= 72), invite: z.string().max(512).optional() });
const utmInput = z.object({
  source: z.string().max(64).optional(),
  medium: z.string().max(64).optional(),
  campaign: z.string().max(64).optional(),
}).optional();
const trackEvent = z.object({
  type: z.enum(['page', 'heartbeat']), websiteId: z.uuid(), visitorId: z.uuid(), sessionId: z.uuid(), viewId: z.uuid(),
  url: z.string().max(2048).optional(), title: z.string().max(250).optional(), referrer: z.string().max(2048).optional(),
  utm: utmInput, deviceInfo: z.unknown().optional(),
});
const fail = (res, status, message) => res.status(status).json({ error: message });
const cleanTag = value => typeof value === 'string' ? value.replace(/[^\w .:/+-]/g, '').trim().slice(0, 64) : '';

function httpUrl(value) {
  try {
    const url = new URL(value);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url;
  } catch {}
  return null;
}

function cleanPath(path) {
  return path.split('/').map(part => {
    let decoded;
    try { decoded = decodeURIComponent(part); } catch { return '[redacted]'; }
    return /@|\d{6,}|[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}/i.test(decoded) ||
      decoded.length > 80 ? '[redacted]' : part;
  }).join('/');
}

export async function createPlatform(config) {
  const {
    mongoUri, secret, publicUrl, registrationKey, retentionDays = 90,
    trustProxy = 0, geoLookup, serverless = false, allowedOrigins = [],
    telegramTimezone = 'UTC', cronSecret = '',
  } = config;
  if (!mongoUri || !secret || Buffer.byteLength(secret) < 32 || !httpUrl(publicUrl) ||
      new URL(publicUrl).origin !== publicUrl || !Number.isInteger(retentionDays) || retentionDays < 1 ||
      !Number.isInteger(trustProxy) || trustProxy < 0) throw new Error('Invalid platform configuration');
  const dashboardOrigins = new Set([publicUrl]);
  for (const candidate of allowedOrigins) {
    const parsed = httpUrl(candidate);
    if (parsed && parsed.origin === candidate) dashboardOrigins.add(parsed.origin);
  }
  const telegram = {
    key: config.telegramKey ? parseEncryptionKey(config.telegramKey) : null,
    request: config.telegramRequest || telegramRequest,
  };
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 8000 });
  await Promise.all([Admin.init(), Website.init(), Page.init(), VisitorAddress.init()]);

  const app = express();
  if (trustProxy) app.set('trust proxy', trustProxy);
  app.disable('x-powered-by');
  const server = createServer(app);
  let telegramWorker;
  if (telegram.key) {
    await Promise.all([TelegramBot.init(), TelegramSession.init()]);
    telegramWorker = createTelegramWorker({ ...telegram, publicUrl, clock: config.telegramClock, serverless, timezone: telegramTimezone });
    if (!serverless && config.startTelegramWorker !== false) server.once('listening', () => telegramWorker.start());
    server.once('close', () => { void telegramWorker.stop(); });
  }
  const io = serverless ? null : new Server(server, { serveClient: false, allowRequest: (req, callback) =>
    callback(null, !req.headers.origin || dashboardOrigins.has(req.headers.origin)),
  });
  const cookieOptions = { httpOnly: true, sameSite: 'strict', secure: publicUrl.startsWith('https:'), path: '/' };
  const tokenOptions = { algorithms: ['HS256'], issuer: 'observatory', audience: 'dashboard' };
  const room = site => `website:${site._id}`;
  const dummyHash = await bcrypt.hash(randomUUID(), 12);
  function identify(req) {
    const token = (req.headers.cookie || '').split(';').map(value => value.trim()).find(value => value.startsWith(cookie + '='))?.slice(cookie.length + 1);
    return jwt.verify(token, secret, tokenOptions);
  }
  const owner = (req, res, next) => {
    try { req.owner = identify(req).sub; } catch { return fail(res, 401, 'Sign in to continue.'); }
    next();
  };

  app.use(helmet({
    crossOriginResourcePolicy: { policy: 'same-origin' },
    contentSecurityPolicy: { directives: { 'upgrade-insecure-requests': publicUrl.startsWith('https:') ? [] : null } },
    strictTransportSecurity: publicUrl.startsWith('https:') ? undefined : false,
  }));
  app.get('/healthz', (_req, res) => res.status(mongoose.connection.readyState === 1 ? 200 : 503).json({ ready: mongoose.connection.readyState === 1 }));
  app.get('/tracker.js', (_req, res) => {
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
    res.sendFile(resolve(root, 'tracker/tracker.js'), { maxAge: '5m' });
  });
  app.use('/api', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  const ingestLimit = rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: 'draft-8', legacyHeaders: false });
  app.use('/api/track', (req, res, next) => {
    const origin = req.get('origin');
    if (!origin || httpUrl(origin)?.origin !== origin) return fail(res, 403, 'A valid origin is required.');
    res.vary('Origin').set({
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'POST',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '600',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    });
    next();
  });
  app.options('/api/track', (_req, res) => res.sendStatus(204));
  app.post('/api/track', ingestLimit, express.json({ limit: '5kb' }), async (req, res) => {
    if (req.get('sec-gpc') === '1' || req.get('dnt') === '1') return res.sendStatus(204);
    const parsed = trackEvent.safeParse(req.body);
    if (!parsed.success) return fail(res, 400, 'Invalid tracking event.');
    const { type, websiteId, viewId, visitorId, sessionId, url: rawUrl, title, referrer, utm } = parsed.data;
    const site = await Website.findOne({ trackingId: websiteId, origin: req.get('origin'), enabled: true, deleted: false }).lean();
    if (!site) return fail(res, 403, 'Tracking is unavailable for this origin.');
    const now = new Date();
    const filter = { website: site._id, viewId };
    if (type === 'heartbeat') {
      const updated = await Page.updateOne({
        ...filter, visitorId, sessionId, lastActivity: { $gte: new Date(+now - SESSION_MS), $lte: new Date(+now - 8000) },
      }, { $max: { lastActivity: now } });
      if (updated.modifiedCount) {
        io?.to(room(site)).emit('activity', { type, trackingId: websiteId });
        if (telegramWorker) {
          const earliest = await Page.findOne({ website: site._id, visitorId, sessionId })
            .sort({ enteredAt: 1, _id: 1 }).select('_id enteredAt engagedSent').lean();
          if (earliest && !earliest.engagedSent && +now - +earliest.enteredAt >= 60_000) {
            const flipped = await Page.findOneAndUpdate(
              { _id: earliest._id, engagedSent: { $ne: true } },
              { $set: { engagedSent: true } },
            ).lean();
            if (flipped) {
              const current = await Page.findOne({ ...filter, visitorId, sessionId }).lean();
              await telegramWorker.notifyEngaged({
                owner: site.owner,
                site,
                page: current || flipped,
              }).catch(() => {});
            }
          }
        }
      }
      return res.sendStatus(204);
    }
    const url = httpUrl(rawUrl);
    if (!url || url.origin !== site.origin) return fail(res, 400, 'The page origin must match the website.');
    const userAgent = req.get('user-agent') || '';
    if (/\bbot\b|crawler|spider|headlesschrome|previewbot/i.test(userAgent)) return res.sendStatus(204);
    const hints = deviceInput.safeParse(parsed.data.deviceInfo);
    const device = identifyDevice(userAgent, hints.data);
    const source = httpUrl(referrer);
    const utmSource = cleanTag(utm?.source);
    const utmMedium = cleanTag(utm?.medium);
    const utmCampaign = cleanTag(utm?.campaign);
    const external = source && source.origin !== site.origin;
    const sourceType = utmSource || utmMedium || utmCampaign ? 'Campaign' :
      external ? 'Referral' : source ? 'Internal' : 'Direct';
    const geo = geoLookup?.(req.ip, req) || {};
    const record = {
      ...filter, visitorId, sessionId,
      url: url.origin + cleanPath(url.pathname),
      title: (title || '').replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[redacted]'),
      source: utmSource || (external ? source.hostname : 'Direct'), sourceType,
      ...(utmSource ? { utmSource } : {}),
      ...(utmMedium ? { utmMedium } : {}),
      ...(utmCampaign ? { utmCampaign } : {}),
      ...device,
      country: geo.country, region: geo.region, city: geo.city,
      enteredAt: now, lastActivity: now, expiresAt: new Date(+now + retentionDays * 86_400_000),
    };
    if (telegram.key) {
      const connection = await notificationConnection(site.owner);
      if (connection) record.telegramQueue = connection;
    }
    let inserted;
    try {
      inserted = await Page.updateOne(filter, { $setOnInsert: record }, { upsert: true });
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
    if (inserted?.upsertedCount) {
      if (site.ipCollectionKey) {
        const observed = req.ip?.split('%')[0];
        const mapped = observed?.toLowerCase().startsWith('::ffff:') && observed.slice(7);
        const address = isIP(mapped || '') === 4 ? mapped : observed;
        if (isIP(address || '')) {
          await VisitorAddress.create({
            _id: inserted.upsertedId,
            collectionKey: site.ipCollectionKey,
            address,
            expiresAt: new Date(+now + 3_600_000),
          }).catch(() => console.error('Visitor address could not be stored.'));
        }
      }
      io?.to(room(site)).emit('activity', { type, trackingId: websiteId });
      if (serverless && telegramWorker && record.telegramQueue) {
        await telegramWorker.deliverBot(site.owner).catch(() => {});
      }
    }
    res.sendStatus(204);
  });

  app.use('/api', express.json({ limit: '8kb' }), (req, res, next) => {
    if (req.get('origin') && !dashboardOrigins.has(req.get('origin'))) return fail(res, 403, 'Invalid dashboard origin.');
    next();
  });
  app.get('/api/auth/config', (_req, res) => res.json({ registration: Boolean(registrationKey) }));
  const authLimit = rateLimit({ windowMs: 15 * 60_000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false });
  function signIn(res, user) {
    const token = jwt.sign({}, secret, { subject: String(user._id), issuer: tokenOptions.issuer, audience: tokenOptions.audience, expiresIn: sessionSeconds });
    return res.cookie(cookie, token, { ...cookieOptions, maxAge: sessionSeconds * 1000 }).json({ email: user.email, realtime: !serverless });
  }
  app.post('/api/auth/register', authLimit, async (req, res) => {
    const parsed = credentials.safeParse(req.body);
    if (!parsed.success) return fail(res, 400, 'Enter a valid email and a password of 12–72 bytes.');
    const { email, password, invite } = parsed.data;
    const digest = value => createHash('sha256').update(value).digest();
    if (!registrationKey || !invite || !timingSafeEqual(digest(invite), digest(registrationKey))) return fail(res, 403, 'Registration requires a valid invite key.');
    try {
      return signIn(res, await Admin.create({ email, passwordHash: await bcrypt.hash(password, 12) }));
    } catch (error) {
      if (error.code === 11000) return fail(res, 409, 'Account could not be created with that email.');
      throw error;
    }
  });
  app.post('/api/auth/login', authLimit, async (req, res) => {
    const parsed = credentials.safeParse(req.body);
    if (!parsed.success) return fail(res, 400, 'Enter a valid email and password.');
    const { email, password } = parsed.data;
    const user = await Admin.findOne({ email }).select('+passwordHash');
    const valid = await bcrypt.compare(password, user?.passwordHash || dummyHash);
    if (!user || !valid) return fail(res, 401, 'Invalid email or password.');
    return signIn(res, user);
  });
  app.post('/api/auth/logout', (_req, res) => res.clearCookie(cookie, cookieOptions).sendStatus(204));
  app.get('/api/auth/me', owner, async (req, res) => {
    const user = await Admin.findById(req.owner).lean();
    return user ? res.json({ email: user.email, realtime: !serverless }) : fail(res, 401, 'Sign in to continue.');
  });

  mountTelegram(app, owner, { ...telegram, publicUrl, webhook: serverless, worker: telegramWorker, cronSecret, defaultTimezone: telegramTimezone });

  app.use('/api/websites', owner);
  app.get('/api/websites', async (req, res) => {
    const sites = await Website.find({ owner: req.owner, deleted: false }).sort({ createdAt: -1 }).select('-owner -__v -deleted').lean();
    const withStatus = await Promise.all(sites.map(async ({ ipCollectionKey, ...site }) => {
      const latest = await Page.findOne({ website: site._id }).sort({ lastActivity: -1 })
        .select('lastActivity -_id').lean();
      return { ...site, collectIp: Boolean(ipCollectionKey), lastSeen: latest?.lastActivity ?? null };
    }));
    res.json(withStatus);
  });
  app.post('/api/websites', async (req, res) => {
    const parsed = z.object({ name: z.string().trim().min(1).max(80), domain: z.string().trim().min(1).max(300) }).safeParse(req.body);
    if (!parsed.success) return fail(res, 400, 'Enter a website name and domain.');
    const { name, domain } = parsed.data;
    const url = httpUrl(domain.includes('://') ? domain : 'https://' + domain);
    if (!url || url.pathname !== '/' || url.search || url.hash || url.hostname.includes('*')) return fail(res, 400, 'Enter an exact website origin, without a path.');
    try {
      const site = await Website.create({ owner: req.owner, name, origin: url.origin, trackingId: randomUUID() });
      res.status(201).json({ _id: site._id, name, origin: site.origin, trackingId: site.trackingId, enabled: true, collectIp: false });
    } catch (error) {
      if (error.code === 11000) return fail(res, 409, 'This website is already connected.');
      throw error;
    }
  });
  app.param('trackingId', async (req, res, next, id) => {
    if (!z.uuid().safeParse(id).success) return fail(res, 404, 'Website not found.');
    req.site = await Website.findOne({ owner: req.owner, trackingId: id, deleted: false }).lean();
    if (!req.site) return fail(res, 404, 'Website not found.');
    next();
  });
  app.patch('/api/websites/:trackingId', async (req, res) => {
    const parsed = z.object({ enabled: z.boolean().optional(), collectIp: z.boolean().optional() })
      .refine(settings => settings.enabled !== undefined || settings.collectIp !== undefined)
      .safeParse(req.body);
    if (!parsed.success) return fail(res, 400, 'Provide a tracking or IP collection setting.');
    const { enabled, collectIp } = parsed.data;
    const settings = {};
    if (enabled !== undefined) settings.enabled = enabled;
    if (collectIp !== undefined) {
      settings.ipCollectionKey = collectIp ? { $ifNull: ['$ipCollectionKey', randomUUID()] } : '$$REMOVE';
    }
    const updated = await Website.updateOne({ _id: req.site._id, deleted: false }, [{ $set: settings }], { updatePipeline: true });
    if (!updated.matchedCount) return fail(res, 404, 'Website not found.');
    io?.to(room(req.site)).emit('website:changed');
    res.json(parsed.data);
  });
  app.delete('/api/websites/:trackingId', async (req, res) => {
    await Website.updateOne({ _id: req.site._id }, { $set: { deleted: true, enabled: false } });
    io?.to(room(req.site)).emit('website:changed');
    io?.in(room(req.site)).socketsLeave(room(req.site));
    res.sendStatus(204);
  });
  app.get('/api/websites/:trackingId/live', async (req, res) => res.json(await live(req.site, { summary: req.query.summary === 'true' })));
  app.get('/api/websites/:trackingId/analytics', async (req, res) => {
    const input = z.object({
      from: z.iso.datetime().optional(), to: z.iso.datetime().optional(),
      unit: z.enum(['hour', 'day', 'week', 'month']).default('day'),
      compare: z.enum(['true', 'false']).optional(),
    }).safeParse(req.query);
    if (!input.success) return fail(res, 400, 'Invalid date range or interval.');
    const to = input.data.to ? new Date(input.data.to) : new Date();
    const from = input.data.from ? new Date(input.data.from) : new Date(+to - 7 * 86_400_000);
    const span = +to - +from;
    if (span <= 0 || span > 366 * 86_400_000 || (input.data.unit === 'hour' && span > 31 * 86_400_000)) return fail(res, 400, 'Choose a supported date range.');
    res.json(await analytics(req.site, from, to, input.data.unit, input.data.compare === 'true'));
  });
  app.get('/api/websites/:trackingId/pageviews', async (req, res) => {
    const rows = await Page.find({ website: req.site._id }).sort({ enteredAt: -1 }).limit(100)
      .select('url title source visitorId sessionId enteredAt lastActivity -_id').lean();
    res.json(rows);
  });

  if (io) {
    io.use((socket, next) => {
      try {
        const claims = identify(socket.request);
        socket.data.owner = claims.sub;
        socket.data.expiry = claims.exp;
        next();
      } catch { next(new Error('Authentication required')); }
    });
    io.on('connection', socket => {
      const expiry = setTimeout(() => socket.disconnect(true), Math.max(0, socket.data.expiry * 1000 - Date.now()));
      socket.on('disconnect', () => clearTimeout(expiry));
      socket.on('website:subscribe', async (id, ack) => {
        if (typeof ack !== 'function') return;
        try {
          if (!z.uuid().safeParse(id).success) return ack({ ok: false });
          const site = await Website.findOne({ trackingId: id, owner: socket.data.owner, deleted: false }).lean();
          if (!site) return ack({ ok: false });
          for (const joined of socket.rooms) if (joined.startsWith('website:')) await socket.leave(joined);
          await socket.join(room(site));
          ack({ ok: true });
        } catch { ack({ ok: false }); }
      });
    });
  }

  app.use('/api', (_req, res) => fail(res, 404, 'API route not found.'));
  if (!serverless) {
    app.use(express.static(resolve(root, 'frontend/dist')));
    app.get(/.*/, (_req, res) => res.sendFile(resolve(root, 'frontend/dist/index.html')));
  }
  app.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.type === 'entity.too.large') return fail(res, 413, 'Request is too large.');
    if (error.type === 'entity.parse.failed') return fail(res, 400, 'Invalid JSON.');
    console.error('Request failed', error.name, error.code || '');
    return fail(res, 500, 'An internal error occurred.');
  });
  return { app, server, io, telegramWorker };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    let geoLookup;
    if (process.env.GEOIP_DB) {
      const { default: maxmind } = await import('maxmind');
      const reader = await maxmind.open(process.env.GEOIP_DB);
      geoLookup = ip => {
        const result = reader.get(ip.replace(/^::ffff:/, ''));
        return { country: result?.country?.names.en, region: result?.subdivisions?.[0]?.names.en, city: result?.city?.names.en };
      };
    }
    const { server, io, telegramWorker } = await createPlatform({
      mongoUri: process.env.MONGODB_URI, secret: process.env.JWT_SECRET,
      publicUrl: process.env.PUBLIC_URL, registrationKey: process.env.REGISTRATION_KEY,
      retentionDays: Number(process.env.RETENTION_DAYS || 90),
      trustProxy: Number(process.env.TRUST_PROXY_HOPS || 0), geoLookup,
      telegramKey: process.env.TELEGRAM_ENCRYPTION_KEY,
      telegramTimezone: process.env.TELEGRAM_TIMEZONE || 'UTC',
      cronSecret: process.env.CRON_SECRET || '',
    });
    server.listen(Number(process.env.PORT || 3000), process.env.HOST || '127.0.0.1', () => console.log('Observatory is listening.'));
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
      io.close(async () => { await telegramWorker?.stop(); await mongoose.disconnect(); process.exit(0); });
    });
  } catch (error) {
    console.error('Startup failed:', error.message);
    process.exit(1);
  }
}
