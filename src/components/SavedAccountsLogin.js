'use client';
import { useEffect, useState } from 'react';

export default function SavedAccountsLogin({ login, onResult, onModeChange }) {
  const [accounts,setAccounts]=useState([]),[selected,setSelected]=useState(''),[active,setActive]=useState(false);
  const [password,setPassword]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
  useEffect(()=>{
    if (!window.hrms) return;
    let cancelled=false;
    window.hrms.invoke('status').then(status=>{
      if (cancelled) return;
      const saved=status.accounts || [];setAccounts(saved);setSelected(saved[0]?.id || '');
      setActive(saved.length>0);onModeChange(saved.length>0);
    }).catch(()=>{});
    return ()=>{cancelled=true;};
  },[]);
  if (!accounts.length) return null;
  if (!active) return <button type="button" className="btn btn-outline-primary w-100 mb-3" onClick={()=>{setActive(true);onModeChange(true);}}>Choose a saved account</button>;
  const chosen=accounts.find(account=>account.id===selected);
  const submit=async event=>{
    event.preventDefault();setBusy(true);setError('');
    try {
      const result=await login('',password,{desktopSaved:true,desktopAccount:selected,desktopOffline:navigator.onLine===false});
      if (result.success) {setPassword('');onResult(result);} else setError(result.error);
    } catch (error) {setError(error.message);} finally {setBusy(false);}
  };
  return <section data-saved-accounts>
    <p className="mb-2" style={{fontSize:13,fontWeight:600}}>Choose your account</p>
    <div className="d-grid gap-2 mb-3" role="group" aria-label="Saved accounts">
      {accounts.map(account=><button type="button" key={account.id} data-saved-account={account.id} className={`btn text-start ${selected===account.id?'btn-outline-primary':'btn-outline-secondary'}`} aria-pressed={selected===account.id} disabled={busy} onClick={()=>{setSelected(account.id);setPassword('');setError('');}}>
        <strong className="d-block">{account.name}</strong><span style={{fontSize:12}}>{account.email}</span>
      </button>)}
    </div>
    <form onSubmit={submit}>
      <label className="form-label" htmlFor="saved-password">HRMS password</label>
      <input id="saved-password" data-saved-password className="form-control mb-2" type="password" autoComplete="current-password" value={password} onChange={event=>setPassword(event.target.value)} required disabled={busy}/>
      <small className="text-muted d-block mb-3">Use your usual HRMS password. Your email is already saved.</small>
      {chosen?.requiresOnline && <div className="alert alert-info py-2" style={{fontSize:13}}>Connect once to refresh this saved account.</div>}
      {error && <div className="alert alert-danger py-2" role="alert">{error}</div>}
      <button className="btn btn-primary w-100" type="submit" disabled={busy}>{busy?'Signing in…':'Sign In'}</button>
    </form>
    <button className="btn btn-link w-100 mt-2" type="button" disabled={busy} onClick={()=>{setActive(false);onModeChange(false);setPassword('');setError('');}}>Add another account</button>
  </section>;
}
