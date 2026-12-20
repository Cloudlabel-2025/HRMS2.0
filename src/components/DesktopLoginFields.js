'use client';
import { useEffect, useState } from 'react';

export default function DesktopLoginFields({ options, onChange }) {
  const [desktop, setDesktop] = useState(null);
  useEffect(() => {
    if (!window.hrms) return;
    window.hrms.invoke('status').then(status => { setDesktop(status); onChange(previous => ({ ...previous, desktopServer: status.server })); }).catch(() => {});
  }, []);
  if (!desktop) return null;
  return <div className="mb-3" data-desktop-login>
    <label className="form-label">HRMS server address</label>
    <input className="form-control mb-3" type="url" value={options.desktopServer || ''} readOnly={typeof window !== 'undefined' && window.hrms?.platform === 'android'} onChange={event => onChange(previous => ({ ...previous, desktopServer: event.target.value }))} required />
    <small className="text-muted">This account will be saved on this device. Next time, choose your account and use your HRMS password. No separate PIN is needed.</small>
  </div>;
}
