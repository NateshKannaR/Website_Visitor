import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Activity, BarChart3, ChartNoAxesCombined, CircleHelp, Code2, Copy, Globe2, LayoutDashboard, LogOut, Plus, Radio, Send, X } from 'lucide-react';
import { io } from 'socket.io-client';
import Telegram from './Telegram.jsx';
import './style.css';

const Overview = lazy(() => import('./Overview.jsx'));
const number = new Intl.NumberFormat();
const ranges = { '24 hours': [1, 'hour'], '7 days': [7, 'day'], '30 days': [30, 'day'], '90 days': [90, 'week'], '12 months': [365, 'month'] };
const navigation = [[LayoutDashboard, 'Overview', 'overview'], [Radio, 'Live visitors', 'live'], [Globe2, 'Websites', 'websites'], [Send, 'Telegram', 'telegram']];
const textDate = value => value ? new Date(value).toLocaleString() : '—';
const liveDefaults = { active: 0, rows: [] };

async function api(url, { body, ...options } = {}) {
  const response = await fetch('/api' + url, {
    ...options, headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const result = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(result?.error || 'The request could not be completed.');
    error.status = response.status;
    throw error;
  }
  return result;
}

function Brand() {
  return <div className="brand"><span className="brand-icon"><Activity size={23}/></span><span>Observatory</span></div>;
}

function Auth({ onSignIn }) {
  const [enabled, setEnabled] = useState(false);
  const [register, setRegister] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { api('/auth/config').then(value => setEnabled(value.registration)).catch(error => setError(error.message)); }, []);
  async function submit(event) {
    event.preventDefault();
    setError('');
    setBusy(true);
    const body = Object.fromEntries(new FormData(event.currentTarget));
    try { onSignIn(await api('/auth/' + (register ? 'register' : 'login'), { method: 'POST', body })); }
    catch (error) { setError(error.message); }
    finally { setBusy(false); }
  }
  return <main className="auth-shell"><section className="panel auth-panel">
    <Brand/>
    <h1>{register ? 'Create your account' : 'Sign in'}</h1>
    <p className="muted">Access your website traffic dashboard.</p>
    {error && <p role="alert" className="error">{error}</p>}
    <form onSubmit={submit} key={String(register)} className="stack">
      <label>Email<input name="email" type="email" autoComplete="email" required/></label>
      <label>Password<input name="password" type="password" autoComplete={register ? 'new-password' : 'current-password'} minLength={12} required/></label>
      {register && <label>Registration key<input name="invite" type="password" required/></label>}
      <button className="primary" disabled={busy}>{busy ? 'Please wait…' : register ? 'Create account' : 'Sign in'}</button>
    </form>
    {enabled && <button type="button" className="link" onClick={() => { setRegister(!register); setError(''); }}>{register ? 'Back to sign in' : 'Create an admin account'}</button>}
  </section></main>;
}

function DateControls({ range, setRange, custom, setCustom }) {
  return <div className="filters">
    <select aria-label="Date range" value={range} onChange={event => setRange(event.target.value)}>
      {Object.keys(ranges).map(key => <option key={key}>{key}</option>)}<option>Custom</option>
    </select>
    {range === 'Custom' && <>
      <input aria-label="Start date" type="date" value={custom.from} onChange={event => setCustom({ ...custom, from: event.target.value })}/>
      <input aria-label="End date" type="date" value={custom.to} onChange={event => setCustom({ ...custom, to: event.target.value })}/>
      <select aria-label="Group visitors by" value={custom.unit} onChange={event => setCustom({ ...custom, unit: event.target.value })}>
        {['hour', 'day', 'week', 'month'].map(unit => <option value={unit} key={unit}>{unit[0].toUpperCase() + unit.slice(1)}</option>)}
      </select>
    </>}
  </div>;
}

function makeRange(range, custom) {
  if (range !== 'Custom') {
    const [days, unit] = ranges[range];
    const to = new Date();
    return { from: new Date(+to - days * 86_400_000), to, unit };
  }
  if (!custom.from || !custom.to) return null;
  const from = new Date(custom.from + 'T00:00:00Z');
  const to = new Date(+new Date(custom.to + 'T00:00:00Z') + 86_400_000);
  if (!Number.isFinite(+from) || !Number.isFinite(+to) || to <= from) return null;
  return { from, to, unit: custom.unit };
}

