import React, { createContext, useContext, useSyncExternalStore, useMemo, useEffect, Suspense, lazy } from 'react';
const Params = createContext({});
let revision = 0;
const listeners = new Set();
const emit = () => { revision++; for (const listener of listeners) listener(); };
window.addEventListener('popstate', emit);
export function navigate(href, options = {}) {
  const target = new URL(typeof href === 'string' ? href : href.pathname, location.href);
  if (target.origin !== location.origin || !['http:','https:'].includes(target.protocol)) { window.open(target.href, '_blank', 'noopener'); return; }
  history[options.replace ? 'replaceState' : 'pushState']({}, '', target.pathname + target.search + target.hash);
  emit(); if (options.scroll !== false) window.scrollTo(0, 0);
}
export function useNavigation() {
  return useSyncExternalStore(callback => { listeners.add(callback); return () => listeners.delete(callback); }, () => location.pathname + location.search + '|' + revision);
}
const router = { push: navigate, replace: href => navigate(href, { replace: true }), back: () => history.back(), forward: () => history.forward(), refresh: emit, prefetch: () => {} };
export const useRouter = () => router;
export function usePathname() { useNavigation(); return location.pathname; }
export function useSearchParams() { useNavigation(); return useMemo(() => new URLSearchParams(location.search), [location.search]); }
export const useParams = () => useContext(Params);
export function ParamsProvider({ value, children }) { return <Params.Provider value={value}>{children}</Params.Provider>; }
export function redirect(href) { queueMicrotask(() => router.replace(href)); return null; }
export default function Link({ href, children, onClick, replace, scroll, prefetch, ...props }) {
  return <a {...props} href={typeof href === 'string' ? href : href.pathname} onClick={event => {
    onClick?.(event); if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.button !== 0 || props.target === '_blank' || props.download != null) return;
    event.preventDefault(); navigate(href, { replace, scroll });
  }}>{children}</a>;
}
export function dynamic(loader, options = {}) {
  const Component = lazy(loader);
  return function DynamicComponent(props) { return <Suspense fallback={options.loading ? React.createElement(options.loading) : null}><Component {...props}/></Suspense>; };
}
export function Redirect({ to }) { useEffect(() => router.replace(to), [to]); return null; }
