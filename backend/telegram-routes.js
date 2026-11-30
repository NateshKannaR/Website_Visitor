import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { TelegramBot } from '../database/models.js';
import { decryptToken, encryptToken, hashPairing, telegramStatus } from './telegram-api.js';

export const webhookSecret = (key, connection) =>
  createHmac('sha256', key).update('webhook:' + connection).digest('hex');

const defaultPreferences = {
  newVisitor: true, pageView: false, returningVisitor: true, sessionEnded: false, publicPaths: [],
};

const validTimezone = tz => {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

const preferences = z.object({
  newVisitor: z.boolean(), pageView: z.boolean(), returningVisitor: z.boolean(), sessionEnded: z.boolean(),
  publicPaths: z.array(z.string().trim().max(200).regex(/^\/(?!\/)[\w./%~-]*$/)
    .refine(path => new URL(path, 'https://example.test').pathname === path)).max(30),
  timezone: z.string().trim().min(1).max(64).refine(validTimezone).optional(),
});
const configuration = z.object({
  token: z.string().trim().regex(/^\d{5,16}:[A-Za-z0-9_-]{30,80}$/),
  chatId: z.string().trim().refine(value => !value || (/^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value)))).default(''),
});
const pairing = () => {
  const code = randomBytes(24).toString('base64url');
  const pairingExpiresAt = new Date(Date.now() + 15 * 60_000);
  return { code, pairingHash: hashPairing(code), pairingExpiresAt };
};
const present = bot => bot && ({
  username: bot.username, chatId: bot.chatId ?? '', verified: Boolean(bot.verifiedAt),
  pairingExpiresAt: bot.verifiedAt ? null : bot.pairingExpiresAt,
  mutedUntil: bot.mutedUntil && new Date(bot.mutedUntil) > new Date() ? bot.mutedUntil : null,
  preferences: bot.preferences, error: bot.noticeError || bot.pollError || '',
});

function matchesSecret(provided, expected) {
  if (!provided || !expected) return false;
  const providedBuf = Buffer.from(provided);
  const expectedBuf = Buffer.from(expected);
  return providedBuf.length === expectedBuf.length && timingSafeEqual(providedBuf, expectedBuf);
}

