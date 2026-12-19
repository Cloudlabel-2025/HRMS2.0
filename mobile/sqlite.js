// Adapter for the same LocalStore SQL used by the desktop app. SQLite runs
// locally; the native plugin atomically persists the encrypted database image.
export class DatabaseSync {
  constructor() {
    if (!globalThis.__hrmsSqlDatabase) throw new Error('Local SQLite is not ready');
    this.database = globalThis.__hrmsSqlDatabase;
  }
  exec(sql) { const result = this.database.exec(sql); this.changed(); return result; }
  changed() { globalThis.__hrmsSqlGeneration = (globalThis.__hrmsSqlGeneration || 0) + 1; }
  prepare(sql) {
    const owner = this;
    const read = (parameters, many) => {
      const statement = owner.database.prepare(sql);
      try { statement.bind(parameters); const rows = []; while (statement.step()) { const row = statement.getAsObject(); if (!many) return row; rows.push(row); } return many ? rows : undefined; }
      finally { statement.free(); }
    };
    return { get: (...parameters) => read(parameters, false), all: (...parameters) => read(parameters, true),
      run(...parameters) { owner.database.run(sql, parameters); owner.changed(); return { changes: owner.database.getRowsModified() }; } };
  }
  close() { this.database.close(); }
}
