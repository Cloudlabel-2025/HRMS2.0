# Current HRMS in a Windows EXE

The EXE packages the existing Next.js HRMS interface from `src/app` and `src/components`. It uses the same login, dashboard, sidebar, attendance worksheet and every existing module. Native additions include saved accounts, a configurable server address and local-storage status / Sync Now in the existing topbar. Saved accounts use the existing HRMS password. See [the native app guide](../docs/native-apps.md) for current installers and Android instructions.

## Storage and hosting

SQLite is not mandatory for an EXE. A purely online wrapper could omit it, and IndexedDB is another local-storage option. This implementation keeps SQLite because the requested offline attendance and reliable upload queue require durable local storage. SQLite stores data on disk; it does not require a MongoDB server on each employee's PC. It is not a replacement for central MongoDB.

The EXE runs the compiled HRMS frontend locally through Next's standalone server on loopback. A protected loopback gateway handles API calls through encrypted SQLite or the original central APIs. MongoDB connections, signing secrets and email credentials remain central. The build excludes `.env` files and the UI process receives only a minimal environment without production credentials.

The full interface and every existing module are available inside the EXE. Shared operations such as approvals, payroll, employee administration, recruitment and finance retain their existing online workflows and server permissions. They are not executed against a second local business database. Previously downloaded API views can be read offline. Unvisited views need an initial online load; this is not a claim that every administrative operation works disconnected.

## Workflow

1. Sign in online using your HRMS email and password. Password setup, password recovery and required login actions use their original screens in the EXE.
2. Choose the saved account and enter the same HRMS password. No separate PIN is needed. Offline access expires seven days after a successful authenticated sync; only a protected password verifier is saved.
3. Use the existing attendance worksheet, task controls, breaks and notes. Its API saves write to local SQLite. The existing 800 ms task debounce and blur saves are retained. Clock timestamps preserve the original device instants.
4. Clock-out persists the completed day and attempts uploading pending changes. Failed uploads remain on disk across restarts. Opening the app does not automatically upload unfinished attendance.
5. Leave and permission requests save locally and attempt submission immediately. Offline requests are explicitly marked pending sync; they are not approved or delivered yet. They retry on Sync Now or network reconnection while the app is open. The central policy/date checks may reject a request that is no longer valid when it arrives.
6. Sync Now flushes the current attendance worksheet, uploads the queue, downloads changes and refreshes the existing screens. It can upload an open day without clocking out. The next clock-out sends the next version.
7. Other module actions use the original online endpoint immediately. Inputs are retained as local drafts on failure, with password/secret/token fields redacted. Payroll, approval and administrative commands are never blindly replayed after an outage: retry them in their original screen after checking current server data.

The initial personal snapshot includes 90 days of attendance, up to 100 requests/tasks, 24 payslips, settings and schedules through the next 14 days. Other permitted views are cached as they are opened. Existing PDF/Excel/document exports and multipart uploads retain their original formats. The desktop attendance event stream is disabled; repeated frontend polling reads SQLite instead of repeatedly hitting cloud functions. Sync or a successful online mutation invalidates affected cached views.

## Durability and conflicts

- SQLite uses WAL and FULL synchronous writes. Records and queue payloads use authenticated AES-256-GCM encryption. A random encryption key is protected with Electron's asynchronous safeStorage API / Windows account protection.
- Data lives under `%APPDATA%/HRMS Desktop/`, including `hrms.sqlite` and `storage.key`. Preserve both files. They are tied to the Windows account. Do not remove application data to resolve an upload problem.
- Each queued operation has a durable immutable UUID. Business writes and its unique per-user receipt commit in a single MongoDB transaction. A lost response can be retried without creating another request. Receipts do not expire automatically.
- Attendance uses the existing central shift, holiday, leave, permission and hours rules. Provisional local calculations reuse the existing pure helpers. Device clocks are not tamper-proof; central validation still applies.
- A changed server attendance version blocks the upload and preserves the local day. Automatic absent placeholders created by the daily sweep can be replaced by subsequently uploaded offline work. Human corrections are never silently overwritten.
- Team/admin views retain their server authorization and impersonation scope. Impersonation remains read-only. Cache namespaces are isolated by employee and impersonation, and a role/department scope change clears cached views during sync.
- Sync status and conflicts are available beside Sync Now. Export a personal backup there for administrator reconciliation. Backups contain personal data and must be kept private.
- The loopback gateway uses a random session capability, HttpOnly cookie and origin checks. Renderer code has no Node or direct database access.

## Build and test

For building, use Windows x64 with Node 22.17+ and npm. Install dependencies with `npm ci`. Employees installing the EXE do not need Node or MongoDB on their PCs.

```
npm run desktop:prepare
npm run desktop:interface
npm run desktop:test
npm run desktop:build
```

`desktop:interface` builds the same Next.js source as the web app with standalone output and stages the compiled interface without private environment files. `desktop:dev` builds it and launches Electron. `desktop:build` creates a versioned installer in `desktop-release/`; the version comes from `desktop/package.json`. The installer is unsigned. Generated staging folders and unpacked builds can be deleted after packaging; the build commands regenerate them.

The default server is `https://hrms-2-0-gamma.vercel.app`. It can be changed on the existing login screen. Central hosting must be available, with `/api/desktop/snapshot` and `/api/desktop/sync` deployed, before the first online sign-in. MongoDB must support transactions, as Atlas does. Desktop storage reduces recurring cloud work but does not remove hosting costs, central data growth or scheduled jobs.

The test suite exercises SQLite restart durability, encryption, replay, actual MongoDB transactions, policy enforcement, the current-interface API adapter, binary/multipart compatibility and loopback access controls. Tests use synthetic data and an isolated MongoDB replica set.

```
node node_modules/electron/cli.js desktop --desktop-smoke
node node_modules/electron/cli.js desktop/test-current-interface.cjs
```

These launch hidden tests of the real compiled HRMS interface, including login, the original dashboard/sidebar, the original attendance worksheet, offline clock-out, Sync Now and payroll navigation. They do not sign into the live app or change live records.
