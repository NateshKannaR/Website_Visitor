import React, { useEffect, useRef, useState } from 'react';
import { Check, Clock3, Copy, Globe2, MapPin, Monitor, Radio, Search, Shield, X } from 'lucide-react';

const number = new Intl.NumberFormat();
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const place = row => [...new Set([row.city, row.region, row.country].filter(Boolean))].join(', ') || 'Unknown';
const path = row => { try { return new URL(row.url).pathname; } catch { return row.url || '—'; } };
const dimensions = size => size?.width && size?.height ? `${size.width} × ${size.height} CSS px` : 'Unknown';
const shortId = row => row.visitorId.slice(0, 8);

function Status({ active }) {
  return <span className={'pill' + (active ? ' online' : '')}><span className="status-dot"/>{active ? 'Active' : 'Inactive'}</span>;
}

function VisitorDetails({ row, collectIp, close }) {
  const dialog = useRef(null);
  const [copy, setCopy] = useState(null);
  const copyStatus = copy?.address === row.ipAddress ? copy?.message : '';
  useEffect(() => { dialog.current.showModal(); }, []);
  const seconds = Math.max(0, Math.floor((new Date(row.lastActivity) - new Date(row.enteredAt)) / 1000));
  const elapsed = `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  const campaign = [row.utmSource, row.utmMedium, row.utmCampaign].filter(Boolean).join(' / ');
  const info = row.intelligence || {};
  const activity = [
    ['Current page', row.url], ['Page title', row.title], ['Traffic source', row.source],
    ...(row.sourceType ? [['Source type', row.sourceType]] : []),
    ...(campaign ? [['Campaign', campaign]] : []),
    ['Entry time', fullDate.format(new Date(row.enteredAt))], ['Last activity', fullDate.format(new Date(row.lastActivity))],
  ];
  async function copyIp() {
    const address = row.ipAddress;
    try { await navigator.clipboard.writeText(address); setCopy({ address, message: 'IP address copied.' }); }
    catch { setCopy({ address, message: 'Select the IP address to copy it.' }); }
  }
  return <dialog className="panel visitor-dialog" ref={dialog} aria-labelledby="visitor-title" onClose={close}>
    <div className="visitor-dialog-heading">
      <div className="site-name"><span className="metric-icon violet"><Radio size={19}/></span><div>
        <h2 id="visitor-title">Visitor details</h2><code className="muted">{shortId(row)}</code>
      </div></div>
      <Status active={row.active}/>
      <button className="secondary icon-button" aria-label="Close visitor details" onClick={() => dialog.current.close()}><X size={18}/></button>
    </div>
    <div className="visitor-dialog-body">
      <div className="visitor-metrics">
        <div><span>Session page views</span><strong>{number.format(row.pageViews ?? 1)}</strong></div>
        <div><span>Observed duration</span><strong>{elapsed}</strong></div>
      </div>
      {collectIp && <section className="visitor-network" aria-label="Visitor IP address">
        <span className="metric-icon blue"><Shield size={17}/></span>
        <div><h3>IP address</h3><code>{row.ipAddress || 'Unavailable for this page view'}</code></div>
        {row.ipAddress && <button type="button" className="secondary icon-button" aria-label="Copy IP address" title="Copy IP address" onClick={copyIp}>
          {copyStatus === 'IP address copied.' ? <Check size={17}/> : <Copy size={17}/>}
        </button>}
        {copyStatus && <p className="muted" role="status">{copyStatus}</p>}
      </section>}
      <section className="visitor-detail-group"><h3><Monitor size={16}/> Visitor & device</h3>
        <dl>{[['Visitor ID', row.visitorId], ['Location', place(row)], ['Device', row.device],
          ['Manufacturer', info.manufacturer || 'Unknown'], ['Model identifier', info.model || 'Unknown'],
          ['Commercial name', info.commercialName || 'Unknown'], ['Operating system', row.os],
          ['OS version', info.osVersion || 'Unknown'], ['Browser', row.browser], ['Browser version', info.browserVersion || 'Unknown'],
          ['Screen', dimensions(info.screen)], ['Viewport', dimensions(info.viewport)]].map(([label, value]) =>
          <div key={label}><dt>{label}</dt><dd>{value || '—'}</dd></div>)}</dl>
      </section>
      <section className="visitor-detail-group"><h3><Globe2 size={16}/> Visit activity</h3>
        <dl>{activity.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value || '—'}</dd></div>)}</dl>
      </section>
    </div>
  </dialog>;
}

export default function Live({ data, linkedVisitor }) {
  const prefix = /^[a-f\d]{8}$/i.test(linkedVisitor || '') ? linkedVisitor.toLowerCase() : '';
  const [search, setSearch] = useState(prefix);
  const [status, setStatus] = useState('all');
  const [visitor, setVisitor] = useState(null);
  const openedLink = useRef(false);
  useEffect(() => {
    if (!prefix || !data || openedLink.current) return;
    openedLink.current = true;
    const matches = data.rows.filter(row => shortId(row).toLowerCase() === prefix);
    if (matches.length === 1) setVisitor(matches[0].visitorId);
  }, [data, prefix]);

  const rows = data?.rows || [];
  const collectIp = Boolean(data?.collectIp);
  const query = search.trim().toLowerCase();
  const visible = rows.filter(row =>
    (status === 'all' || row.active === (status === 'active')) &&
    (!query || [row.visitorId, row.ipAddress, place(row), row.url, row.title, row.browser, row.os, row.device, row.intelligence?.manufacturer, row.intelligence?.model, row.intelligence?.commercialName]
      .some(value => value?.toLowerCase().includes(query))),
  );
  const selected = rows.find(row => row.visitorId === visitor);
  const isFiltered = status !== 'all' || Boolean(query);
  return <div className="stack live-workspace">
    <div className="live-summary" aria-label="Live visitor totals">
      <div className="panel live-summary-card"><span className="metric-icon mint"><Radio size={19}/></span><div>
        <strong>{data ? number.format(data.active) : '—'}</strong><span>Active in the last minute</span>
      </div></div>
      <div className="panel live-summary-card"><span className="metric-icon violet"><Clock3 size={19}/></span><div>
        <strong>{data ? number.format(rows.length) : '—'}</strong><span>Recent visitors shown</span>
      </div></div>
    </div>
    <section className="panel live-panel">
      <div className="section-heading">
        <div><h2>Visitor activity</h2><p className="muted">Up to 100 recent visitors from the past 24 hours</p></div>
        {data && <span className="pill"><Shield size={15}/>IP capture {collectIp ? 'on' : 'off'}</span>}
      </div>
      <div className="live-filters">
        <div className="search-input"><Search size={17} aria-hidden="true"/>
          <input aria-label="Search visitors" placeholder={collectIp ? 'Search visitor, IP address or page' : 'Search visitor, location or page'} type="search" value={search} onChange={event => setSearch(event.target.value)}/>
        </div>
        <select aria-label="Visitor status" value={status} onChange={event => setStatus(event.target.value)}>
          <option value="all">All statuses</option><option value="active">Active</option><option value="inactive">Inactive</option>
        </select>
        {isFiltered && <button type="button" className="link" onClick={() => { setSearch(''); setStatus('all'); }}>Clear filters</button>}
      </div>
      {visible.length > 0 ? <div className="table-scroll" tabIndex={0} role="region" aria-label="Recent visitors">
        <table className="live-table"><thead><tr>{[collectIp ? 'Visitor / IP address' : 'Visitor', 'Current page', 'Device & browser', 'Activity', 'Status'].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{visible.map(row => <tr key={row.visitorId}>
          <td><button type="button" className="visitor-id" title={row.visitorId} onClick={() => setVisitor(row.visitorId)}><code>{shortId(row)}</code></button>
            <span className="cell-secondary location-cell" title={place(row)}><MapPin size={13} aria-hidden="true"/><span>{place(row)}</span></span>
            {collectIp && <code className="cell-secondary ip-cell" title={row.ipAddress}>{row.ipAddress || 'IP unavailable'}</code>}</td>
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
      {selected && <VisitorDetails key={selected.visitorId} row={selected} collectIp={collectIp} close={() => setVisitor(null)}/>}
    </section>
  </div>;
}
