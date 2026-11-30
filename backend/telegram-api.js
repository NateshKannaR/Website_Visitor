import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export class TelegramError extends Error {
  constructor(code, retryAfter) {
    super('Telegram Bot API request failed');
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export async function telegramRequest(token, method, payload = {}) {
  let response;
  let data;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(8000), redirect: 'error',
    });
    data = await response.json();
  } catch {
    throw new TelegramError(response?.status || 503);
  }
  if (!response.ok || !data.ok) {
    throw new TelegramError(data.error_code || response.status, data.parameters?.retry_after);
  }
  return data.result;
}

export function parseEncryptionKey(value) {
  if (typeof value !== 'string' || !/^[a-f\d]{64}$/i.test(value)) {
    throw new Error('TELEGRAM_ENCRYPTION_KEY must be a 32-byte hex key');
  }
  return Buffer.from(value, 'hex');
}

export function encryptToken(token, key, connection) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(connection));
  const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
}

export function decryptToken(value, key, connection) {
  const raw = Buffer.from(value, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(connection));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}

export function hashPairing(code) {
  return createHash('sha256').update(code).digest('hex');
}

export function matchesPairing(code, expected) {
  if (!/^[\w-]{32}$/.test(code || '') || !expected) return false;
  return timingSafeEqual(Buffer.from(hashPairing(code), 'hex'), Buffer.from(expected, 'hex'));
}

export function telegramStatus(error) {
  if (error.code === 401) return 'Telegram rejected the bot token. Reconnect with a current token.';
  if (error.code === 403) return 'Telegram cannot reach the chat. Check that the bot is unblocked.';
  if (error.code === 409) return 'Telegram updates are in use by another process or webhook.';
  if (error.code === 429) return 'Telegram rate limit reached. The worker will retry.';
  return 'Telegram could not complete a request. The worker will retry.';
}