function Live({ data }) {
  return <section className="panel"><div className="section-heading">
    <div><h2>Visitor activity</h2><p className="muted">Up to 100 recent visitors from the past 24 hours</p></div>
    <span className="pill online"><span className="status-dot"/>{number.format(data.active)} active</span>
  </div>
  <div className="table-scroll"><table><thead><tr>{['Visitor ID', 'Location', 'Device / OS', 'Browser', 'Current page', 'Entry time', 'Last activity', 'Status'].map(label => <th key={label}>{label}</th>)}</tr></thead>
    <tbody>{data.rows.map(row => <tr key={row.visitorId}>
      <td><code title={row.visitorId}>{row.visitorId.slice(0, 8)}</code></td>
      <td>{[row.city, row.region, row.country].filter(Boolean).join(', ') || 'Unknown'}</td>
      <td>{[row.device, row.os].filter(Boolean).join(' / ')}</td><td>{row.browser}</td>
      <td><span className="page-cell" title={row.title ? row.title + ' · ' + row.url : row.url}>{new URL(row.url).pathname}</span></td>
      <td>{textDate(row.enteredAt)}</td><td>{textDate(row.lastActivity)}</td>
      <td><span className={'pill ' + (row.active ? 'online' : '')}><span className="status-dot"/>{row.active ? 'Active' : 'Inactive'}</span></td>
    </tr>)}</tbody></table></div>
    {!data.rows.length && <div className="empty">Visitor activity will appear after your tracker receives its first visit.</div>}
  </section>;
}

function Websites({ sites, refresh, openAnalytics }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState('');
  const [confirm, setConfirm] = useState(null);
  const [consent, setConsent] = useState(true);
  async function action(fn) {
    setBusy(true); setError('');
    try { await fn(); await refresh(); }
    catch (error) { setError(error.message); }
    finally { setBusy(false); }
  }
  function add(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const body = Object.fromEntries(new FormData(form));
    action(async () => { await api('/websites', { method: 'POST', body }); form.reset(); });
  }
  async function copy(site, snippet) {
    setError('');
    try { await navigator.clipboard.writeText(snippet); setCopied(site.trackingId); }
    catch { setError('Select the installation code and copy it manually.'); }
  }
  return <div className="stack">
    {error && <p className="error" role="alert">{error}</p>}
    <section className="panel site-panel"><h2>Connect a website</h2>
      <form onSubmit={add} className="site-form">
        <label>Website name<input name="name" placeholder="My website" maxLength={80} required/></label>
        <label>Website origin<input name="domain" placeholder="https://example.com" maxLength={300} required/></label>
        <button className="primary" disabled={busy}><Plus size={17}/> Add website</button>
      </form>
    </section>
    {sites.length > 0 && <label className="check"><input type="checkbox" checked={consent} onChange={event => { setConsent(event.target.checked); setCopied(''); }}/> Require consent before tracking</label>}
    {sites.map(site => {
      const snippet = `<script src="${location.origin}/tracker.js" data-website-id="${site.trackingId}"${consent ? ' data-consent="required"' : ''} defer></script>`;
      return <section key={site.trackingId} className="panel site-panel">
        <div className="site-header"><div className="site-name"><Globe2 size={20}/><div><h2>{site.name}</h2><span className="muted">{site.origin}</span></div></div>
          <span className={'pill ' + (site.enabled && site.lastSeen ? 'online' : '')}><span className="status-dot"/>{site.enabled ? site.lastSeen ? 'Receiving data' : 'Awaiting first visit' : 'Disabled'}</span></div>
        <p className="muted">Place the script before the closing head tag. {consent && 'Call VisitorTracker.setConsent(true) from your consent manager after the script loads.'}</p>
        <div className="snippet"><Code2 size={18}/><code>{snippet}</code><button className="secondary" onClick={() => copy(site, snippet)}><Copy size={15}/>{copied === site.trackingId ? 'Copied' : 'Copy'}</button></div>
        <div className="site-actions"><small className="muted">Last activity {textDate(site.lastSeen)}</small>
          <button className="secondary" onClick={() => openAnalytics(site.trackingId)}><BarChart3 size={16}/> Analytics</button>
          <button className="secondary" disabled={busy} onClick={() => action(() => api('/websites/' + site.trackingId, { method: 'PATCH', body: { enabled: !site.enabled } }))}>{site.enabled ? 'Disable' : 'Enable'}</button>
          <button className="danger" disabled={busy} onClick={() => setConfirm(site)}>Remove</button>
        </div>
      </section>;
    })}
    {confirm && <div className="dialog-backdrop"><section className="panel site-panel dialog" role="alertdialog" aria-modal="true" aria-labelledby="remove-title">
      <h2 id="remove-title">Remove {confirm.name}?</h2><p>Tracking stops immediately. Its collected data expires under the retention policy.</p>
      <div className="site-actions"><button className="secondary" autoFocus onClick={() => setConfirm(null)}>Cancel</button><button className="danger" disabled={busy} onClick={() => action(async () => { await api('/websites/' + confirm.trackingId, { method: 'DELETE' }); setConfirm(null); })}>Remove website</button></div>
    </section></div>}
  </div>;
}

