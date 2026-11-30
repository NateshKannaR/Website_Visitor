import React, { useState } from 'react';
import { Clock3, Eye, Radio, TrendingDown, TrendingUp, UserRound, Users } from 'lucide-react';
import { Area, AreaChart, CartesianGrid, Cell, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { breakdownNames, metricNames } from './report.js';

const number = new Intl.NumberFormat();
const shortDate = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', day: 'numeric', month: 'short' });
const colors = ['#a997ff', '#63dec2', '#70a8f7', '#e5a975', '#dc83ad', '#9a9fb1'];
const duration = seconds => `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;

function chartPoints(trend, { from, to, unit }) {
  const values = new Map(trend.map(item => [+new Date(item._id), item]));
  const date = new Date(from);
  date.setUTCMinutes(0, 0, 0);
  if (unit !== 'hour') date.setUTCHours(0);
  if (unit === 'week') date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  if (unit === 'month') date.setUTCDate(1);
  const format = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC',
    ...(unit === 'hour' ? { hour: 'numeric', minute: 'numeric' }
      : unit === 'month' ? { month: 'short', year: '2-digit' } : { month: 'short', day: 'numeric' }),
  });
  const points = [];
  while (date < to) {
    const item = values.get(+date);
    points.push({ label: format.format(date), timestamp: date.toISOString(), count: item?.count || 0, pageViews: item?.pageViews || 0 });
    if (unit === 'hour') date.setUTCHours(date.getUTCHours() + 1);
    if (unit === 'day') date.setUTCDate(date.getUTCDate() + 1);
    if (unit === 'week') date.setUTCDate(date.getUTCDate() + 7);
    if (unit === 'month') date.setUTCMonth(date.getUTCMonth() + 1);
  }
  return points;
}

const tooltip = {
  contentStyle: { background: '#1b1c2b', border: '1px solid #3a3853', borderRadius: 12 },
  labelStyle: { color: '#eeebfb' }, itemStyle: { color: '#cfbfff' },
};

const metrics = [
  ['unique', Users, 'violet'],
  ['visits', UserRound, 'blue'],
  ['pageViews', Eye, 'mint'],
  ['duration', Clock3, 'amber'],
];

function Change({ value, previous }) {
  if (previous === undefined) return null;
  if (previous === value) return <span className="metric-change muted">No change</span>;
  if (!previous) return <span className="metric-change muted">No previous total</span>;
  const difference = (value - previous) / previous;
  const Icon = difference > 0 ? TrendingUp : TrendingDown;
  const percentage = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1, signDisplay: 'always' });
  return <span className={'metric-change ' + (difference > 0 ? 'increase' : 'decrease')}><Icon size={14}/>{percentage.format(difference)}</span>;
}

function Audience({ data, active }) {
  const share = data?.unique ? 100 * data.newVisitors / data.unique : 0;
  return <section className="panel audience">
    <div className="section-heading"><h2>Audience</h2></div>
    <div className="audience-live">
      <span className="metric-icon mint"><Radio size={19}/></span>
      <div><strong>{typeof active === 'number' ? number.format(active) : '—'}</strong><span>Active visitors</span></div>
    </div>
    <div className="audience-mix">
      <h3>Visitor mix</h3>
      <div aria-hidden="true" className={'mix-track' + (data?.unique ? ' populated' : '')}><i style={{ width: `${share}%` }}/></div>
      <dl>
        <div><dt><i/>New visitors</dt><dd>{data ? number.format(data.newVisitors) : '—'}</dd></div>
        <div><dt><i/>Returning visitors</dt><dd>{data ? number.format(data.returning) : '—'}</dd></div>
      </dl>
    </div>
  </section>;
}

export default function Overview({ snapshot, active, validRange }) {
  const [measure, setMeasure] = useState('count');
  const data = snapshot?.data;
  const name = measure === 'count' ? 'Unique visitors' : 'Page views';
  const points = data ? chartPoints(data.trend, snapshot.range) : [];
  return <>
    <section className="metric-grid" aria-label="Traffic metrics">
      {metrics.map(([key, Icon, tone]) => <article key={key} className="panel metric">
        <span className="metric-label">{metricNames[key]}</span>
        <span className={'metric-icon ' + tone}><Icon size={18}/></span>
        <strong>{data ? key === 'duration' ? duration(data[key]) : number.format(data[key]) : '—'}</strong>
        <Change value={data?.[key]} previous={data?.comparison?.[key]}/>
      </article>)}
    </section>
    <div className="overview-grid">
      <section className="panel trend">
        <div className="section-heading">
          <div><h2>Traffic over time</h2><p className="muted">{snapshot ? `${shortDate.format(new Date(snapshot.range.from))} – ${shortDate.format(new Date(+snapshot.range.to - 1))} · UTC` : 'UTC'}</p></div>
          <div className="segmented" role="group" aria-label="Chart metric">
            <button type="button" aria-pressed={measure === 'count'} onClick={() => setMeasure('count')}>Visitors</button>
            <button type="button" aria-pressed={measure === 'pageViews'} onClick={() => setMeasure('pageViews')}>Page views</button>
          </div>
        </div>
        {data ? <div className="trend-chart" aria-label={name + ' over time'}><ResponsiveContainer width="100%" height="100%"><AreaChart data={points} margin={{ right: 10, top: 8 }}>
          <defs><linearGradient id="traffic-fill" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stopColor="#a997ff" stopOpacity={0.42}/><stop offset="100%" stopColor="#a997ff" stopOpacity={0.02}/></linearGradient></defs>
          <CartesianGrid vertical={false} stroke="#2b2b40" strokeDasharray="3 5"/>
          <XAxis dataKey="label" tick={{ fill: '#a5a6be', fontSize: 12 }} tickLine={false} axisLine={false} minTickGap={28}/>
          <YAxis width={34} tick={{ fill: '#a5a6be', fontSize: 12 }} tickLine={false} axisLine={false} allowDecimals={false} domain={[0, maximum => Math.max(4, maximum)]}/>
          <Tooltip {...tooltip}
            labelFormatter={(label, rows) => rows?.[0]?.payload.timestamp?.slice(0, 16).replace('T', ' ') + ' UTC'}
            formatter={value => [number.format(value), name]}/>
          <Area type="monotone" dataKey={measure} stroke="#b6a4ff" strokeWidth={2.75} fill="url(#traffic-fill)" activeDot={{ r: 5 }} dot={false} isAnimationActive={false}/>
        </AreaChart></ResponsiveContainer></div> : <div className="empty chart-empty">{validRange ? 'Loading traffic…' : 'Choose dates spanning up to 366 days, or 31 days for hourly reports.'}</div>}
      </section>
      <Audience data={data} active={active}/>
    </div>
    <div className="breakdown-grid">
      <Breakdown reports={['pages']} data={data}/>
      <Breakdown reports={['sources', 'campaigns']} data={data}/>
      <Breakdown reports={['countries', 'cities']} data={data}/>
      <Breakdown reports={['devices', 'browsers']} data={data}/>
    </div>
  </>;
}

function Breakdown({ reports, data }) {
  const [field, setField] = useState(reports[0]);
  const [expanded, setExpanded] = useState(false);
  const rows = data?.breakdowns[field] || [];
  const selected = rows.slice(0, expanded ? rows.length : 5);
  const isPie = field === 'devices';
  const maximum = rows[0]?.count || 1;
  return <section className="panel breakdown">
    <div className="section-heading">
      <div><h2>{breakdownNames[field]}</h2><p className="muted">Page views</p></div>
      {reports.length > 1 && <div className="segmented" role="group" aria-label="Breakdown">
        {reports.map(key => <button key={key} type="button" aria-pressed={field === key} onClick={() => { setField(key); setExpanded(false); }}>
          {key === 'sources' ? 'Sources' : breakdownNames[key]}
        </button>)}
      </div>}
    </div>
    {selected.length === 0 ? <div className="empty">{data ? 'No page views in this range.' : 'Waiting for report…'}</div> : <div className={'breakdown-body' + (isPie ? ' with-chart' : '')}>
      {isPie && <div className="distribution-chart"><ResponsiveContainer width="100%" height="100%">
        <PieChart><Pie data={selected} nameKey="name" dataKey="count" innerRadius={34} outerRadius={50} stroke="none" isAnimationActive={false}>
          {selected.map((item, i) => <Cell key={item.name + i} fill={colors[i % colors.length]}/>)}
        </Pie><Tooltip {...tooltip} formatter={count => [number.format(count), 'Page views']}/></PieChart>
      </ResponsiveContainer></div>}
      <ul className="breakdown-list">
        {selected.map((item, i) => <li key={item.name + i}>
          <div className="breakdown-row"><span title={item.name} className="truncate">{isPie && <i style={{ backgroundColor: colors[i % colors.length] }}/>} {item.name}</span><strong>{number.format(item.count)}</strong></div>
          {!isPie && <div className="bar-track" aria-hidden="true"><i style={{ width: `${100 * item.count / maximum}%` }}/></div>}
        </li>)}
      </ul>
    </div>}
    {rows.length > 5 && <button type="button" className="link breakdown-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? 'Show top 5' : `Show all ${rows.length}`}
    </button>}
  </section>;
}