export function mountTelegram(app, owner, { key, request, publicUrl = '', webhook = false, worker, cronSecret = '', defaultTimezone = 'UTC' }) {
  const edits = rateLimit({ windowMs: 60_000, limit: 15, standardHeaders: 'draft-8', legacyHeaders: false });
  const webhookLimit = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: 'draft-8', legacyHeaders: false });
  const useWebhook = Boolean(key && webhook && publicUrl.startsWith('https:') && worker);

  app.get('/api/cron/digest', async (req, res) => {
    if (!key || !worker) return res.status(503).json({ error: 'Telegram is disabled on this server.' });
    if (!cronSecret) return res.status(503).json({ error: 'CRON_SECRET is not configured.' });
    const header = req.get('authorization') || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!matchesSecret(token, cronSecret)) return res.sendStatus(401);
    const sent = await worker.sendDailyDigests();
    return res.json({ ok: true, sent });
  });

  app.post('/api/telegram/webhook/:connection', webhookLimit, async (req, res) => {
    if (!useWebhook) return res.sendStatus(404);
    const { connection } = req.params;
    if (!z.uuid().safeParse(connection).success) return res.sendStatus(404);
    if (!matchesSecret(req.get('x-telegram-bot-api-secret-token') || '', webhookSecret(key, connection))) {
      return res.sendStatus(401);
    }
    if (req.body && typeof req.body === 'object') {
      await worker.handleWebhookUpdate(connection, req.body);
    }
    return res.json({ ok: true });
  });

  app.use('/api/telegram', owner);
  app.get('/api/telegram', async (req, res) => {
    res.json({ available: Boolean(key), bot: key ? present(await TelegramBot.findOne({ owner: req.owner }).lean()) : null });
  });
  app.use('/api/telegram', edits, (_req, res, next) => {
    if (!key) return res.status(503).json({ error: 'Telegram is disabled on this server.' });
    next();
  });
  app.put('/api/telegram', async (req, res) => {
    const parsed = configuration.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Enter a bot token and, optionally, a numeric private chat ID.' });
    const { token, chatId } = parsed.data;
    const connection = randomUUID();
    let identity;
    try {
      identity = await request(token, 'getMe');
      if (!identity?.is_bot || !Number.isSafeInteger(identity.id) || !/^[\w]{5,32}$/.test(identity.username || '')) {
        return res.status(422).json({ error: 'Telegram did not return a valid bot.' });
      }
      if (await TelegramBot.exists({ botId: String(identity.id), owner: { $ne: req.owner } })) {
        return res.status(409).json({ error: 'This bot is already connected to an admin account.' });
      }
      if (useWebhook) {
        await request(token, 'setWebhook', {
          url: `${publicUrl}/api/telegram/webhook/${connection}`,
          secret_token: webhookSecret(key, connection),
          allowed_updates: ['message'],
        });
      } else {
        const info = await request(token, 'getWebhookInfo');
        if (info?.url) return res.status(409).json({ error: 'This bot has a webhook. Use a dedicated bot or remove its existing webhook.' });
      }
    } catch (error) {
      return res.status(error.code === 401 ? 422 : 502).json({ error: telegramStatus(error) });
    }
    const { code, pairingHash, pairingExpiresAt } = pairing();
    try {
      const bot = await TelegramBot.findOneAndUpdate({ owner: req.owner }, {
        $set: {
          botId: String(identity.id), username: identity.username, chatId, connection,
          encryptedToken: encryptToken(token, key, connection), pairingHash, pairingExpiresAt,
          nextUpdate: 0, runAt: new Date(), pollAt: new Date(), noticeAt: new Date(), pollFailures: 0, noticeFailures: 0,
        },
        $setOnInsert: { preferences: { ...defaultPreferences, timezone: defaultTimezone } },
        $unset: { verifiedAt: 1, pollError: 1, noticeError: 1, lastSentAt: 1, lease: 1, mutedUntil: 1 },
      }, { upsert: true, returnDocument: 'after' }).lean();
      res.json({ bot: present(bot), pairingLink: `https://t.me/${bot.username}?start=${code}` });
    } catch (error) {
      if (error.code !== 11000) throw error;
      res.status(409).json({ error: 'This bot is already connected to an admin account.' });
    }
  });
  app.post('/api/telegram/pairing', async (req, res) => {
    const { code, pairingHash, pairingExpiresAt } = pairing();
    const bot = await TelegramBot.findOneAndUpdate({ owner: req.owner, verifiedAt: { $exists: false } }, {
      $set: { pairingHash, pairingExpiresAt },
    }, { returnDocument: 'after' }).lean();
    if (!bot) return res.status(409).json({ error: 'There is no pending bot connection.' });
    res.json({ bot: present(bot), pairingLink: `https://t.me/${bot.username}?start=${code}` });
  });
  app.patch('/api/telegram/preferences', async (req, res) => {
    const parsed = preferences.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Choose notification types and enter up to 30 exact public paths, one per line.' });
    const nextPrefs = {
      newVisitor: parsed.data.newVisitor,
      pageView: parsed.data.pageView,
      returningVisitor: parsed.data.returningVisitor,
      sessionEnded: parsed.data.sessionEnded,
      publicPaths: [...new Set(parsed.data.publicPaths)],
    };
    const update = Object.fromEntries(Object.entries(nextPrefs).map(([field, value]) => [`preferences.${field}`, value]));
    if (parsed.data.timezone) update['preferences.timezone'] = parsed.data.timezone;
    const bot = await TelegramBot.findOneAndUpdate({ owner: req.owner }, { $set: update }, { returnDocument: 'after' }).lean();
    if (!bot) return res.status(404).json({ error: 'Connect a bot first.' });
    res.json({ bot: present(bot) });
  });
  app.delete('/api/telegram', async (req, res) => {
    const existing = useWebhook
      ? await TelegramBot.findOneAndDelete({ owner: req.owner }).select('+encryptedToken connection').lean()
      : await TelegramBot.deleteOne({ owner: req.owner });
    if (useWebhook && existing?.encryptedToken) {
      try {
        await request(decryptToken(existing.encryptedToken, key, existing.connection), 'deleteWebhook');
      } catch {}
    }
    res.sendStatus(204);
  });
}

export async function notificationConnection(owner) {
  const bot = await TelegramBot.findOne({ owner, verifiedAt: { $exists: true }, $or: [
    { 'preferences.newVisitor': true }, { 'preferences.pageView': true },
    { 'preferences.returningVisitor': true }, { 'preferences.sessionEnded': true },
  ] }).select('connection -_id').lean();
  return bot?.connection;
}
