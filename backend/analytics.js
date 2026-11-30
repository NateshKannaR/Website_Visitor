import { Page } from '../database/models.js';

export const ACTIVE_MS = 60_000;
export const SESSION_MS = 30 * 60_000;

const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });

export function countryLabel(value) {
  if (!value || typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (/^[A-Za-z]{2}$/.test(trimmed)) {
    try { return regionNames.of(trimmed.toUpperCase()) || trimmed; } catch {}
  }
  return trimmed;
}

const top = (field) => [
  { $group: { _id: field, count: { $sum: 1 } } },
  { $sort: { count: -1, _id: 1 } }, { $limit: 10 },
];

const views = [{ $count: 'count' }];
const sessions = [
  { $group: {
    _id: { visitor: '$visitorId', session: '$sessionId' },
    entry: { $min: '$enteredAt' }, last: { $max: '$lastActivity' },
  } },
  { $group: { _id: null, count: { $sum: 1 }, duration: {
    $avg: { $divide: [{ $subtract: ['$last', '$entry'] }, 1000] },
  } } },
];
const uniqueVisitors = [{ $group: { _id: '$visitorId' } }, { $count: 'count' }];

function totals(result) {
  return {
    pageViews: result.views[0]?.count ?? 0,
    visits: result.sessions[0]?.count ?? 0,
    unique: result.visitors[0]?.count ?? 0,
    duration: result.sessions[0]?.duration ?? 0,
  };
}

export async function analytics(site, from, to, unit, compare = false) {
  const period = (start, end) => ({ website: site._id, enteredAt: { $gte: start, $lt: end } });
  const current = Page.aggregate([
    { $match: period(from, to) },
    { $facet: {
      views, sessions,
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
        { $group: {
          _id: { bucket: { $dateTrunc: { date: '$enteredAt', unit, startOfWeek: 'monday' } }, visitor: '$visitorId' },
          pageViews: { $sum: 1 },
        } },
        { $group: { _id: '$_id.bucket', count: { $sum: 1 }, pageViews: { $sum: '$pageViews' } } },
        { $sort: { _id: 1 } },
      ],
      campaigns: [
        { $match: { $or: [
          { utmSource: { $exists: true } }, { utmMedium: { $exists: true } }, { utmCampaign: { $exists: true } },
        ] } },
        { $group: { _id: { source: '$utmSource', medium: '$utmMedium', campaign: '$utmCampaign' }, count: { $sum: 1 } } },
        { $sort: { count: -1, '_id.source': 1, '_id.campaign': 1 } }, { $limit: 10 },
      ],
      pages: top('$url'), countries: top('$country'), cities: top({ city: '$city', country: '$country' }),
      browsers: top('$browser'), devices: top('$device'), sources: top('$source'),
    } },
  ]);
  const previousFrom = new Date(2 * +from - +to);
  const previous = compare ? Page.aggregate([
    { $match: period(previousFrom, from) },
    { $facet: { views, sessions, visitors: uniqueVisitors } },
  ]) : null;
  const [[result], prior] = await Promise.all([current, previous]);
  const summary = totals(result);
  const returning = result.visitors[0]?.returning ?? 0;
  const formatBreakdown = (key, _id) => {
    if (key === 'countries') return countryLabel(_id) || 'Unknown';
    if (key === 'cities') return [_id?.city, countryLabel(_id?.country)].filter(Boolean).join(', ') || 'Unknown';
    if (key === 'campaigns') return [_id?.source, _id?.medium, _id?.campaign].filter(Boolean).join(' / ') || 'Campaign';
    return _id || 'Unknown';
  };
  return {
    ...summary, returning, newVisitors: summary.unique - returning,
    ...(prior && { comparison: { ...totals(prior[0]), from: previousFrom, to: from } }),
    trend: result.trend,
    breakdowns: Object.fromEntries(['pages', 'countries', 'cities', 'browsers', 'devices', 'sources', 'campaigns'].map(key =>
      [key, result[key].map(({ _id, count }) => ({
        name: formatBreakdown(key, _id),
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
  const rows = result.rows.map(row => ({ ...row, country: countryLabel(row.country) || row.country }));
  return { active: result.active[0]?.count ?? 0, rows };
}
