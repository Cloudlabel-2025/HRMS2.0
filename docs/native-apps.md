# HRMS Windows and Android apps

Both apps connect to **https://hrms-2-0-gamma.vercel.app** and retain the current
HRMS screens, navigation, roles and online features. The mobile build imports
all 46 existing page components, including employee/profile/date routes and
nested admin layouts. It does not load a second interface from a remote website.

## Installation

- Windows x64 installer: `desktop-release/HRMS-Desktop-Setup-1.3.1.exe`.
- Signed Android APK: `mobile-release/HRMS-Android-1.3.2.apk`.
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
