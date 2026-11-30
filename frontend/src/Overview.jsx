import React from 'react';
import { Clock3, Eye, Plus, Radio, RefreshCw, UserRound, Users } from 'lucide-react';
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Cell, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';

const number = new Intl.NumberFormat();
const colors = ['#a79afa', '#61dcc2', '#70a8f7', '#e5a975', '#dc83ad', '#9a9fb1'];
const groups = {
  pages: 'Top pages', devices: 'Devices', countries: 'Countries',
  cities: 'Cities', sources: 'Traffic sources', campaigns: 'Campaigns (UTM)', browsers: 'Browsers',
};
const duration = seconds => `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;

function chartPoints(trend, { from, to, unit }) {
  const values = new Map(trend.map(item => [+new Date(item._id), item.count]));
  const date = new Date(from);
  date.setUTCMinutes(0, 0, 0);
  if (unit !== 'hour') date.setUTCHours(0);
  if (unit === 'week') date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  if (unit === 'month') date.setUTCDate(1);
  const format = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC',
    ...(unit === 'hour' ? { hour: 'numeric', minute: 'numeric' } : { month: 'short', day: 'numeric' }),
  });
  const points = [];
  while (date < to) {
    points.push({ label: format.format(date), timestamp: date.toISOString(), count: values.get(+date) || 0 });
    if (unit === 'hour') date.setUTCHours(date.getUTCHours() + 1);
    if (unit === 'day') date.setUTCDate(date.getUTCDate() + 1);
    if (unit === 'week') date.setUTCDate(date.getUTCDate() + 7);
    if (unit === 'month') date.setUTCMonth(date.getUTCMonth() + 1);
  }
  return points;
}

const tooltip = { contentStyle: { background: '#1d202c', border: '1px solid #343747', borderRadius: 10 }, labelStyle: { color: '#eae8f6' }, itemStyle: { color: '#c9bfff' } };

export default function Overview({ snapshot, realtime, range }) {
  const data = snapshot?.data;
  const metrics = [
    ['Total visits', data?.visits, Users], ['Active visitors', realtime.active, Radio],
    ['Page views', data?.pageViews, Eye], ['Unique visitors', data?.unique, UserRound],
    ['New visitors', data?.newVisitors, Plus], ['Returning visitors', data?.returning, RefreshCw],
    ['Avg. session duration', data ? duration(data.duration) : null, Clock3],
  ];
  return <>
    <section className="metric-grid" aria-label="Traffic metrics">
      {metrics.map(([label, value, Icon]) => <article key={label} className="panel metric">
        <div><span className="muted">{label}</span><strong>{typeof value === 'number' ? number.format(value) : value ?? '—'}</strong></div>
        <span className="metric-icon"><Icon size={18}/></span>
      </article>)}
    </section>
    <section className="panel trend">
      <div className="section-heading"><div><h2>Visitor trend</h2><p className="muted">Unique visitors per interval · UTC</p></div><span className="chart-key"><i/> Visitors</span></div>
      {data ? <div className="trend-chart"><ResponsiveContainer width="100%" height="100%"><AreaChart data={chartPoints(data.trend, snapshot.range)}>
        <defs><linearGradient id="traffic-fill" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stopColor="#a79afa" stopOpacity={0.42}/><stop offset="100%" stopColor="#a79afa" stopOpacity={0}/></linearGradient></defs>
        <CartesianGrid vertical={false} stroke="#2b2d38" strokeDasharray="4 4"/>
        <XAxis dataKey="label" tick={{ fill: '#a4a6b8', fontSize: 12 }} tickLine={false} axisLine={false} minTickGap={28}/>
        <YAxis width={35} tick={{ fill: '#a4a6b8', fontSize: 12 }} tickLine={false} axisLine={false} allowDecimals={false} domain={[0, maximum => Math.max(4, maximum)]}/>
        <Tooltip {...tooltip} labelFormatter={(label, rows) => rows?.[0]?.payload.timestamp?.slice(0, 16).replace('T', ' ') + ' UTC'} formatter={(count) => [count, 'Visitors']}/>
        <Area type="monotone" dataKey="count" stroke="#b3a6ff" strokeWidth={3} fill="url(#traffic-fill)" dot={false} isAnimationActive={false}/>
      </AreaChart></ResponsiveContainer></div> : <div className="empty">{range === 'Custom' ? 'Choose a valid date range.' : 'Loading traffic…'}</div>}
    </section>
    <div className="breakdown-grid">
      {Object.entries(groups).map(([key, title]) => <Breakdown key={key} name={key} title={title} rows={data?.breakdowns[key] || []}/>)}
    </div>
  </>;
}

function Breakdown({ name, title, rows }) {
  const isPie = name === 'devices';
  const bars = ['countries', 'sources', 'campaigns', 'pages'].includes(name);
  const visible = rows.slice(0, 5);
  return <section className="panel breakdown"><h2>{title}</h2>
    {!rows.length ? <div className="empty">No page views in this range.</div> : <>
      {isPie && <div className="distribution-chart"><ResponsiveContainer width="100%" height="100%">
        <PieChart><Pie data={rows} nameKey="name" dataKey="count" innerRadius={42} outerRadius={62} stroke="none" isAnimationActive={false}>
          {rows.map((item, i) => <Cell key={item.name} fill={colors[i % colors.length]}/>)}
        </Pie><Tooltip {...tooltip} formatter={count => [count, 'Page views']}/></PieChart>
      </ResponsiveContainer></div>}
      {bars && <div className="distribution-chart"><ResponsiveContainer width="100%" height="100%">
        <BarChart layout="vertical" data={visible}><XAxis type="number" hide/><YAxis type="category" dataKey="name" hide/>
          <Tooltip {...tooltip} formatter={count => [count, 'Page views']}/>
          <Bar dataKey="count" fill="#a79afa" radius={[0, 5, 5, 0]} maxBarSize={12} isAnimationActive={false}/>
        </BarChart>
      </ResponsiveContainer></div>}
      <ul className="breakdown-list">{(isPie || !bars ? rows : visible).map((item, i) => <li key={item.name}>
        <span title={item.name} className="truncate">{isPie && <i style={{ backgroundColor: colors[i % colors.length] }}/>} {item.name}</span>
        <strong>{number.format(item.count)}</strong>
      </li>)}</ul>
    </>}
  </section>;
}
