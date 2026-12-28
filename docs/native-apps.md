# HRMS Windows app — mobile access retired

## Task corrections after clock-out (1.4.8)

Clock-out now waits for the latest worksheet draft to save before recording the
end of attendance. If saving fails, attendance remains open and the error is
shown. Unfinished work can still be Pending; employees can select Completed (or
another task status) afterward through the existing worksheet dropdown.

The EXE saves these closed-day corrections in encrypted SQLite even offline and
uploads them at Sync Now. The original clock-in/out times and immutable pending
uploads are retained. Downloaded closed days can also be edited; overnight
clock-out dates are preserved. Revision/version checks still reject concurrent
central edits. Automatic conflict recovery requires explicitly corrected task
statuses and completion metadata to already match online before adopting them.

Distribute `desktop-release/HRMS-Desktop-Setup-1.4.8.exe`. Existing 1.4.7 apps
receive it through automatic updates; earlier versions need one manual upgrade.

## Automatic Windows updates (1.4.7)

Versions through 1.4.6 need one manual upgrade to
`desktop-release/HRMS-Desktop-Setup-1.4.7.exe`. Close HRMS and install over it
using the same Windows account; do not uninstall or clear AppData. The stable
app ID, product name, per-user installer and encrypted database/key paths are
unchanged. Future releases download automatically after startup and every six
hours from the public Cloudlabel-2025/HRMS2.0 GitHub Releases feed. Employee PCs
need no GitHub account/token and update traffic does not use Vercel or MongoDB.

Downloads never restart an active work session. A verified downloaded update
installs when HRMS closes, or through **Saved locally / pending → Restart and
update**. Closing first flushes edited worksheet fields, drains in-flight local
writes and sync, applies due automatic clock-outs, and backs up every account's
SQLite records/outbox together with the Windows-protected storage key under
`%APPDATA%/HRMS Desktop/update-backups/`. SQLite's backup API includes WAL data;
the backup is integrity checked before the database closes. A failed save or
backup blocks installation and keeps HRMS open. Pending work does not have to
sync before updating. Recovery copies and immutable operation IDs are retained.

Offline/download errors leave the existing app usable and retry on a later
check/startup. The sync dialog shows the version, update progress, errors and
**Check for updates**. Only stable newer releases are accepted; installer SHA-512
checksums are verified by electron-updater. Windows binaries remain unsigned as
requested and managed Windows policies may still restrict installation.

Maintainers: increment `desktop/package.json`, run `npm run desktop:build`, run
the tests/package audit, commit and push the release code, then run
`npm run desktop:publish`. The publisher validates installer metadata/hashes,
creates a draft `v<version>` GitHub Release at the current commit, uploads the
EXE, blockmap, SHA-256 file and `latest.yml`, and only then publishes it as the
latest release. Incomplete uploads remain drafts. Already public versions are
immutable; publish a higher version for fixes. Publishing requires the
Cloudlabel-2025 maintainer credential; none is embedded in employee apps.

Test the real bundled downloader without installing anything:
`electron desktop/test-updates.cjs`. It uses a temporary profile and synthetic
HTTP feed, verifies the downloaded bytes/cache, and rejects a damaged update.

## Automatic pending-attendance recovery (1.4.6)

The EXE checks blocked attendance once after sign-in and again on a changed
local revision, reconnection or Sync Now. It can adopt a closed server day when
clock-in agrees and all local task text, remarks, notes and break times already
exist on the server. It accepts matching clock-outs, server closure of an open
local copy, an automatic deadline superseded by a saved server clock-out, and
impossible legacy session durations. Different valid manual clock-out times,
missing local work, changed notes/breaks, permissions and identity mismatches
stay blocked for review.

Recovery atomically archives the complete original day and immutable upload
operations before adopting the server record. These copies survive restart and
are included in Export local backup. It never overwrites central attendance or
silently submits archived work. Sync results distinguish uploads from automatic
reconciliation. Background checks stop after an unresolved conflict until local
changes, a new connection or an explicit sync, avoiding continual cloud polling.

## Windows 10 and Windows 11 distribution

Version 1.4.4 handles Windows `listen EACCES`/occupied-port errors with bounded
loopback-only retries and a readable failure message. It does not change firewall
or antivirus settings. Devices that deny all local listeners require IT review.

