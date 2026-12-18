# HRMS Desktop for Windows

An employee workspace that runs from local files and stores work in SQLite. It does not load the live website inside a window. MongoDB remains central and is accessed only by authenticated server APIs. No MongoDB URI, JWT secret, SMTP password or `.env` file is included in the installer.

## Build and run

Requirements: Windows x64, Node 22.13+ and npm. Install dependencies with `npm ci`.

```
npm run desktop:dev
npm run desktop:test
npm run desktop:build
```

The installer is `desktop-release/HRMS-Desktop-Setup-1.0.0.exe`. The `win-unpacked/HRMS Desktop.exe` directory is also runnable. This initial installer is unsigned; a company code-signing certificate can be configured for distribution.

Deploy the web application with `/api/desktop/snapshot` and `/api/desktop/sync` before signing into the EXE. The default server is `https://hrms-2-0-one.vercel.app`; the online sign-in form accepts another HTTPS origin. MongoDB must support transactions (Atlas or a replica set).

## Employee workflow

1. Sign in online using the existing employee email/password and choose a 6–12 digit app PIN. First-login password setup and required late-logout actions must be completed on the web application first.
2. Unlock the downloaded account with the PIN while offline. Offline access expires seven days after the last successful authenticated sync. No password or central database credentials are saved locally.
3. Clock in, record tasks, day notes and configured breaks. Edits save locally; typing is saved after a short 450 ms pause and before navigation/clock-out. The screen indicates when saving finishes.
4. Clock out to save the completed day and attempt uploading pending attendance. If the server is unavailable, the saved queue remains on disk across restarts. Opening or unlocking does not upload unfinished attendance automatically.
5. Leave and permission requests save locally and attempt submission immediately. Offline requests retry on unlock, when connectivity returns, or with Sync Now. Pending upload is distinct from a submitted/approved request. Server policy/date checks can reject an offline request if it is no longer valid when received.
6. Sync Now sends all pending operations, including an open attendance day, and downloads updates. It does not create a clock-out. Later clock-out sends the next attendance revision.
7. View local and downloaded attendance, assigned tasks, leave/permission status and personal payslips. Download payslip PDFs offline. Administrative modules and approvals remain in the web HRMS, reachable through Open web HRMS.

The downloaded snapshot contains the employee's last 90 days of attendance, up to 100 leave requests/permissions/tasks, 24 payslips and schedules for yesterday through the next 14 days. Locally recorded days are retained. The app asks for a new sync when it has no downloaded schedule for a date. Attachments, profile administration, payroll execution and approval workflows remain online.

## Durability, privacy and conflicts

- SQLite uses WAL and FULL synchronous durability. Records, snapshots, PIN verification material and outbox payloads use AES-256-GCM; its random key is protected using Electron's asynchronous safeStorage API / Windows account protection. The database is under Electron's per-user `userData` directory, normally `%APPDATA%/HRMS Desktop/hrms.sqlite`. Preserve both `hrms.sqlite` and `storage.key`; they are not portable between Windows accounts. Do not delete application data to troubleshoot pending uploads.
- Every upload is persisted with a random immutable operation ID before sending. Central business writes and its unique per-user receipt commit in one MongoDB transaction. Replaying after a lost response returns the receipt without creating a second request or rewriting attendance. Receipts do not expire automatically.
- Server APIs verify active authentication on each sync and scope downloads to the signed-in employee, even for admins. PIN unlock is local access to cached data, not permission to bypass central authentication. Failed/expired/revoked central sessions cannot upload; sign in online again to renew them.
- Attendance retains the original device timestamps and the central receipt time. Existing shift, holiday, leave, permission, break and payroll calculations remain authoritative. Device clocks are not tamper-proof; server checks reject future timestamps and impossible elapsed durations.
- A server attendance version mismatch blocks the upload and keeps the original local copy. Export a personal JSON backup from History & sync for administrator reconciliation. The app never silently overwrites conflicting attendance. Backups intentionally contain personal records and should be kept private.
- There is no 30-second cloud polling or attendance event stream in the desktop app. Sync is action-driven. Local storage reduces recurring server work but does not remove hosting costs or central storage growth. Automatic scheduled web jobs continue to run centrally.

## Verification

`tests/desktop.test.cjs` exercises real SQLite persistence/restarts, lost acknowledgements, clock-out/manual sync, request submission, account isolation, expiry and conflicts using a controlled transport. `tests/desktop-api.test.mjs` starts an isolated MongoDB replica set and exercises the actual route handlers, authorization, server calculations, replay receipts, conflicts and transaction rollback. Tests do not use production MongoDB data.

A hidden Electron startup check is available after building the renderer:

```
node node_modules/electron/cli.js desktop --desktop-smoke
```

It initializes Windows-encrypted SQLite, loads local assets and checks the preload bridge and sign-in screen without making a live login request.
