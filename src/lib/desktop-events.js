import { AsyncLocalStorage } from 'node:async_hooks';

// Existing attendance handlers may publish while replaying a local day. Hold
// those frames until its business writes and idempotency receipt commit.
export const desktopEvents = new AsyncLocalStorage();
// Only the authenticated desktop replay sets this scope. Request bodies cannot
// select which open attendance day the normal clock handlers operate on.
export const desktopReplay = new AsyncLocalStorage();