`npm run desktop:release` and `npm run desktop:build` both produce the unsigned
Windows x64 installer. No publisher signing certificate is required to build or
run it where device policy permits unsigned apps. Windows 10 and Windows 11
64-bit Intel/AMD PCs are supported by the bundled Electron runtime; 32-bit Windows
is not supported. See https://github.com/electron/electron#platform-support.
Version 1.4.5 installs for the current Windows user without elevation. Existing
SQLite data and saved accounts are retained during upgrades. The installer does
not change Windows security policy or guarantee acceptance on managed devices.

Mobile access has been disabled by the administrator. Employees should use
`desktop-release/HRMS-Desktop-Setup-1.4.8.exe`. The Windows app's local data
is preserved during upgrades.

`mobile-release/HRMS-Android-Disabled-1.4.1.apk` is a retirement update, not an
employee app. Its Android application is disabled in the manifest; its fallback
web entry contains no login, database or HRMS interface. Install it over the old
APK with the same signing key to disable that installation without clearing its
stored data. There is no remote installation/uninstall capability for unmanaged
phones. Previously installed APKs can still launch offline until this update is
installed or the old app is removed.

The backend proxy rejects Android/Dalvik/mobile user agents and Capacitor
origins with `MOBILE_APP_DISABLED`, while Windows/Electron traffic remains
permitted. This only takes effect on the live server after deployment. Client
headers identify the shipped apps; they are not cryptographic device attestation.
No employee account or Windows session is revoked by this policy.

Preserve any pending mobile work and export a backup before retirement. Removing
an old APK clears its local app data; installing the signed retirement update
retains it. The historical implementation notes below document the previous
mobile interface and the still-supported Windows offline/sync features.

## Previous native interface and sync behavior

Both apps connect to **https://hrms-2-0-gamma.vercel.app** and retain the current
HRMS screens, navigation, roles and online features. The mobile build imports
all 46 existing page components, including employee/profile/date routes and
nested admin layouts. It does not load a second interface from a remote website.

## Installation

- Windows 10/11 x64 installer: `desktop-release/HRMS-Desktop-Setup-1.4.8.exe` (unsigned by design; no signing certificate needed).
- Android access is retired; do not distribute previous enabled APKs.
- Sign in once online with the existing HRMS email/password. After restarting,
  choose your saved account and enter the same HRMS password. No separate PIN
  is needed. **Add another account** opens the first online sign-in for another user.
- Android 1.3.2 reserves space for camera cutouts, status bars and system gestures
  using Capacitor's safe-area values. Phone sync controls have a separate row
  with touch targets at least 44 CSS pixels high. Portrait and landscape
  layouts, narrow screens and simulated cutouts are covered by the UI harness.
- Saved sign-in checks with the server when reachable. Network failures allow
  local password verification during the seven-day offline access window.
  A server denial is never bypassed with the offline cache. Offline access
  renews after a successful online sign-in/sync.
- Version 1.2 PIN profiles require one online sign-in with the HRMS password
  to upgrade their saved credential. Existing local work remains intact.
- Windows upgrades retain local data. Sign in online at the new server address
  to carry an old server profile's pending work into the new backend. Existing
  operation IDs are preserved. A backend must recognize its previous address
  and return the same employee ID/email before local profiles are migrated.

## Saving and synchronization

Windows 1.4.3 automatically closes locally open attendance at the downloaded
shift end plus its `autoLogoutAfterShiftEnd` buffer (default six hours). This
includes overnight shifts. The schedule and timezone are saved with clock-in;
missing schedules are never guessed. The main process checks every 15 seconds,
on startup and after system resume, including while the user is signed out.
It atomically saves the deadline, unfinished work, closed breaks and upload
queue in SQLite. An existing manual clock-out is preserved.

The app cannot execute while the computer is off or the EXE is closed. On
reopening it catches up using the deadline, rather than the reopening time.
Pending automatic clock-outs retry at most once per minute with a valid active
account; a locked/expired profile must be signed in before uploading. The server
validates the configured deadline and applies its existing automatic attendance
and payroll rules. Deploy the matching desktop-sync API before distributing
this version; older servers reject the new automatic-clock-out field safely.

