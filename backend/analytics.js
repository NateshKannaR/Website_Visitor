import { Page } from '../database/models.js';

export const ACTIVE_MS = 60_000;
export const SESSION_MS = 30 * 60_000;

const top = (field) => [
  { $group: { _id: field, count: { $sum: 1 } } },
  { $sort: { count: -1, _id: 1 } }, { $limit: 10 },
];

export async function analytics(site, from, to, unit) {
  const match = { website: site._id, enteredAt: { $gte: from, $lt: to } };
  const [result] = await Page.aggregate([
    { $match: match },
    { $facet: {
      views: [{ $count: 'count' }],
      sessions: [
        { $group: {
          _id: { visitor: '$visitorId', session: '$sessionId' },
          entry: { $min: '$enteredAt' }, last: { $max: '$lastActivity' },
        } },
        { $group: { _id: null, count: { $sum: 1 }, duration: {
          $avg: { $divide: [{ $subtract: ['$last', '$entry'] }, 1000] },
        } } },
      ],
      visitors: [
        { $group: { _id: '$visitorId' } },
        { $lookup: { from: Page.collection.name, localField: '_id', foreignField: 'visitorId',
          pipeline: [{ $match: { website: site._id, enteredAt: { $lt: from } } }, { $limit: 1 }, { $project: { _id: 1 } }],
          as: 'prior',
        } },
        { $group: { _id: null, count: { $sum: 1 }, returning: {
          $sum: { $cond: [{ $gt: [{ $size: '$prior' }, 0] }, 1, 0] },
        } } },
      ],
      trend: [
        { $group: { _id: { bucket: { $dateTrunc: { date: '$enteredAt', unit, startOfWeek: 'monday' } }, visitor: '$visitorId' } } },
        { $group: { _id: '$_id.bucket', count: { $sum: 1 } } },
        { $sort: { _id: 1 } },
      ],
      pages: top('$url'), countries: top('$country'), cities: top({ city: '$city', country: '$country' }),
      browsers: top('$browser'), devices: top('$device'), sources: top('$source'),
    } },
  ]);
  const unique = result.visitors[0]?.count ?? 0;
  const returning = result.visitors[0]?.returning ?? 0;
  return {
    pageViews: result.views[0]?.count ?? 0, visits: result.sessions[0]?.count ?? 0,
    unique, returning, newVisitors: unique - returning, duration: result.sessions[0]?.duration ?? 0,
    trend: result.trend,
    breakdowns: Object.fromEntries(['pages', 'countries', 'cities', 'browsers', 'devices', 'sources'].map(key =>
      [key, result[key].map(({ _id, count }) => ({
        name: key === 'cities' ? [_id?.city, _id?.country].filter(Boolean).join(', ') || 'Unknown' : _id || 'Unknown',
        count,
      }))])),
  };
}

export async function live(site) {
  const now = new Date();
  const activeSince = new Date(+now - ACTIVE_MS);
  const [result] = await Page.aggregate([
    { $match: { website: site._id, lastActivity: { $gte: new Date(+now - 86_400_000) } } },
    { $sort: { lastActivity: -1, enteredAt: -1 } },
    { $group: { _id: '$visitorId', page: { $first: '$$ROOT' } } },
    { $replaceWith: '$page' },
    { $facet: {
      active: [{ $match: { lastActivity: { $gte: activeSince } } }, { $count: 'count' }],
      rows: [{ $sort: { lastActivity: -1 } }, { $limit: 100 }, {
        $lookup: {
          from: Page.collection.name,
          let: { visitor: '$visitorId', session: '$sessionId' },
          pipeline: [
            { $match: { website: site._id, $expr: { $and: [
              { $eq: ['$visitorId', '$$visitor'] }, { $eq: ['$sessionId', '$$session'] },
            ] } } },
            { $sort: { enteredAt: 1 } }, { $limit: 1 }, { $project: { enteredAt: 1 } },
          ],
          as: 'entry',
        },
      }, { $project: {
        _id: 0, enteredAt: { $ifNull: [{ $first: '$entry.enteredAt' }, '$lastActivity'] }, visitorId: 1, sessionId: 1, country: 1, region: 1, city: 1, device: 1,
        browser: 1, os: 1, url: 1, title: 1, lastActivity: 1,
        active: { $gte: ['$lastActivity', activeSince] },
      } }],
    } },
  ]);
  return { active: result.active[0]?.count ?? 0, rows: result.rows };
}
