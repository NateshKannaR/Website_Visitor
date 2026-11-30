import { randomBytes, randomUUID } from 'node:crypto';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { TelegramBot } from '../database/models.js';
import { encryptToken, hashPairing, telegramStatus } from './telegram-api.js';

const defaultPreferences = {
  newVisitor: true, pageView: false, returningVisitor: true, sessionEnded: false, publicPaths: [],
};

const preferences = z.object({
  newVisitor: z.boolean(), pageView: z.boolean(), returningVisitor: z.boolean(), sessionEnded: z.boolean(),
  publicPaths: z.array(z.string().trim().max(200).regex(/^\/(?!\/)[\w./%~-]*$/)
    .refine(path => new URL(path, 'https://example.test').pathname === path)).max(30),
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
  preferences: bot.preferences, error: bot.noticeError || bot.pollError || '',
});

export function mountTelegram(app, owner, { key, request }) {
  const edits = rateLimit({ windowMs: 60_000, limit: 15, standardHeaders: 'draft-8', legacyHeaders: false });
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
    let identity;
    try {
      identity = await request(token, 'getMe');
      if (!identity?.is_bot || !Number.isSafeInteger(identity.id) || !/^[\w]{5,32}$/.test(identity.username || '')) {
        return res.status(422).json({ error: 'Telegram did not return a valid bot.' });
      }
      const webhook = await request(token, 'getWebhookInfo');
      if (webhook?.url) return res.status(409).json({ error: 'This bot has a webhook. Use a dedicated bot or remove its existing webhook.' });
    } catch (error) {
      return res.status(error.code === 401 ? 422 : 502).json({ error: telegramStatus(error) });
    }
    const connection = randomUUID();
    const { code, pairingHash, pairingExpiresAt } = pairing();
    try {
      const bot = await TelegramBot.findOneAndUpdate({ owner: req.owner }, {
        $set: {
          botId: String(identity.id), username: identity.username, chatId, connection,
          encryptedToken: encryptToken(token, key, connection), pairingHash, pairingExpiresAt,
          nextUpdate: 0, runAt: new Date(), pollAt: new Date(), noticeAt: new Date(), pollFailures: 0, noticeFailures: 0,
        },
        $setOnInsert: { preferences: defaultPreferences },
        $unset: { verifiedAt: 1, pollError: 1, noticeError: 1, lastSentAt: 1, lease: 1 },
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
    const bot = await TelegramBot.findOneAndUpdate({ owner: req.owner }, {
      $set: { preferences: { ...parsed.data, publicPaths: [...new Set(parsed.data.publicPaths)] } },
    }, { returnDocument: 'after' }).lean();
    if (!bot) return res.status(404).json({ error: 'Connect a bot first.' });
    res.json({ bot: present(bot) });
  });
  app.delete('/api/telegram', async (req, res) => {
    await TelegramBot.deleteOne({ owner: req.owner });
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