Windows 1.4.2 keeps the sync dialog open with a persisted success, partial, or
failure result, upload count, pending count and attempt time. “Last successful
sync” advances only when all attendance changes have synchronized. Manual Sync
Now retries blocked attendance using the original operation IDs, oldest date
first. Invalid timestamps and conflicting server attendance still require
review; retries never rewrite clock times or discard local work. Blocked rows
show their queued timestamps and other open server dates to help that review.

| Action | Behavior |
| --- | --- |
| Clock in, worksheet edits, notes, breaks | Saved locally without a cloud request |
| Clock out | Saved locally, then attempts to upload the pending attendance |
| Leave or permission submission | Saved locally and submitted immediately when connected |
| Offline leave or permission | Clearly shown as pending sync; retried when connectivity returns or during Sync Now |
| Sync Now | Saves pending worksheet edits, sends queued changes, downloads the latest personal snapshot and refreshes cached views |
| Payroll, approvals, administration, documents | Original online workflows; downloaded views are cached locally. Financial and approval commands are never blindly replayed |

Use Sync Now before switching devices. Conflicting server edits are preserved
and reported for review rather than overwritten. Sync receipts prevent duplicate
attendance or requests after a lost acknowledgement. The apps reduce cloud
requests; authentication, synchronization and shared online operations still use
the backend.

## Attendance on two devices

Clock in on one device and sync before changing devices. A new clock-in checks
the current personal server snapshot when reachable and adopts an existing
open attendance day. Work edits remain local until clock-out or Sync Now.
Two devices that have not uploaded their clock-ins can still record different
times while offline; those differences cannot be resolved by guessing which
time is correct.

Native sync and concurrent page reads share a single session-renewal request.
This avoids submitting the same rotating refresh token concurrently. If older
app versions have already invalidated the employee's sessions, reconnect and
sign in again on each device after updating; saved accounts and local work stay
on the device.

Version 1.4.0 adds attendance conflict recovery under **Saved locally / pending**.
After Sync Now downloads the central record, compare this device's times with
the server times. If the server times are correct, explicitly confirm and choose
**Use server attendance**. The app checks the server version again, atomically
archives the original local day and queued uploads, then follows the server
record on this device. It does not change central times, payroll or approvals.
The archive is included in **Export local backup**, survives restarts and stays
separate from new attendance uploads. An administrator must review/copy any
archived work that belongs in the official worksheet; it is not automatically
merged or marked submitted.

If the server times need correction, use the existing Timing requests/admin
review workflow before adopting them. If no matching server day exists, ask an
administrator to review the conflict. Do not uninstall or clear app data while
unsynced records are still on the device.

## Local data and packaging

Windows uses SQLite with encrypted records and a key protected by the Windows
user's credential store. Android uses SQLite WASM with the same store and sync
engine; each database image is encrypted with AES-GCM using an Android Keystore
key, then saved through Android AtomicFile. A successful local response waits
for durable native storage. A pending upload is persisted before any network
submission. Failed saves, corrupt files and conflicts do not clear saved data.

The apps contain no deployment `.env` files, MongoDB credentials or central
encryption keys. Uploaded HR files are excluded from installer assets. Document
links retain the original server workflows. An explicit local backup/export
uses a user-selected destination or Android's share/save dialog.

Keep the Android signing files in `.tools/signing/` backed up securely. They are
excluded from Git and from the APK, and are required to sign compatible updates.
The Windows installer is unsigned; a publisher warning may appear.

## Building and verification

```powershell
$env:NODE_OPTIONS='--use-system-ca'
npm run desktop:build
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/setup-android.ps1
npm run mobile:build
npm run mobile:test
npm run desktop:test
```

The setup script downloads a portable JDK and Android SDK into ignored
`.tools/`. Android production builds run native encryption unit tests and sign
the release APK with the local release key. Desktop builds use the existing
Next.js standalone interface. Android builds bundle the same components with a
local routing adapter for Next's client navigation APIs.

Hidden-window interface tests exercise the original login, dashboard, attendance
worksheet, offline clock-out, Sync Now and payroll screens. Android tests also
exercise a full interface restart and saved-account password unlock. SQLite tests cover
durability failures, immediate requests, new-server routing and duplicate
receipt recovery. Native encryption tests verify corruption/wrong-key rejection.
Saved-account tests check user isolation, password changes, server denials,
persisted attempt limits, and upgrades from PIN-based or older-server profiles.

These tests use synthetic employee data. Live backend health is checked
separately; they do not create attendance or payroll records in production.
