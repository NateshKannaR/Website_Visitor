import { createPlatform } from '../backend/server.js';

function resolvePublicUrl(env) {
  if (env.PUBLIC_URL) return env.PUBLIC_URL.replace(/\/+$/, '');
  const host = env.VERCEL_PROJECT_PRODUCTION_URL || env.VERCEL_URL;
  return host ? `https://${host}` : '';
}

function vercelOrigins(env) {
  return [env.VERCEL_URL, env.VERCEL_BRANCH_URL, env.VERCEL_PROJECT_PRODUCTION_URL]
    .filter(Boolean)
    .map(host => `https://${host}`);
}

export function vercelGeoLookup(_ip, req) {
  if (!req?.headers) return {};
  const decode = header => {
    const raw = req.headers[header];
    if (!raw || typeof raw !== 'string') return undefined;
    try { return decodeURIComponent(raw); } catch { return raw; }
  };
  return {
    country: decode('x-vercel-ip-country'),
    region: decode('x-vercel-ip-country-region'),
    city: decode('x-vercel-ip-city'),
  };
}

export function createVercelConfig(env = process.env) {
  const publicUrl = resolvePublicUrl(env);
  const missing = [];
  if (!env.MONGODB_URI) missing.push('MONGODB_URI');
  if (!env.JWT_SECRET || Buffer.byteLength(env.JWT_SECRET) < 32) missing.push('JWT_SECRET (>= 32 bytes)');
  if (!publicUrl) missing.push('PUBLIC_URL');
  if (missing.length) {
    const error = new Error(`Missing or invalid Vercel environment variables: ${missing.join(', ')}`);
    error.code = 'MISSING_CONFIG';
    throw error;
  }
  return {
    mongoUri: env.MONGODB_URI,
    secret: env.JWT_SECRET,
    publicUrl,
    allowedOrigins: vercelOrigins(env),
    registrationKey: env.REGISTRATION_KEY || undefined,
    retentionDays: env.RETENTION_DAYS ? Number(env.RETENTION_DAYS) : 90,
    trustProxy: env.TRUST_PROXY_HOPS === undefined || env.TRUST_PROXY_HOPS === '' ? 1 : Number(env.TRUST_PROXY_HOPS),
    telegramKey: env.TELEGRAM_ENCRYPTION_KEY || undefined,
    telegramTimezone: env.TELEGRAM_TIMEZONE || 'Asia/Kolkata',
    cronSecret: env.CRON_SECRET || '',
    geoLookup: vercelGeoLookup,
    serverless: true,
  };
}

function getPlatform() {
  if (!globalThis.__observatoryPlatformPromise) {
    globalThis.__observatoryPlatformPromise = Promise.resolve()
      .then(() => createPlatform(createVercelConfig(process.env)))
      .catch(error => {
        globalThis.__observatoryPlatformPromise = null;
        throw error;
      });
  }
  return globalThis.__observatoryPlatformPromise;
}

export default async function handler(req, res) {
  try {
    if (req.readableEnded && req.body !== undefined && req._body === undefined) {
      req._body = true;
    }
    const { app } = await getPlatform();
    return app(req, res);
  } catch (error) {
    console.error('Vercel handler failed:', error.message);
    return res.status(503).json({
      error: error.code === 'MISSING_CONFIG' ? error.message : 'Service is temporarily unavailable.',
    });
  }
}
