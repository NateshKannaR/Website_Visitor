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
  browser: String,
  os: String,
  device: String,
  country: String,
  region: String,
  city: String,
  enteredAt: Date,
  lastActivity: Date,
  expiresAt: Date,
});
page.index({ website: 1, viewId: 1 }, { unique: true });
page.index({ website: 1, enteredAt: -1 });
page.index({ website: 1, lastActivity: -1 });
page.index({ website: 1, visitorId: 1, enteredAt: 1 });
page.index({ website: 1, visitorId: 1, sessionId: 1, enteredAt: 1 });
page.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const Page = model('Page', page);
