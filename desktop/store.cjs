const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');

class LocalStore {
  constructor(filename, codec = { encode: JSON.stringify, decode: JSON.parse }) {
    this.db = new DatabaseSync(filename);
    this.codec = codec;
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS records(owner TEXT NOT NULL, key TEXT NOT NULL, value BLOB NOT NULL, PRIMARY KEY(owner,key));
      CREATE TABLE IF NOT EXISTS outbox(seq INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, value BLOB NOT NULL, status TEXT NOT NULL DEFAULT 'pending', error TEXT NOT NULL DEFAULT '', created TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS outbox_owner ON outbox(owner,status,seq);`);
  }
  get(owner, key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM records WHERE owner=? AND key=?').get(owner, key);
    return row ? this.codec.decode(row.value) : fallback;
  }
  put(owner, key, value) {
    this.db.prepare('INSERT INTO records(owner,key,value) VALUES(?,?,?) ON CONFLICT(owner,key) DO UPDATE SET value=excluded.value').run(owner, key, this.codec.encode(value));
  }
  list(owner, prefix) {
    return this.db.prepare('SELECT key,value FROM records WHERE owner=? AND substr(key,1,?)=? ORDER BY key DESC').all(owner, prefix.length, prefix).map(row => ({ key: row.key, value: this.codec.decode(row.value) }));
  }
  accounts() {
    return this.db.prepare("SELECT owner,value FROM records WHERE key='account'").all().map(row => ({ owner:row.owner, account:this.codec.decode(row.value) }));
  }
  removePrefix(owner, prefix) { this.db.prepare('DELETE FROM records WHERE owner=? AND substr(key,1,?)=?').run(owner, prefix.length, prefix); }
  migrateProfile(from, to) {
    // Called within the login transaction after authenticating the same user
    // on a backend that explicitly recognizes the previous origin.
    const rows = this.list(from, '').filter(row => !['account','snapshot','lastSync','cacheEpoch'].includes(row.key) && !row.key.startsWith('api-cache:'));
    for (const row of rows) {
      const existing = this.get(to, row.key);
      if (existing !== null && JSON.stringify(existing) !== JSON.stringify(row.value)) throw new Error('Both server profiles contain local data. Export a backup and reconcile the profiles before migrating.');
    }
    for (const row of rows) this.put(to, row.key, row.value);
    this.db.prepare('UPDATE outbox SET owner=? WHERE owner=?').run(to, from);
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  enqueue(owner, kind, payload, meta = {}) {
    const operation = { id: randomUUID(), kind, payload };
    this.db.prepare('INSERT INTO outbox(owner,id,kind,value,created) VALUES(?,?,?,?,?)').run(owner, operation.id, kind, this.codec.encode({ operation, meta }), new Date().toISOString());
    return operation.id;
  }
  pending(owner) {
    return this.db.prepare("SELECT * FROM outbox WHERE owner=? AND status!='synced' ORDER BY seq").all(owner).map(row => ({ ...row, ...this.codec.decode(row.value), value: undefined }));
  }
  finish(owner, id, result) {
    this.db.prepare("UPDATE outbox SET status='synced',error='',value=? WHERE owner=? AND id=?").run(this.codec.encode(result), owner, id);
  }
  operation(owner, id) {
    const row = this.db.prepare('SELECT status,error,value FROM outbox WHERE owner=? AND id=?').get(owner, id);
    return row ? { status: row.status, error: row.error, value: this.codec.decode(row.value) } : null;
  }
  failed(owner, id, error, blocked = false) {
    this.db.prepare('UPDATE outbox SET status=?,error=? WHERE owner=? AND id=?').run(blocked ? 'blocked' : 'pending', String(error).slice(0, 500), owner, id);
  }
  close() { this.db.close(); }
}
module.exports = { LocalStore };
