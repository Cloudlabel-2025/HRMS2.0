'use client';
import { useEffect, useState } from 'react';

export default function DesktopSyncControl() {
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const [details, setDetails] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (!window.hrms) return;
    const update = () => window.hrms.invoke('status').then(setStatus).catch(() => {});
    update();
    const interval = setInterval(update, 5000); // IPC / SQLite only: no cloud polling.
    const online = () => { window.hrms.invoke('retryRequests').then(setStatus).catch(() => {}); };
    window.addEventListener('online', online);
    const pending = event => { setMessage(event.detail.message); setDetails(true); update(); };
    window.addEventListener('hrms-desktop-pending', pending);
    return () => { clearInterval(interval); window.removeEventListener('online', online); window.removeEventListener('hrms-desktop-pending', pending); };
  }, []);
  if (!status || status.locked) return null;
  const sync = async () => {
    setBusy(true); setMessage('');
    try {
      const waits = [];
      document.activeElement?.blur();
      window.dispatchEvent(new CustomEvent('hrms-before-sync', { detail: { waitUntil: promise => waits.push(promise) } }));
      await Promise.all(waits);
      const result = await window.hrms.invoke('sync'); setStatus(result);
      if (result.lastError || result.conflicts?.length) { setMessage(result.lastError || 'Some records need review. Your local copy is preserved.'); setDetails(true); }
      else window.location.reload();
    } catch (error) { setMessage(error.message); setDetails(true); }
    finally { setBusy(false); }
  };
  return <>
    <div className="d-flex align-items-center gap-2" data-desktop-sync>
      <button className="btn btn-sm btn-outline-secondary" onClick={() => setDetails(true)} title="Local storage and synchronization status">{status.pending || status.dirtyDays ? `${status.pending || status.dirtyDays} pending` : 'Saved locally'}</button>
      <button className="btn btn-sm btn-primary" onClick={sync} disabled={busy}>{busy ? 'Syncing…' : 'Sync Now'}</button>
    </div>
    {details && <div className="modal show d-block" role="dialog" aria-modal="true" aria-label="Desktop sync status" style={{ background: 'rgba(0,0,0,.45)', zIndex: 10010 }}><div className="modal-dialog modal-dialog-centered"><div className="modal-content">
      <div className="modal-header"><h5 className="modal-title">Local storage & sync</h5><button className="btn-close" aria-label="Close" onClick={() => setDetails(false)} /></div>
      <div className="modal-body"><p>Attendance and work save on this device. Clock-out or Sync Now uploads them. Leave and permission requests try immediately.</p>
        <p className="text-muted">Other HRMS features use their existing online workflows. Previously downloaded views remain available locally.</p>
        <p>Queued uploads: <strong>{status.pending}</strong> · Days with local changes: <strong>{status.dirtyDays}</strong></p>
        <p>Last sync: {status.lastSync ? new Date(status.lastSync).toLocaleString() : 'Not yet synchronized'}</p>
        {(message || status.lastError) && <div className="alert alert-warning">{message || status.lastError}</div>}
        {status.conflicts?.map(row => <div className="alert alert-warning" key={row.id}>{row.kind}: {row.error}</div>)}
      </div><div className="modal-footer"><button className="btn btn-outline-secondary" onClick={() => window.hrms.exportBackup()}>Export local backup</button><button className="btn btn-primary" onClick={sync} disabled={busy}>Sync Now</button></div>
    </div></div></div>}
  </>;
}
