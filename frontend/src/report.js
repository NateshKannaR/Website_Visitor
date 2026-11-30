export const breakdownNames = {
  pages: 'Top pages', sources: 'Traffic sources', countries: 'Countries', devices: 'Devices',
  cities: 'Cities', browsers: 'Browsers', campaigns: 'Campaigns',
};

export const metricNames = {
  unique: 'Unique visitors', visits: 'Total visits', pageViews: 'Page views', duration: 'Avg. session duration',
};

export function reportCsv(site, snapshot) {
  const { data, range } = snapshot;
  const { from, to, unit } = range;
  const rows = [
    ['Section', 'Measure or category', 'Value', 'Unique visitors', 'Page views', 'Unit'],
    ['Metadata', 'Website', site.name],
    ['Metadata', 'Origin', site.origin],
    ['Metadata', 'From (inclusive)', from.toISOString()],
    ['Metadata', 'To (exclusive)', to.toISOString()],
    ['Metadata', 'Interval', unit],
  ];
  for (const [key, name] of Object.entries(metricNames)) {
    const value = key === 'duration' ? Math.round(data[key] * 100) / 100 : data[key];
    rows.push(['Totals', name, value, '', '', key === 'duration' ? 'seconds' : '']);
  }
  rows.push(['Totals', 'New visitors', data.newVisitors], ['Totals', 'Returning visitors', data.returning]);
  if (data.comparison) {
    rows.push(['Comparison', 'From (inclusive)', data.comparison.from], ['Comparison', 'To (exclusive)', data.comparison.to]);
    for (const [key, name] of Object.entries(metricNames)) {
      const prior = key === 'duration' ? Math.round(data.comparison[key] * 100) / 100 : data.comparison[key];
      rows.push(['Previous totals', name, prior, '', '', key === 'duration' ? 'seconds' : '']);
    }
  }
  for (const point of data.trend) rows.push(['Trend', point._id, '', point.count, point.pageViews, unit]);
  for (const [key, entries] of Object.entries(data.breakdowns)) {
    for (const entry of entries) rows.push([breakdownNames[key] || key, entry.name, '', '', entry.count]);
  }

  function cell(value) {
    if (typeof value === 'number') return value;
    const text = String(value ?? '');
    const safe = /^[\s\uFEFF]*[=+@\-\uFF1D\uFF0B\uFF0D\uFF20]|^[\t\r\n]/u.test(text) ? "'" + text : text;
    return '"' + safe.replaceAll('"', '""') + '"';
  }
  return '\uFEFF' + rows.map(row => Array.from({ length: 6 }, (_, index) => cell(row[index])).join(',')).join('\r\n') + '\r\n';
}

export function downloadReport(site, snapshot) {
  const href = URL.createObjectURL(new Blob([reportCsv(site, snapshot)], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  const name = site.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'website';
  link.href = href;
  link.download = `observatory-${name}-${snapshot.range.to.toISOString().slice(0, 10)}.csv`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 30_000);
}