function Dashboard({ user, onSignOut }) {
  const [tab, setTab] = useState(() => {
    const target = new URLSearchParams(location.search).get('tab');
    return navigation.some(item => item[2] === target) ? target : 'overview';
  });
  const [sites, setSites] = useState(null);
  const [selected, setSelected] = useState(() => new URLSearchParams(location.search).get('website') || '');
  const [range, setRange] = useState('7 days');
  const [custom, setCustom] = useState({ from: '', to: '', unit: 'day' });
  const [snapshot, setSnapshot] = useState(null);
  const [liveState, setLive] = useState(null);
  const [connected, setConnected] = useState(false);
  const [siteError, setSiteError] = useState('');
  const [trafficError, setTrafficError] = useState('');
  const [loggingOut, setLoggingOut] = useState(false);
  const [menu, setMenu] = useState(false);
  const site = sites?.find(item => item.trackingId === selected) || sites?.[0];
  const id = site?.trackingId;
  const trafficTab = tab === 'overview' || tab === 'live';
  const realtimeEnabled = user.realtime !== false;
  const refreshRef = useRef(null);
  const refreshSites = useCallback(async () => {
    try { setSites(await api('/websites')); setSiteError(''); }
    catch (error) { if (error.status === 401) onSignOut(); else setSiteError(error.message); throw error; }
  }, [onSignOut]);

  useEffect(() => { refreshSites().catch(() => {}); }, [refreshSites]);
  useEffect(() => {
    if (tab !== 'websites') return;
    refreshSites().catch(() => {});
    const timer = setInterval(() => refreshSites().catch(() => {}), 15_000);
    return () => clearInterval(timer);
  }, [tab, refreshSites]);

  useEffect(() => {
    if (!id || !trafficTab || !realtimeEnabled) return;
    const socket = io({ transports: ['websocket', 'polling'] });
    let queued;
    socket.on('connect', () => socket.timeout(5000).emit('website:subscribe', id, (error, status) => {
      setConnected(!error && Boolean(status?.ok));
      refreshRef.current?.();
    }));
    socket.on('connect_error', () => setConnected(false));
    socket.on('disconnect', () => setConnected(false));
    socket.on('activity', event => {
      if (event.trackingId !== id || queued) return;
      queued = setTimeout(() => { queued = undefined; refreshRef.current?.(); }, 1000);
    });
    socket.on('website:changed', () => refreshSites().catch(() => {}));
    return () => { clearTimeout(queued); socket.disconnect(); setConnected(false); };
  }, [id, trafficTab, realtimeEnabled, refreshSites]);

  useEffect(() => {
    if (!id || !trafficTab) return;
    let running = false;
    let pending = false;
    const controller = new AbortController();
    const signal = controller.signal;
    async function refresh() {
      if (running) { pending = true; return; }
      if (signal.aborted) return;
      running = true;
      try {
        const bounds = makeRange(range, custom);
        const livePromise = api('/websites/' + id + '/live', { signal });
        const query = bounds && new URLSearchParams({ from: bounds.from.toISOString(), to: bounds.to.toISOString(), unit: bounds.unit });
        const analyticsPromise = bounds && tab === 'overview' ? api('/websites/' + id + '/analytics?' + query, { signal }) : null;
        const [liveData, data] = await Promise.all([livePromise, analyticsPromise]);
        if (signal.aborted) return;
        setLive({ id, data: liveData });
        setSnapshot(data ? { id, range: bounds, name: range, custom, data } : null);
        setTrafficError('');
      } catch (error) {
        if (signal.aborted) return;
        if (error.status === 401) onSignOut();
        else if (error.status === 404) refreshSites().catch(() => {});
        else setTrafficError(error.message);
      } finally {
        running = false;
        if (pending) { pending = false; refresh(); }
      }
    }
    refreshRef.current = refresh;
    refresh();
    const timer = setInterval(refresh, 15_000);
    return () => { controller.abort(); clearInterval(timer); refreshRef.current = null; };
  }, [id, range, custom, tab, trafficTab, onSignOut, refreshSites]);

  function navigate(key) { setTab(key); setMenu(false); }
  async function logOut() {
    setLoggingOut(true);
    try { await api('/auth/logout', { method: 'POST' }); onSignOut(); }
    catch (error) { setSiteError(error.message); }
    finally { setLoggingOut(false); }
  }
  const realtime = liveState && liveState.id === id ? liveState.data : liveDefaults;
  const currentSnapshot = snapshot?.id === id && snapshot?.name === range && snapshot?.custom === custom ? snapshot : null;
  return <div className="shell">
    <aside className={menu ? 'sidebar open' : 'sidebar'}>
      <Brand/>
      <nav aria-label="Dashboard">{navigation.map(([Icon, label, key]) => <button className={tab === key ? 'nav-active' : ''} aria-current={tab === key ? 'page' : undefined} key={key} onClick={() => navigate(key)}><Icon size={19}/>{label}</button>)}</nav>
      <div className="account"><span title={user.email} className="truncate">{user.email}</span><button title="Sign out" aria-label="Sign out" disabled={loggingOut} onClick={logOut}><LogOut size={18}/></button></div>
    </aside>
    <main className="main">
      <header className="topbar"><button className="mobile-menu secondary" aria-expanded={menu} onClick={() => setMenu(!menu)}>{menu ? <X size={18}/> : <LayoutDashboard size={18}/>} Menu</button>
        <div className="breadcrumb"><ChartNoAxesCombined size={17}/> Analytics <span>/</span> {navigation.find(item => item[2] === tab)[1]}</div>
        {id && trafficTab && <span className={!realtimeEnabled || connected ? 'pill online' : 'pill'}><span className="status-dot"/>{realtimeEnabled ? (connected ? 'Live connection' : 'Reconnecting') : 'Live (15s poll)'}</span>}
      </header>
      <div className="content">
        <div className="page-heading"><div><h1>{tab === 'overview' ? 'Traffic overview' : navigation.find(item => item[2] === tab)[1]}</h1>
          <p className="muted">{tab === 'overview' ? 'Website performance and audience activity.' : tab === 'live' ? 'See who is browsing as visits happen.' : tab === 'telegram' ? 'Manage visitor alerts and your private Telegram chat.' : 'Manage tracking and installation for your websites.'}</p></div>
          {trafficTab && sites?.length > 0 && <div className="filters">
            <select aria-label="Website" value={id} onChange={event => setSelected(event.target.value)}>{sites.map(item => <option value={item.trackingId} key={item.trackingId}>{item.name}</option>)}</select>
            {tab === 'overview' && <DateControls {...{ range, setRange, custom, setCustom }}/>}
          </div>}
        </div>
        {siteError && <p role="alert" className="error">{siteError}</p>}
        {trafficError && trafficTab && <p role="alert" className="error">{trafficError}</p>}
        {tab === 'websites' ? <Websites sites={sites || []} refresh={refreshSites} openAnalytics={website => { setSelected(website); navigate('overview'); }}/>
          : tab === 'telegram' ? <Telegram api={api} onSignOut={onSignOut}/>
          : !sites ? <section className="panel empty">{siteError ? <button className="secondary" onClick={() => refreshSites().catch(() => {})}>Retry loading websites</button> : 'Loading websites…'}</section>
          : !id ? <section className="panel welcome"><CircleHelp size={27}/><h2>Connect your first website</h2><p className="muted">Add a website to get its tracking script and start collecting traffic.</p><button className="primary" onClick={() => navigate('websites')}><Plus size={18}/> Add website</button></section>
          : tab === 'overview' ? <Suspense fallback={<section className="panel empty">Loading traffic…</section>}>
            <Overview snapshot={currentSnapshot} realtime={realtime} range={range}/>
          </Suspense> : <Live data={realtime}/>}
      </div>
    </main>
  </div>;
}

function App() {
  const [user, setUser] = useState(undefined);
  const [error, setError] = useState('');
  const signOut = useCallback(() => setUser(null), []);
  const load = useCallback(() => {
    setError('');
    api('/auth/me').then(setUser).catch(error => error.status === 401 ? setUser(null) : setError(error.message));
  }, []);
  useEffect(load, [load]);
  if (error) return <main className="auth-shell"><section className="panel auth-panel"><Brand/><p role="alert" className="error">{error}</p><button className="secondary" onClick={load}>Retry</button></section></main>;
  if (user === undefined) return <main className="auth-shell"><p role="status">Loading Observatory…</p></main>;
  return user ? <Dashboard user={user} onSignOut={signOut}/> : <Auth onSignIn={setUser}/>;
}

createRoot(document.getElementById('root')).render(<App/>);
