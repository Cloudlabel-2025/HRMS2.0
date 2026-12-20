# Project cleanup

The cleanup keeps the current web application, all existing HRMS modules and
the Windows/Android 1.3.0 installers. Import/reference checks identified unused
starter assets and isolated, abandoned deployment code. Reusable maintenance
tools and business-rule tests remain.

## Removed

- Windows installers 1.0.0, 1.1.0 and 1.2.0, their blockmaps and old checksums;
  Android APK 1.2.0 and its checksum.
- The obsolete separate desktop interface, the unpacked Windows build,
  Electron download archive, desktop interface staging, mobile test staging,
  Android build outputs and completed JDK/Android installer archives.
- Abandoned Render/Docker server staging and deployment files, its private
  scheduler endpoint/model/helpers and its two tests. Vercel's existing cron
  routes and `vercel.json` remain in use.
- Unreferenced starter CSS and Next/Vercel/file/globe/window SVGs.
- Old test-user deletion/reset scripts (`delete-karun`, `clean-all`,
  `force-clean`, `delete-all-test`, `db-clean`, `fix-seed`, `call-seed`,
  `uat-reset-and-seed`) and the employee-specific Stephen permission repair.
  These scripts were deleted as files; none was executed against a database.

The removed local files occupied 1,725,302,320 bytes (about 1.61 GiB).

## Retained

- Current versioned EXE/APK, their SHA-256 files and current Windows release
  metadata. Old artifact paths in the desktop guide now point to current
  build instructions instead of an obsolete release.
- Source, dependency lockfile, installed dependencies, Android SDK/JDK/Gradle,
  native build scripts and automated tests.
- `.tools/signing/`, private environment files, migration backups and uploaded
  HR documents/photos. These may contain important credentials or user data.
- Existing API routes, role checks, seed routes and reusable migration/repair
  scripts with current operational uses. A route is not unused merely because
  it is not imported by another JavaScript module.

Deleted generated directories are recreated by the normal build commands.
Cleanup does not change the live MongoDB database or installed users' local
SQLite databases. Installer binaries remain ignored by Git.

## Verification

- Production Next.js build passed after cleanup.
- All 133 regression tests passed.
- Android interface bundling passed with all 46 existing routes.
- Both retained 1.3.0 installer checksums match their pre-cleanup values.
