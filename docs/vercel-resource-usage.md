# Vercel resource usage investigation — 18 December 2026

The signed-in CloudLabel Vercel team reports a Fluid Active CPU pause beginning
24 November, with the pause ending on 24 December. Its current 30-day view shows
approximately 55 CPU minutes and 69 GB-hours; these are rolling-window values,
not the original threshold-crossing totals. The available 12-hour function
observability window contains no requests. The newer production URL must be
checked separately; this team view does not establish its per-route usage.

There is no historical endpoint breakdown available from this investigation.
The causes below are confirmed code behavior, not measured percentages of the
team's past bill.

| Source | Previous behavior | Change |
| --- | --- | --- |
| Attendance events | An indefinitely open stream per attendance tab, with heartbeat timers. Events were process-local and unreliable across Vercel instances. | Web UI makes finite reads every minute while visible. Vercel never opens an indefinite stream, even if the optional self-hosted stream flag is enabled. Old clients receive a finite SSE control response with a five-minute browser retry delay. |
| Persistent shell | Notifications and announcements every 30 seconds; full administrators also fetched full pending HR requests. | Every two minutes, stopped while hidden/offline, no overlapping cycles, backoff on failed shell requests. |
| Weekly goal prompt | Every 30 seconds, including background tabs. | Every five minutes while visible; also checked immediately after a successful clock action. |
| Pending HR badge | Populated up to 100 requests, decrypted identity/profile fields and calculated permission feasibility for every pending permission. | Authenticated, role-checked count query with a status/type index; full HR request screen keeps its existing calculations. |
| Attendance refresh | Rewrote today's computed status on every read, advancing `updatedAt` even if unchanged. | Writes only changed status fields, using the loaded version to avoid overwriting a concurrent edit. Existing repair/auto-logout rules remain active. |
| Late alerts | Every team read could create another alert for the same three-day late sequence. | One alert per manager, employee and latest attendance date; sparse unique key prevents concurrent duplicates. Existing historical duplicates are preserved. |
| Retry badges | Downloaded and recalculated the employee's entire attendance history for task retry counts. | Scoped read selects only dates and task titles/types, skipping calendar repair and attendance calculations. |
| Pending permission join | Scanned pending requests across the organization for the returned dates, then fetched another roster. | Queries only identities/profiles already authorized in the attendance result. |
| MongoDB connections | Driver default maximum of 100 pooled connections per process. | Maximum 10, no minimum, idle sockets close after one minute. |

The two-minute shell interval means 75% fewer scheduled shell requests while
continuously visible (excluding initial loads and retries). The five-minute
weekly prompt interval means 90% fewer scheduled goal checks. These are request
frequency reductions, not forecasts of total CPU or memory savings. Other
employees' attendance may take up to a minute to appear; actions on the current
screen still update immediately. Polling preserves unsaved worksheet edits.

## Verification and release

- `npm run build` compiles the actual Next.js 16 production application.
- `node --test tests/resource-usage.test.mjs` exercises visibility/offline/focus
  behavior, non-overlapping requests, retry backoff, version-guarded status
  updates and real routes against a disposable MongoDB replica set.
- Repeated real attendance reads make zero attendance writes after any initial
  correction, preserve timestamps and produce one late alert. The badge counts
  120 requests without loading full request documents; employee access is denied.
- Existing desktop API tests cover receipt deduplication and attendance/leave/
  permission sync. Existing navigation, leave, shift and payslip tests also run.
- No production HR data or environment secrets are used by the new tests.

Only the Vercel optimization changes should be released for this task. Prepared
Render/Docker migration files and desktop server-migration changes are separate
unfinished work and are not required for this deployment.

After the team is allowed to resume, deploy the fix and reload existing browser
tabs. Confirm login, clock-in/out, permission ending, unsaved worksheet editing,
team attendance and HR-request badges. Compare CPU per invocation, provisioned
memory and invocation counts at comparable traffic for at least a working day.
The code does not clear a Vercel account pause or reset already-consumed quota.

Vercel counts provisioned memory until the last in-flight request finishes,
including I/O waits: https://vercel.com/docs/functions/usage-and-pricing
