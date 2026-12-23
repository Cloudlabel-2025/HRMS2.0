'use client';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

async function flushLocalWork() {
  const waits = [];
  document.activeElement?.blur();
  window.dispatchEvent(new CustomEvent('hrms-before-sync', { detail: { waitUntil: promise => waits.push(promise) } }));
  await Promise.all(waits);
}

export default function DesktopSyncControl({onRefresh}) {
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const [details, setDetails] = useState(false);
  const [message, setMessage] = useState('');
  const [messageKind,setMessageKind]=useState('warning');
  const [confirmedRecovery, setConfirmedRecovery] = useState('');
  const [updateBusy,setUpdateBusy]=useState(false);
  const dialog = useRef(null);
  const automaticClockOuts=useRef(null);
  const refresh=useRef(onRefresh);refresh.current=onRefresh;
  const showDetails = details && status && !status.locked;
  useEffect(() => {
    if (!showDetails) return;
    const previousFocus = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    dialog.current?.querySelector('[aria-label="Close"]')?.focus();
    const onKeyDown = event => {
      if (event.key === 'Escape') { event.preventDefault(); setDetails(false); }
      if (event.key !== 'Tab') return;
      const buttons = [...(dialog.current?.querySelectorAll('button:not(:disabled),input:not(:disabled)') || [])];
      const first = buttons[0], last = buttons.at(-1);
      if (!first) { event.preventDefault(); dialog.current?.focus(); return; }
      if (!dialog.current.contains(document.activeElement) || event.shiftKey && document.activeElement === first) {
        event.preventDefault(); (event.shiftKey ? last : first).focus();
      } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener('keydown', onKeyDown, true);
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [showDetails]);
  useEffect(() => {
    if (!window.hrms) return;
    const update = () => window.hrms.invoke('status').then(result=>{
      setStatus(result);
      const signature=JSON.stringify([result.automaticClockOuts,result.recoveryCount]);
      if(!result.locked && automaticClockOuts.current!==null && signature!==automaticClockOuts.current)refresh.current?.();
      automaticClockOuts.current=result.locked?null:signature;
    }).catch(() => {});
    update();
    const interval = setInterval(update, 5000); // IPC / SQLite only: no cloud polling.
    const online = () => { window.hrms.invoke('retryRequests').then(setStatus).catch(() => {}); };
    window.addEventListener('online', online);
    const pending = event => { setMessage(event.detail.message);setMessageKind('warning'); setDetails(true); update(); };
    window.addEventListener('hrms-desktop-pending', pending);
    return () => { clearInterval(interval); window.removeEventListener('online', online); window.removeEventListener('hrms-desktop-pending', pending); };
  }, []);
  if (!status || status.locked) return null;
  const sync = async () => {
    setBusy(true); setMessage('');
    try {
      await flushLocalWork();
      const result = await window.hrms.invoke('sync'); setStatus(result);
      setMessage(result.lastSyncAttempt?.message || result.lastError || 'Sync finished. Check the result below.');
      setMessageKind(result.lastSyncAttempt?.status==='success'?'success':'danger');setDetails(true);onRefresh?.();
    } catch (error) { setMessage(error.message);setMessageKind('danger'); setDetails(true); }
    finally { setBusy(false); }
  };
  const recover = async row => {
    setBusy(true); setMessage('');
    try {
      await flushLocalWork();
      setStatus(await window.hrms.invoke('resolveConflict',{operationId:row.id,serverVersion:row.serverVersion,localRevision:row.localRevision}));
      window.location.reload();
    } catch(error) {
      setMessage(error.message);setMessageKind('danger');
      try {setStatus(await window.hrms.invoke('status'));} catch {}
    } finally {setBusy(false);setConfirmedRecovery('');}
  };
  const updateApp=async action=>{
    setUpdateBusy(true);
    try{
      if(action==='installUpdate')await flushLocalWork();
      setStatus(await window.hrms.invoke(action));
    }catch(error){setMessage(error.message);setMessageKind('danger');setDetails(true);}
    finally{setUpdateBusy(false);}
  };
  return <>
    <div className="d-flex align-items-center gap-2" data-desktop-sync>
      <button className="btn btn-sm btn-outline-secondary" onClick={() => setDetails(true)} title="Local storage and synchronization status">{status.pending || status.dirtyDays ? `${status.pending || status.dirtyDays} pending` : 'Saved locally'}</button>
      <button className="btn btn-sm btn-primary" onClick={sync} disabled={busy}>{busy ? 'Syncing…' : 'Sync Now'}</button>
      {status.update?.phase==='ready' && <button className="btn btn-sm btn-outline-success" onClick={()=>setDetails(true)}>Update ready</button>}
    </div>
    {showDetails && createPortal(<div className="hrms-sync-overlay" data-sync-overlay onClick={event => { if (event.target === event.currentTarget) setDetails(false); }}>
      <section ref={dialog} className="hrms-sync-dialog" role="dialog" aria-modal="true" aria-labelledby="hrms-sync-title" tabIndex={-1}>
      <div className="hrms-sync-header"><h5 id="hrms-sync-title" className="m-0">Local storage & sync</h5><button type="button" className="btn-close" aria-label="Close" onClick={() => setDetails(false)} /></div>
      <div className="hrms-sync-body"><p>Attendance and work save on this device. Clock-out or Sync Now uploads them. Leave and permission requests try immediately.</p>
        {busy && <p role="status" aria-live="polite">Saving on this device and checking the server…</p>}
        <p className="text-muted">Other HRMS features use their existing online workflows. Previously downloaded views remain available locally.</p>
        {status.update && status.update.phase!=='disabled' && <div className="alert alert-info" data-desktop-update role="status" aria-live="polite">
          <strong>HRMS {status.update.currentVersion}</strong><p className="mb-2">{status.update.message}{status.update.phase==='downloading'?` ${status.update.percent}%`:''}</p>
          <small className="d-block mb-2">Updates keep saved accounts, pending uploads and recovery copies on this Windows account. An encrypted local backup is made before installation.</small>
          <button type="button" className="btn btn-sm btn-outline-primary" disabled={updateBusy || busy || ['checking','downloading'].includes(status.update.phase)} onClick={()=>updateApp(status.update.phase==='ready'?'installUpdate':'checkUpdate')}>{updateBusy?'Please wait…':status.update.phase==='ready'?'Restart and update':'Check for updates'}</button>
        </div>}
        <p>Queued uploads: <strong>{status.pending}</strong> · Days with local changes: <strong>{status.dirtyDays}</strong></p>
        <p>Last successful sync: {status.lastSync ? new Date(status.lastSync).toLocaleString() : 'Not yet synchronized'}</p>
        {status.lastSyncAttempt && <div data-sync-result className={`alert ${status.lastSyncAttempt.status==='success'?'alert-success':status.lastSyncAttempt.status==='running'?'alert-info':'alert-danger'}`} role="status" aria-live="polite">
          <strong>{status.lastSyncAttempt.status==='success'?'Sync successful':status.lastSyncAttempt.status==='partial'?'Sync partially completed':status.lastSyncAttempt.status==='running'?(status.syncing?'Sync in progress':'Previous sync interrupted'):'Sync failed'}</strong>
          <div>{status.lastSyncAttempt.message}</div>
          <small>Attempt: {new Date(status.lastSyncAttempt.finishedAt || status.lastSyncAttempt.startedAt).toLocaleString()}</small>
        </div>}
        {(message || status.lastError) && <div className={`alert alert-${message?messageKind:'warning'}`} role="alert">{message || status.lastError}</div>}
        {status.recoveryCount>0 && <div className="alert alert-info">{status.recoveryCount} recovery copy/copies preserve the original local records. Automatic recovery keeps server attendance when all local task text is already saved online. Other archived work may still need review. Export local backup to view the copies.</div>}
        {status.conflicts?.map(row => <div className="alert alert-warning" key={row.id} data-attendance-conflict={row.id}>
          <strong>{row.kind}{row.payload?.date?` · ${row.payload.date}`:''}</strong><p className="mb-2">{row.error}</p>
          {row.kind==='attendance' && <>
            <p className="mb-1">Queued clock-in: {row.queuedClockInAt?new Date(row.queuedClockInAt).toLocaleString():'Missing'}</p>
            <p>Queued clock-out: {row.queuedClockOutAt?new Date(row.queuedClockOutAt).toLocaleString():'Still open'}</p>
            {/Invalid device clock times/i.test(row.error) && <p>The saved timestamps need review: clock-out must follow clock-in, be within 36 hours, and not be in the future. Sync does not change recorded times automatically.</p>}
            {/Another attendance day is open/i.test(row.error) && <p>Resolve the older open day first{row.serverOpenDays?.length?`: ${row.serverOpenDays.map(day=>`${day.date} (${day.clockIn})`).join(', ')}`:'.'}. Sync Now retries attendance uploads in date order.</p>}
          </>}
          {row.kind==='attendance' && row.serverClockIn && row.serverVersion && row.localRevision!=null && <>
            <p className="mb-1">This device: {row.localClockIn || '—'} → {row.localClockOut || 'Still open'}</p>
            <p>Server: {row.serverClockIn} → {row.serverClockOut || 'Still open'}</p>
            <p>To change the official times, use Timing requests or ask an administrator. You can continue with the server attendance here and preserve this device's work in a recovery copy for review.</p>
            <label className="d-flex gap-2 align-items-start mb-3"><input type="checkbox" className="form-check-input flex-shrink-0" checked={confirmedRecovery===row.id} disabled={busy} onChange={event=>setConfirmedRecovery(event.target.checked?row.id:'')}/><span>Use these server times and save my device's work in a recovery copy.</span></label>
            <button type="button" className="btn btn-outline-primary" disabled={busy || confirmedRecovery!==row.id} onClick={()=>recover(row)}>Use server attendance</button>
          </>}
        </div>)}
      </div><div className="hrms-sync-footer"><button type="button" className="btn btn-outline-secondary" onClick={() => window.hrms.exportBackup()}>Export local backup</button><button type="button" className="btn btn-primary" onClick={sync} disabled={busy}>{busy?'Syncing…':'Sync Now'}</button></div>
      </section>
    </div>, document.body)}
  </>;
}
