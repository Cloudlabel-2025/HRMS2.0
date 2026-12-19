'use client';
import { useEffect, useState } from 'react';

export default function DesktopLoginFields({ options, onChange, onOffline, busy }) {
  const [desktop, setDesktop] = useState(null);
  useEffect(() => {
    if (!window.hrms) return;
    window.hrms.invoke('status').then(status => { setDesktop(status); onChange(previous => ({ ...previous, desktopServer: status.server })); }).catch(() => {});
  }, []);
  if (!desktop) return null;
  return <div className="mb-3" data-desktop-login>
    <label className="form-label">HRMS server address</label>
    <input className="form-control mb-3" type="url" value={options.desktopServer || ''} readOnly={typeof window !== 'undefined' && window.hrms?.platform === 'android'} onChange={event => onChange(previous => ({ ...previous, desktopServer: event.target.value }))} required />
    <label className="form-label">App PIN for offline access</label>
    <input className="form-control" data-desktop-pin type="password" inputMode="numeric" autoComplete="off" minLength={6} maxLength={12} pattern="[0-9]{6,12}" value={options.desktopPin || ''} onChange={event => onChange(previous => ({ ...previous, desktopPin: event.target.value }))} required />
    <small className="text-muted">Choose 6–12 digits when signing in online. Use the same PIN to unlock your saved account offline.</small>
    {desktop.hasAccount && <button type="button" className="btn btn-outline-primary w-100 mt-3" onClick={onOffline} disabled={busy}>Unlock saved account offline</button>}
  </div>;
}
