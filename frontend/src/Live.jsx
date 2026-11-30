import React, { useEffect, useRef, useState } from 'react';
import { Clock3, Monitor, Radio, Search, X } from 'lucide-react';

const number = new Intl.NumberFormat();
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const place = row => [row.city, row.region, row.country].filter(Boolean).join(', ') || 'Unknown';
const path = row => { try { return new URL(row.url).pathname; } catch { return row.url || '—'; } };

function Status({ active }) {
  return <span className={'pill' + (active ? ' online' : '')}><span className="status-dot"/>{active ? 'Active' : 'Inactive'}</span>;
}

function VisitorDetails({ row, close }) {
  const dialog = useRef(null);
  useEffect(() => { dialog.current.showModal(); }, []);
  const details = [
    ['Visitor ID', row.visitorId], ['Location', place(row)], ['Device', row.device], ['Operating system', row.os],
    ['Browser', row.browser], ['Page URL', row.url], ['Page title', row.title], ['Entry time', fullDate.format(new Date(row.enteredAt))],
    ['Last activity', fullDate.format(new Date(row.lastActivity))],
  ];
  return <dialog className="panel visitor-dialog" ref={dialog} aria-labelledby="visitor-title" onClose={close}>
    <div className="section-heading"><div><h2 id="visitor-title">Visitor details</h2><Status active={row.active}/></div>
      <button className="secondary icon-button" aria-label="Close visitor details" onClick={() => dialog.current.close()}><X size={18}/></button></div>
    <dl>{details.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value || '—'}</dd></div>)}</dl>
  </dialog>;
}

export default function Live({ data }) {
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('all');
  const [visitor, setVisitor] = useState(null);
  const rows = data?.rows || [];
  const query = search.trim().toLowerCase();
  const visible = rows.filter(row =>
    (status === 'all' || row.active === (status === 'active')) &&
    (!query || [row.visitorId, place(row), row.url, row.title, row.browser, row.os, row.device]
      .some(value => value?.toLowerCase().includes(query))),
  );
  const selected = rows.find(row => row.visitorId === visitor);
  const isFiltered = status !== 'all' || Boolean(query);
  return <section className="panel live-panel">
    <div className="section-heading">
      <div><h2>Visitor activity</h2><p className="muted">Up to 100 recent visitors from the past 24 hours</p></div>
      <span className={'pill' + (data?.active ? ' online' : '')}><Radio size={15}/>{data ? number.format(data.active) : '—'} active</span>
    </div>
    <div className="live-filters">
      <div className="search-input"><Search size={17} aria-hidden="true"/>
        <input aria-label="Search visitors" placeholder="Search ID, page, location or device" type="search" value={search} onChange={event => setSearch(event.target.value)}/>
      </div>
      <select aria-label="Visitor status" value={status} onChange={event => setStatus(event.target.value)}>
        <option value="all">All statuses</option><option value="active">Active</option><option value="inactive">Inactive</option>
      </select>
      {isFiltered && <button type="button" className="link" onClick={() => { setSearch(''); setStatus('all'); }}>Clear filters</button>}
    </div>
    {visible.length > 0 ? <div className="table-scroll" tabIndex={0} role="region" aria-label="Recent visitors">
      <table className="live-table"><thead><tr>{['Visitor', 'Current page', 'Device & browser', 'Activity', 'Status'].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
      <tbody>{visible.map(row => <tr key={row.visitorId}>
        <td><button type="button" className="visitor-id" title={row.visitorId} onClick={() => setVisitor(row.visitorId)}><code>{row.visitorId.slice(0, 8)}</code></button>
          <span className="cell-secondary" title={place(row)}>{place(row)}</span></td>
        <td><span className="page-cell" title={row.url}>{path(row)}</span>{row.title && <span className="cell-secondary" title={row.title}>{row.title}</span>}</td>
        <td><span className="table-icon"><Monitor size={15} aria-hidden="true"/>{row.device || 'Unknown'}</span><span className="cell-secondary">{[row.browser, row.os].filter(Boolean).join(' · ')}</span></td>
        <td><time className="table-icon" dateTime={row.lastActivity} title="Last activity"><Clock3 size={14} aria-hidden="true"/>{shortDate.format(new Date(row.lastActivity))}</time>
          <time className="cell-secondary" dateTime={row.enteredAt}>Entry {shortDate.format(new Date(row.enteredAt))}</time></td>
        <td><Status active={row.active}/></td>
      </tr>)}</tbody></table>
    </div> : <div className="empty" role="status">
      {!data ? 'Loading visitor activity…' : isFiltered ? 'No visitors match these filters.' : 'Visitor activity will appear after your tracker receives its first visit.'}
    </div>}
    {data && rows.length > 0 && <div className="table-footer" aria-live="polite">{number.format(visible.length)} of {number.format(rows.length)} recent visitors</div>}
    {selected && <VisitorDetails row={selected} close={() => setVisitor(null)}/>}
  </section>;
}
