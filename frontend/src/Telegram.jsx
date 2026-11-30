import React, { useEffect, useState } from 'react';
import { FileText, Send } from 'lucide-react';

const options = {
  newVisitor: 'New visitors',
  returningVisitor: 'Returning visitors',
  pageView: 'Page views',
  sessionEnded: 'Sessions ended',
};

export default function Telegram({ api, onSignOut }) {
  const [settings, setSettings] = useState(null);
  const [pairing, setPairing] = useState('');
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    const refresh = () => {
      api('/telegram', { signal: controller.signal }).then(result => {
        if (!controller.signal.aborted) setSettings(result);
      }).catch(error => {
        if (controller.signal.aborted) return;
        if (error.status === 401) onSignOut();
        else setError(error.message);
      });
    };
    refresh();
    const timer = setInterval(refresh, 4000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [api, busy, onSignOut]);

  async function change(url, method, body, message) {
    setBusy(true);
    setError('');
    setSaved('');
    try {
      const result = await api(url, { method, body });
      setSettings({ available: true, bot: result?.bot || null });
      if (result?.pairingLink || method === 'DELETE') setPairing(result?.pairingLink || '');
      if (method === 'PUT' || method === 'DELETE') setEditing(false);
      setSaved(message);
    } catch (error) {
      if (error.status === 401) onSignOut();
      else setError(error.message);
    } finally {
      setBusy(false);
    }
  }

  function connect(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const body = Object.fromEntries(new FormData(form));
    form.elements.token.value = '';
    change('/telegram', 'PUT', body, 'Bot saved. Pair a private chat to continue.');
  }

  function savePreferences(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const preferences = Object.fromEntries(Object.keys(options).map(option => [option, form.has(option)]));
    preferences.publicPaths = String(form.get('publicPaths')).split(/\r?\n/).map(path => path.trim()).filter(Boolean);
    const tz = String(form.get('timezone') || '').trim();
    if (tz) preferences.timezone = tz;
    change('/telegram/preferences', 'PATCH', preferences, 'Preferences saved.');
  }

  const bot = settings?.bot;
  return <div className="stack">
    {error && <p role="alert" className="error">{error}</p>}
    {saved && <p role="status" className="muted">{saved}</p>}
    {!settings && !error && <div className="panel empty">Loading Telegram settings…</div>}
    {settings && !settings.available && <section className="panel site-panel">
      <h2>Telegram is disabled</h2>
      <p className="muted">Set TELEGRAM_ENCRYPTION_KEY on your server and restart Observatory to enable this integration.</p>
    </section>}
    {settings?.available && <>
      {bot && <section className="panel site-panel stack">
        <div className="site-header">
          <div className="site-name"><span className="metric-icon blue"><Send size={17}/></span>
            <div><h2>@{bot.username}</h2>{bot.chatId && <p className="muted">Private chat {bot.chatId}</p>}</div>
          </div>
          <span className={bot.verified && !bot.mutedUntil ? 'pill online' : 'pill'}><span className="status-dot"/>{!bot.verified ? 'Pairing required' : bot.mutedUntil ? `Muted until ${new Date(bot.mutedUntil).toLocaleTimeString()}` : 'Connected'}</span>
        </div>
        {bot.error && <p className="error" role="alert">{bot.error}</p>}
        {!bot.verified && <div className="stack">
          <p className="muted">Open the one-time link in Telegram and press Start from the private account that should receive alerts.</p>
          <div className="site-actions">
            {pairing && <a className="primary" target="_blank" rel="noreferrer" href={pairing}>Open Telegram</a>}
            <button className="secondary" disabled={busy} onClick={() => change('/telegram/pairing', 'POST', undefined, 'New pairing link created.')}>Generate pairing link</button>
          </div>
        </div>}
        <div className="site-actions">
          <button className="secondary" disabled={busy} onClick={() => { setEditing(!editing); setSaved(''); }}>{editing ? 'Cancel replacement' : 'Replace credentials'}</button>
          <button className="danger" disabled={busy} onClick={() => {
            if (window.confirm('Disconnect this bot and discard its pending alerts?')) change('/telegram', 'DELETE', undefined, 'Bot disconnected.');
          }}>Disconnect</button>
        </div>
      </section>}
      {(!bot || editing) && <section className="panel site-panel">
        <h2>{editing ? 'Replace Telegram credentials' : 'Connect a Telegram bot'}</h2>
        <p className="muted">Create a dedicated bot with BotFather. Enter a private chat ID or leave it blank to use the chat that opens the pairing link.</p>
        <form className="site-form" autoComplete="off" onSubmit={connect}>
          <label>Bot token<input name="token" type="password" autoComplete="off" maxLength={100} required/></label>
          <label>Private chat ID (optional)<input name="chatId" inputMode="numeric" maxLength={16}/></label>
          <button className="primary" disabled={busy}>Save bot</button>
        </form>
      </section>}
      {bot && <section className="panel site-panel">
        <div className="site-name"><span className="metric-icon violet"><FileText size={18}/></span><div>
          <h2>Notification preferences</h2><p className="muted">Alerts include location, device, attribution, and session activity. The visitor link opens the authenticated dashboard.</p>
        </div></div>
        <form className="stack mt-3" key={bot.username} onSubmit={savePreferences}>
          <div className="grid gap-3 sm:grid-cols-2">{Object.entries(options).map(([id, label]) =>
            <label key={id} className="check telegram-option"><input type="checkbox" name={id} defaultChecked={bot.preferences[id]}/>{label}</label>)}
          </div>
          <label>Notification timezone
            <select name="timezone" defaultValue={bot.preferences.timezone || 'Asia/Kolkata'}>
              <option value="Asia/Kolkata">IST (Asia/Kolkata)</option>
              <option value="UTC">UTC</option>
              <option value="America/New_York">US Eastern (America/New_York)</option>
              <option value="Europe/London">UK (Europe/London)</option>
            </select>
          </label>
          <label>Public page paths
            <textarea name="publicPaths" rows={4} maxLength={6200} placeholder={'/pricing\n/docs'} defaultValue={bot.preferences.publicPaths.join('\n')} className="telegram-paths"/>
          </label>
          <p className="muted">Enter one exact public path per line. Other paths are shown as anonymous page labels. Include only paths that contain no personal information.</p>
          <div><button className="primary" disabled={busy}>Save preferences</button></div>
        </form>
      </section>}
    </>}
  </div>;
}
