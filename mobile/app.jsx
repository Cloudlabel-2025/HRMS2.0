import React, { Suspense, useState, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider } from '../src/lib/auth';
import { SettingsProvider } from '../src/lib/settings';
import { PersistentAppShell } from '../src/components/PersistentAppShell';
import BootstrapClient from '../src/components/BootstrapClient';
import { ParamsProvider, useNavigation, navigate, Redirect } from './navigation.jsx';
import { routes } from 'hrms:routes';
import '../src/app/globals.css';
import './mobile.css';
import { DEFAULT_SERVER } from '../desktop/backend.cjs';

function Screen() {
  useNavigation();
  const pathname = location.pathname.replace(/\/$/, '') || '/';
  const route = routes.find(item => item.pattern.test(pathname));
  if (!route) return <Redirect to="/dashboard"/>;
  const matches = pathname.match(route.pattern);
  const params = Object.fromEntries(route.parameters.map((key, index) => [key, decodeURIComponent(matches[index + 1])]));
  const Page = route.Component;
  let content = <ParamsProvider value={params}><Suspense fallback={<div className="p-4">Loading HRMS…</div>}><Page key={pathname}/></Suspense></ParamsProvider>;
  for (const Layout of [...route.layouts].reverse()) content = <Layout>{content}</Layout>;
  if (route.protected) content = <PersistentAppShell>{content}</PersistentAppShell>;
  return content;
}
class AppError extends React.Component {
  state = { error: null };
  static getDerivedStateFromError(error) { return { error }; }
  render() { return this.state.error ? <main className="p-4"><h2>HRMS could not open this screen</h2><p>{this.state.error.message}</p><p>Your saved local work is preserved.</p><button className="btn btn-primary" onClick={() => { this.setState({ error: null }); navigate('/dashboard'); }}>Return to dashboard</button></main> : this.props.children; }
}
export function renderApp(runtime) {
  window.fetch = runtime.fetch;
  const reload = () => window.dispatchEvent(new Event('hrms-app-reload'));
  window.hrms = { invoke: runtime.invoke, exportBackup: runtime.exportBackup, navigate: href => navigate(href, { replace: true }), reload, platform: 'android' };
  // Keep full-page redirects/reloads in the current UI inside the local app.
  const Root = () => {
    const [revision, setRevision] = useState(0);
    useEffect(() => { const listener = () => setRevision(value => value + 1); window.addEventListener('hrms-app-reload', listener); return () => window.removeEventListener('hrms-app-reload', listener); }, []);
    return <AppError><AuthProvider key={revision}><SettingsProvider><Screen/><BootstrapClient/></SettingsProvider></AuthProvider></AppError>;
  };
  document.addEventListener('click', event => {
    const anchor = event.target.closest?.('a[href]'); if (!anchor || event.defaultPrevented) return;
    const url = new URL(anchor.href, location.href);
    if (url.protocol === 'blob:' || anchor.hasAttribute('download') || (url.origin === location.origin && url.pathname.startsWith('/api/'))) {
      event.preventDefault();
      void (async () => {
        const response = await window.fetch(anchor.href); if (!response.ok) throw new Error('Download failed');
        const match = response.headers.get('content-disposition')?.match(/filename="?([^";]+)/);
        await runtime.native.shareFile({ name: anchor.download || match?.[1] || 'HRMS-download', type: response.headers.get('content-type') || 'application/octet-stream', data: Buffer.from(await response.arrayBuffer()).toString('base64') });
      })().catch(error => alert(error.message));
    } else if (url.origin === location.origin && url.pathname.startsWith('/uploads/')) { event.preventDefault(); window.open(DEFAULT_SERVER + url.pathname + url.search,'_blank','noopener'); }
    else if (url.origin === location.origin) { event.preventDefault(); navigate(url.href); }
  });
  const images = () => { for (const image of document.querySelectorAll('img[src^="/uploads/"]')) image.src = DEFAULT_SERVER + image.getAttribute('src'); };
  new MutationObserver(images).observe(document.getElementById('root'),{childList:true,subtree:true,attributes:true,attributeFilter:['src']});
  createRoot(document.getElementById('root')).render(<Root/>);
}
