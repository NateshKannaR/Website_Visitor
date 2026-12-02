import mongoose from 'mongoose';

const { Schema, model } = mongoose;
export const Admin = model('Admin', new Schema({
  email: { type: String, unique: true, required: true },
  passwordHash: { type: String, required: true, select: false },
}, { timestamps: true }));

const website = new Schema({
  owner: { type: Schema.Types.ObjectId, required: true },
  name: String,
  origin: String,
  trackingId: { type: String, unique: true, required: true },
  enabled: { type: Boolean, default: true },
  ipCollectionKey: String,
  deleted: { type: Boolean, default: false },
}, { timestamps: true });
website.index({ owner: 1, deleted: 1 });
website.index({ owner: 1, origin: 1 }, { unique: true, partialFilterExpression: { deleted: false } });
export const Website = model('Website', website);

const page = new Schema({
  website: { type: Schema.Types.ObjectId, required: true },
  viewId: String,
  visitorId: String,
  sessionId: String,
  url: String,
  title: String,
  source: String,
  sourceType: String,
  utmSource: String,
  utmMedium: String,
  utmCampaign: String,
  browser: String,
  os: String,
  device: String,
  intelligence: {
    manufacturer: String,
    model: String,
    commercialName: String,
    osVersion: String,
    browserVersion: String,
    screen: { width: Number, height: Number },
    viewport: { width: Number, height: Number },
  },
  country: String,
  region: String,
  city: String,
  enteredAt: Date,
  lastActivity: Date,
  engagedSent: Boolean,
  telegramQueue: String,
  expiresAt: Date,
});
page.index({ website: 1, viewId: 1 }, { unique: true });
page.index({ website: 1, enteredAt: -1 });
page.index({ website: 1, lastActivity: -1 });
page.index({ website: 1, visitorId: 1, enteredAt: 1 });
page.index({ website: 1, visitorId: 1, sessionId: 1, enteredAt: 1 });
page.index({ website: 1, visitorId: 1, sessionId: 1, lastActivity: -1 });
page.index({ website: 1, utmSource: 1, enteredAt: -1 }, { partialFilterExpression: { utmSource: { $exists: true } } });
page.index({ telegramQueue: 1, enteredAt: 1 }, { partialFilterExpression: { telegramQueue: { $exists: true } } });
page.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const Page = model('Page', page);

const visitorAddress = new Schema({
  _id: { type: Schema.Types.ObjectId, required: true },
  collectionKey: { type: String, required: true },
  address: { type: String, required: true, select: false },
  expiresAt: { type: Date, required: true },
});
visitorAddress.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const VisitorAddress = model('VisitorAddress', visitorAddress);


const telegram = new Schema({
  owner: { type: Schema.Types.ObjectId, required: true, unique: true },
  botId: { type: String, required: true, unique: true },
  username: { type: String, required: true },
  encryptedToken: { type: String, required: true, select: false },
  connection: { type: String, required: true },
  chatId: String,
  verifiedAt: Date,
  pairingHash: { type: String, select: false },
  pairingExpiresAt: Date,
  mutedUntil: Date,
  lastDigestKey: String,
  preferences: {
    newVisitor: Boolean,
    pageView: Boolean,
    returningVisitor: Boolean,
    sessionEnded: Boolean,
    publicPaths: [String],
    timezone: String,
  },
  nextUpdate: { type: Number, default: 0 },
  runAt: Date,
  pollAt: Date,
  noticeAt: Date,
  lastSentAt: Date,
  pollError: String,
  noticeError: String,
  pollFailures: { type: Number, default: 0 },
  noticeFailures: { type: Number, default: 0 },
  lease: String,
});
telegram.index({ runAt: 1 });
export const TelegramBot = model('TelegramBot', telegram);

const telegramSession = new Schema({
  connection: String,
  website: Schema.Types.ObjectId,
  visitorId: String,
  sessionId: String,
  dueAt: Date,
  expiresAt: Date,
});
telegramSession.index({ connection: 1, website: 1, visitorId: 1, sessionId: 1 }, { unique: true });
telegramSession.index({ connection: 1, dueAt: 1 });
telegramSession.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const TelegramSession = model('TelegramSession', telegramSession);
