import { Buffer } from 'buffer';
import { DesktopService } from '../desktop/service.cjs';
import { LocalStore } from '../desktop/store.cjs';
import { InterfaceBridge } from '../desktop/interface-bridge.cjs';
import { DEFAULT_SERVER } from '../desktop/backend.cjs';

export async function createMobileRuntime({ native, SQL, fetcher = window.fetch.bind(window), clock }) {
  const saved = await native.loadDatabase();
  globalThis.__hrmsSqlDatabase = new SQL.Database(saved.data ? Buffer.from(saved.data, 'base64') : undefined);
  globalThis.__hrmsSqlGeneration = 0;
  const store = new LocalStore(':memory:');
  let persisted = -1, persistence = Promise.resolve();
  const flush = () => {
    const result = persistence.catch(() => {}).then(async () => {
      const generation = globalThis.__hrmsSqlGeneration;
      if (generation === persisted) return;
      const bytes = globalThis.__hrmsSqlDatabase.export();
      await native.saveDatabase({ data: Buffer.from(bytes).toString('base64') });
      persisted = generation;
    });
    persistence = result; return result;
  };
  const rawTransport = async (url, { method, headers = {}, body }) => {
    await flush(); // No network submission can precede durable local storage.
    const outgoing = Object.fromEntries(['content-type','accept','x-impersonate'].filter(key => headers[key]).map(key => [key, headers[key]]));
    const reply = await native.request({ url, method, headers: outgoing, body: body ? Buffer.from(body).toString('base64') : '' });
    return { status: reply.status, headers: reply.headers || {}, body: Buffer.from(reply.body || '', 'base64') };
  };
  const transport = async (url, { method, body }) => {
    const reply = await rawTransport(url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : Buffer.from(JSON.stringify(body)) });
    let json; try { json = JSON.parse(reply.body.toString()); } catch { throw new Error('The HRMS server is unavailable. Your local work is preserved.'); }
    return { status: reply.status, json };
  };
  const service = new DesktopService({ store, transport, server: DEFAULT_SERVER, clock, resetSession: () => native.clearSession() });
  const bridge = new InterfaceBridge(service, rawTransport);
  const handle = async input => {
    const reply = await bridge.handle(input);
    await flush(); // The screen reports success only after native atomic save.
    return reply;
  };
  const fetchLocal = async (input, options) => {
    const request = new Request(typeof input === 'string' || input instanceof URL ? new URL(input, location.href) : input, options);
    const url = new URL(request.url);
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return fetcher(input, options);
    const reply = await handle({ url: url.pathname + url.search, method: request.method,
      headers: Object.fromEntries(request.headers), body: Buffer.from(await request.arrayBuffer()) });
    return new Response(reply.body.length ? new Uint8Array(reply.body) : null, { status: reply.status, headers: reply.headers });
  };
  const invoke = async (action, data) => {
    if (action === 'status' || action === 'state') return bridge.status();
    if (action === 'resolveConflict') return bridge.mutate(async () => {
      await service.resolveConflict(data); bridge.invalidate(); await flush(); return bridge.status();
    });
    if (action === 'sync' || action === 'retryRequests') return bridge.mutate(async () => {
      await service.sync({ requestsOnly: action === 'retryRequests' });
      if (action === 'sync') bridge.invalidate();
      await flush(); return bridge.status();
    });
    throw new Error('Unsupported app action');
  };
  const exportBackup = async () => {
    const state = service.state(); if (state.locked) throw new Error('Unlock the app first.');
    await native.shareFile({ name: 'HRMS-local-backup.json', type: 'application/json', data: Buffer.from(JSON.stringify({ exportedAt: new Date().toISOString(), userId: state.user._id, days: state.days, pending: state.pending, recoveryCopies: state.recoveryCopies })).toString('base64') });
  };
  await flush();
  return { store, service, bridge, flush, handle, fetch: fetchLocal, invoke, exportBackup, native };
}
