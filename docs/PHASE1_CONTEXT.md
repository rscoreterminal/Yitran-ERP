# Phase 1 code context

> Historical baseline: this brief describes the application before Phase 1A/1B changes. For current locations, field attendance, review, audit, and CSV behavior, use `README.md` and `PROJECT_OVERVIEW.md`.

This is a code-reading brief for the current Daymark attendance application. It describes the repository as it exists now; no feature implementation is included here. Paths below are repository-relative.

## 1. Persisted state shape

The top-level JSON object is currently:

```json
{
  "users": [],
  "records": [],
  "customHolidays": [],
  "passwordResetRequests": []
}
```

`emptyDatabase()` in `server.js` creates exactly those four arrays. `validateDatabase()` requires `users` and `records` to be arrays and adds `customHolidays` and `passwordResetRequests` as empty arrays if absent. There is no persisted `locations`, `auditLog`, or other collection today.

- **User (`users[]`)**: administrator objects have `id`, `name`, `username`, `role: "admin"`, `active`, `salt`, `passwordHash`, and `createdAt`. Employee objects have `id`, `name`, `role: "employee"`, `active`, `salt`, `passwordHash`, and `createdAt`; they do not normally have a username.
- **Attendance (`records[]`)**: one record per employee and Kolkata calendar date, with `employeeId`, `employeeName`, `date` (`YYYY-MM-DD`), `status` (currently `"On time"`), `checkIn` (object), and `checkOut` (initially `null`, later object). A check-in/out object contains `time` (Kolkata-formatted display time), `iso` (UTC ISO timestamp), `photo` (JPEG data URI), `locationId`, `locationName`, and rounded `distanceMeters`. The submitted device coordinates and accuracy are not stored.
- **Custom holiday (`customHolidays[]`)**: `{ "date": "YYYY-MM-DD", "name": "..." }`.
- **Password-reset request (`passwordResetRequests[]`)**: `employeeId`, `employeeName`, `code`, `codeHash`, `expiresAt` (epoch milliseconds), and `attempts`. The code is retained in state as well as its SHA-256 hash because the administrator UI displays the code.

Example of the actual attendance object shape created by `POST /api/attendance`. Values are illustrative and the selfie is shortened:

```json
{
  "employeeId": "EMP-005",
  "employeeName": "Example Employee",
  "date": "2026-11-28",
  "status": "On time",
  "checkIn": {
    "time": "09:00:00 am",
    "iso": "2026-11-28T03:30:00.000Z",
    "photo": "data:image/jpeg;base64,<shortened>",
    "locationId": "attendance-site-1",
    "locationName": "Attendance site 1",
    "distanceMeters": 42
  },
  "checkOut": null
}
```

After check-out, `checkOut` has the same field shape as `checkIn`. Existing persisted records should be treated as potentially older/partial data; the current UI uses optional chaining for some check-in/out fields.

## 2. Locations today

There is no location collection in persisted state. Both locations are hardcoded as `const LOCATIONS` near the top of `server.js`:

| Existing ID | Name | Coordinates | Radius |
|---|---|---|---:|
| `attendance-site-1` | Attendance site 1 | `23.842863, 91.276013` | 500 m |
| `attendance-site-2` | Attendance site 2 | `23.840653, 91.284947` | 500 m |

Each also has `address: "Agartala, Tripura"`. `distanceMeters(latitude1, longitude1, latitude2, longitude2)` in `server.js` implements the Haversine calculation with Earth radius `6_371_000` metres. `findAllowedLocation(latitude, longitude)` measures against every hardcoded location, sorts by distance, and returns the nearest location only if it is within that location's `radiusMeters`; otherwise it returns `null`.

Current code references:

- **Server definitions/checking:** `LOCATIONS`, `distanceMeters()`, and `findAllowedLocation()` in `server.js`.
- **Server configuration responses:** `GET /api/config` and `GET /api/bootstrap` each return a projected list of hardcoded locations (`id`, `name`, `address`, `latitude`, `longitude`, `radiusMeters`).
- **Server attendance:** `POST /api/attendance` calls `findAllowedLocation()`, and on a boundary failure recalculates/sorts distances across `LOCATIONS` to produce `nearestLocation`. Successful check-in/out entries save the chosen location ID/name and distance.
- **Browser configuration:** `bootstrap()` in `app.js` calls `/api/config` in its unauthenticated setup/login path (two source branches); it only uses `setupRequired` there. `openWorkspace()` calls `/api/bootstrap` and assigns `data.locations` to the global `locations`.
- **Browser display/collection:** `openWorkspace()` builds `#locationStatus` from the returned names but hardcodes the text `Within 500 m ...`. `api()` reads the `nearestLocation` error payload to append the nearest site name and distance to the error message. `currentLocation()` gets browser coordinates; `takeLivePhoto()` sends them with the photo and action to `/api/attendance`.
- **Markup/documentation:** `index.html` has the default `#locationStatus` text with the 500 m/either-location statement. `README.md` and `PROJECT_OVERVIEW.md` document the two sites and 500 m limit.

The browser does not perform geofence calculations. `currentLocation()` currently returns only latitude and longitude; it does not return `coords.accuracy`.

## 3. `POST /api/attendance`

Route implementation is in `handleApi()` in `server.js`. Successful responses are `201 { "record": <record> }`. It has no application-level `code` field in errors today; callers receive HTTP status plus `{ "error": "..." }`, with `nearestLocation` added only for the current outside-boundary failure.

Validation/state sequence:

1. `requireRole(request, response, "employee")` runs first. No valid user session yields `401 {"error":"Please sign in again."}`. A deactivated account or revoked/expired session yields `401 {"error":"This employee account is deactivated or its session has ended. Please sign in again."}` and expires the cookie. A non-employee (including an administrator) receives `403 {"error":"Administrator access is required for this action."}`.
2. `readRequestBody()` parses JSON. Invalid JSON receives `400 {"error":"Request body must be valid JSON."}`; a body over `MAX_BODY_BYTES` (1,500,000 bytes) receives `413 {"error":"Request is too large."}`.
3. `body.action` must equal `"check-in"` or `"check-out"`; otherwise `400 {"error":"Choose check-in or check-out."}`.
4. `body.photo` must be a string matching `^data:image/jpeg;base64,[A-Za-z0-9+/]+=*$` and be no longer than 1,000,000 characters; otherwise `400 {"error":"Take a live camera selfie to continue."}`.
5. `latitude` and `longitude` are converted with `Number()`, then checked finite and within latitude `[-90, 90]` and longitude `[-180, 180]`; failure is `400 {"error":"Allow location access to record attendance."}`.
6. `findAllowedLocation(latitude, longitude)` checks the geofence **before** checking whether the employee has already checked in/out. If outside both circles, response is `403`:
   ```json
   {
     "error": "You are outside the 500 m attendance area.",
     "nearestLocation": { "name": "Attendance site 1", "distanceMeters": 600 }
   }
   ```
   `nearestLocation` is the nearest of the two, and its distance is rounded to a whole metre. The actual name/distance depend on the request. There is no `OUTSIDE_BOUNDARY` code today.
7. `kolkataTimestamp()` obtains the server receive time, with date/time formatted for `Asia/Kolkata` and an ISO timestamp. The server finds the daily record by `employeeId` and this date.
8. For `"check-in"`, an existing `record.checkIn` causes `409 {"error":"You have already checked in today."}`. Otherwise a daily record is created with `status: "On time"`, a populated `checkIn`, and `checkOut: null`.
9. For `"check-out"`, missing same-day `record.checkIn` causes `409 {"error":"Check in before checking out."}`; an existing `record.checkOut` causes `409 {"error":"You have already checked out today."}`. Otherwise the server fills `record.checkOut`.
10. It calls `saveDatabase()` and returns `201 {"record": record}`.

No separate check-in/out status, mode, review, accuracy, or raw coordinates exist. Boundary validation occurs independently on each request, so today both check-in and check-out must each be inside a hardcoded site boundary.

## 4. Every API route

Authentication below refers to `requireRole()`. Public routes do not need a session. The common API JSON response headers are `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.

| Method and path | Auth/role | Request body | Response / relevant errors |
|---|---|---|---|
| `GET /api/config` | Public | None | `200 { setupRequired, locations }`. `setupRequired` is true if there is no user with role `admin`; `locations` is the hardcoded public projection. |
| `POST /api/setup` | Public, but only before any admin exists | `{ name, username, password }` | `201 { user }` and session cookie. `400` if name <2 chars, username invalid, or password <10 chars; `409 {"error":"Administrator setup has already been completed."}` if an admin exists (checked before and after password hashing). |
| `POST /api/login` | Public | `{ username, password, role? }`; `role` recognized only if exactly `admin` or `employee`, otherwise ignored | `200 { user }` and session cookie; `401 {"error":"The ID or password is incorrect."}` if no eligible active user or password mismatch. Admin username/email is matched to username; employee login is matched to ID. |
| `POST /api/logout` | Public; deletes session if cookie resolves | No body read/required | `200 {"ok":true}` and expired session cookie. |
| `GET /api/me` | Any valid active signed-in user | None | `200 { user }`, where public user is `{ id, name, username: user.username || null, role }`; `requireRole()` errors apply. |
| `GET /api/bootstrap` | Any valid active signed-in user | None | `200 { user, employees, passwordResetRequests, records, holidays, locations }`. Employees get only their records and empty employee/reset-request arrays; admins get all records, employee summaries, and unexpired reset requests with codes. Both get holidays and hardcoded locations. |
| `POST /api/password-reset/request` | Public | `{ employeeId }` | Always `200 { message: "If that employee account is active, a reset request has been sent to the administrator." }`. An active matching employee gets a 6-digit code unless a request is already unexpired; code expires in 15 minutes. |
| `POST /api/password-reset/complete` | Public | `{ employeeId, code, password }` | `200 { message: "Password changed. Sign in with the new password." }`; `400` with `"Choose a new password with at least 8 characters."`, `"That reset code is invalid or expired. Ask the administrator for a new code."`, or `"This employee account is not active."` as applicable. Five attempts are allowed; hashes are compared timing-safely. |
| `GET /api/admin/password-resets` | Admin | None | Removes expired requests, saves state, then `200 { passwordResetRequests: [{ employeeId, employeeName, code, expiresAt }] }`. |
| `POST /api/employees` | Admin | `{ id, name, password }` | `201 { employee: { id, name, active } }`; `400` for invalid ID/name/password; `409 {"error":"That employee ID is already in use."}`. |
| `PATCH /api/employees/:id` | Admin | `{ active: boolean }` | `200 { employee: { id, name, active } }`; `404 {"error":"Employee not found."}`; `400 {"error":"Choose whether this employee account is active."}`. Deactivation revokes that employee's sessions. |
| `DELETE /api/employees/:id` | Admin | None | Deletes the employee and reset requests, removes sessions, preserves attendance: `200 { ok: true, attendanceHistoryPreserved: true }`; `404 {"error":"Employee not found."}`. |
| `POST /api/holidays` | Admin | `{ date, name }` | `201 { holidays }`; `400 {"error":"Enter a holiday name and valid date."}`; `409 {"error":"A holiday is already set for that date."}`. |
| `DELETE /api/holidays/:date` | Admin | None | Removes matching custom holiday (no not-found error); `200 { holidays }`. |
| `POST /api/attendance` | Employee | `{ action, photo, latitude, longitude }` | See the ordered flow and exact errors in section 3; success `201 { record }`. Browser currently sends no accuracy. |

Unknown `/api/...` routes return `404 {"error":"API route not found."}`. Malformed JSON and oversized bodies use the body-reader errors above. Unexpected exceptions are logged server-side and return `500 {"error":"The server could not complete that request."}` unless the error has a status code.

## 5. Persistence layer

- `readDatabase()` selects JSON-file mode unless `DATABASE_URL` is set. Without it, `RENDER` causes startup failure rather than ephemeral storage. Local mode creates `DATA_DIRECTORY` and reads `data/attendance.json` by default, or `${DAYMARK_DATA_DIR}/attendance.json` if configured. A missing file means `emptyDatabase()`; malformed JSON or an invalid required structure throws and stops startup.
- With `DATABASE_URL`, the server creates a `daymark_app_state` table with `id SMALLINT PRIMARY KEY` constrained to `1` and `data JSONB NOT NULL`. It reads row `id = 1`; if absent, it imports the file database state (or empty state if no file) and inserts the initial JSONB row. A concurrent insert is handled with `ON CONFLICT DO NOTHING`, followed by rereading the row.
- `saveDatabase()` writes the **entire in-memory state**. File mode writes `attendance.json.tmp` synchronously with mode `0600`, then renames it to `attendance.json`. PostgreSQL mode upserts the full JSONB value. Neither backend has an explicit application-level write queue, transaction around the read-modify-write operation, version check, or merge strategy. PostgreSQL pool `max` is 1, but that serializes individual pool queries, not concurrent handler mutations to the shared in-memory object. The project docs recommend one server instance.
- Startup runs `readDatabase()` then listens. `validateDatabase()` is the only shape normalization: it checks `users` and `records`, and defaults the two legacy arrays. There is no schema version, location migration, record migration, or other startup data migration.

For the planned state additions, both validation/defaulting and any startup migration need to cover old JSON and JSONB documents. Do not rely on a save happening automatically: startup currently does not save normalized defaults.

## 6. Auth/session

- `sessions` is a process-local `Map`, not persisted in JSON/PostgreSQL. Tokens are 32 random bytes encoded as hex; the session value includes `userId` and `expiresAt` (and may include `revoked`). Sessions expire after eight hours. `requestSession()` renews the expiry on access and resolves the user from `database.users`.
- `sessionCookie()` sets `daymark_session=<token>; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`, and adds `Secure` for a TLS socket or `x-forwarded-proto: https`. Logout/deactivation clears or invalidates sessions.
- `requireRole(request, response, role)` is the single server authorization helper. It checks session/user, active/revoked status, then exact role when `role` is truthy. Its response is `401` for invalid sessions and `403` for role mismatch.
- Current admin routes call `requireRole(..., "admin")`: password-reset list, employee create/update/delete, and holiday create/delete. Attendance requires `"employee"`; bootstrap/me allow any signed-in role. Admin-only UI is not an authorization boundary; new endpoints must use the server helper too.

## 7. Frontend structure

- `index.html` supplies the auth forms, app shell/sidebar, page sections, dialogs, tables, and status regions. `app.js` is loaded with `defer`; it uses vanilla DOM APIs and delegated/direct event listeners, not a component/router framework.
- `openWorkspace()` loads `/api/bootstrap`, stores user/records/employees/holidays/reset requests/locations in globals, configures role-specific titles and visibility, calls `render()`, then selects the overview. `setPage(pageId)` toggles `.page.active`, updates the selected nav button and breadcrumb, and closes the mobile sidebar. The current page IDs are `overview`, `attendance`, `employees`, `holidays`; employee and holiday page navigation is also guarded in `setPage()`.
- `render()` calls the independent renderers. `renderTodayTable()` renders the overview's `#todayRows` table. `renderAllRecords()` renders the attendance-history `#allRows` table and attaches selfie-view handlers. `renderEmployeeTable()` renders the employee register. There is no separate employee-only status renderer; employees see their own filtered history through the shared attendance table.
- Admin UI visibility is toggled in `openWorkspace()` using `.admin-only` and `.employee-only` classes plus explicit `.stats-grid` and table-tool visibility. Several page sections and navigation entries have `.admin-only` in `index.html`; server-side role checks still enforce access.
- Camera/geolocation flow: `beginCameraAction(action)` opens camera dialog and starts `currentLocation()` in parallel with `getUserMedia()`. `currentLocation()` calls `navigator.geolocation.getCurrentPosition()` with high accuracy and returns latitude/longitude only. `takeLivePhoto()` captures a JPEG from the live video onto canvas, waits for the location promise, POSTs `{ action, photo, latitude, longitude }` to `/api/attendance`, updates the in-memory daily record, and renders. `stopCamera()`, `resetCameraDialog()`, and `reopenCamera()` manage stream cleanup/retake.
- Dynamic text/markup: `escapeHtml()` is used for many data-derived HTML templates, while status/error copy is often assigned with `textContent`. New location names, audit descriptions, rejection comments, and employee-visible review messages must follow that safe rendering pattern; do not interpolate untrusted text into markup without escaping.

## 8. Static files and security headers

`serveStatic(response, pathname)` in `server.js` serves only a fixed allowlist: `index.html`, `styles.css`, `app.js`, `holiday-lists.js`, `assets/company-mark.png`, and `assets/yitran-logo.png`. `/` maps to `index.html`; other paths are stripped of leading slashes and must exactly match the allowlist. It sets `Content-Type` from `CONTENT_TYPES`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`, and this current policy:

```text
default-src 'self'; img-src 'self' data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'
```

JSON responses from `sendJson()` set content type, `Cache-Control: no-store`, and `X-Content-Type-Options: nosniff`; they do not set the static CSP or `Referrer-Policy`.

The feature's self-hosted Leaflet JS/CSS/assets must be explicitly added to the static allowlist and served with correct MIME types. With ordinary Leaflet tile `<img>` requests, the CSP `img-src` must permit the chosen OpenStreetMap tile host (the current policy only permits same-origin and data images); update only the necessary directives. `script-src` is already same-origin compatible with locally hosted Leaflet. The current map spec also depends on external OSM tile delivery and attribution; it is not an entirely offline map.

## 9. CSV export

`exportCsv()` in `app.js` exports either the filtered records (when the Attendance page is active) or all currently loaded records. Current columns, in order, are:

`Date`, `Employee ID`, `Employee`, `Check-in`, `Check-in site`, `Check-out`, `Check-out site`.

It uses record date/identity and nested check-in/out time and `locationName`, wraps every field in double quotes, doubles embedded quotes, and downloads `daymark-attendance.csv`. There are two buttons (`#exportButton`, `#exportAllButton`) wired to the same function.

## 10. Existing tests or scripts

- `package.json` defines only `"start": "node server.js"`; it has no test, lint, or build script. Its runtime dependency is `pg`.
- Repository files include `start.bat` and `.vscode/launch.json` for starting the app. There is a `test-data/attendance.json` data file, but no project test runner or project-owned test files were found. Test files under `node_modules` belong to dependencies.
- No validation command is defined for this documentation-only step.

## 11. Risks and concrete impact points

### (a) Adding a `locations` collection

- `emptyDatabase()` and `validateDatabase()` in `server.js` must recognize/default the new collection. Existing state has no `locations`.
- `readDatabase()`/startup in `server.js` needs the idempotent legacy-site migration for both JSON and JSONB. Current `LOCATIONS` supplies the two seed values and their persistent IDs; preserving `attendance-site-1` / `attendance-site-2` is required because old punch objects refer to those IDs. A migration must not overwrite edits or reinsert sites after soft deactivation. The current startup does not persist defaults/migrations unless explicitly saved.
- `findAllowedLocation()` and the boundary-failure nearest-site calculation currently use `LOCATIONS`; both must use active state locations. `/api/config`, `/api/bootstrap`, and the attendance response path also use or expose the hardcoded list.
- `app.js` global `locations`, `/api/bootstrap` assignment, `openWorkspace()` location status string, and `index.html` default 500 m copy assume static names/radius. A single fixed "500 m" phrase will be wrong for configurable radii or heterogeneous zones.
- New map files cannot load until `serveStatic()` allowlisting and `CONTENT_TYPES` are updated. The CSP image source must permit OSM tile images; `styles.css` currently has no map layout rules.
- Location creation/update/deactivation must mutate one shared JSON document with non-queued full-state saves. If concurrent requests are in scope, current write semantics do not provide transaction/merge protection.

### (b) Adding attendance fields/statuses

- `POST /api/attendance` currently validates geofence before check-in/out state and stores data only inside the relevant nested punch. It creates a new daily record with fixed `status: "On time"`; server does not store raw coordinates or browser accuracy. Both check-in and check-out currently fail outside the boundary.
- `checkIn` and `checkOut` can be independently located and occur at different times/sites, but the spec says modes/review statuses are on "the record" while requiring checkout rules independently. The current record is a single daily object with nested events. A single top-level `mode`/`reviewStatus` cannot accurately represent an office check-in and field check-out (or vice versa). Resolve whether those fields and the review decision belong to each punch or to the whole day, and define aggregate status rules before implementation.
- There is no stable record `id`; daily lookup is by `(employeeId, date)`. Review routes must define how they identify one pending field event (likely the composite plus `"check-in"`/`"check-out"`), especially if both punches on one day are pending.
- `renderTodayTable()`, `renderAllRecords()`, `updateAttendanceControls()`, and `showRecordSelfies()` in `app.js` currently use attendance shape/status assumptions. The employee table has no Verified/Pending/Approved/Rejected label. New status rendering must default absent fields on old records to office/verified as specified.
- `exportCsv()` currently reads only nested times and site names. Requested review data needs an explicit mapping to columns, including which punch determines `mode`, reviewer and review timestamps/comments, and how both punch statuses are exported. `review.by`/`review.at` could supply reviewedBy/reviewedAt, but the record-level-vs-punch-level ambiguity remains.

### (c) Adding admin pages

- `index.html` needs navigation and page markup; `app.js` `setPage()` breadcrumb labels, admin page guard, `render()`, and `openWorkspace()` admin visibility/initialization need corresponding updates. A page may be hidden in the browser, but its API routes still need `requireRole(..., "admin")`.
- `styles.css` needs map, location editor/list, pending-review queue, and badge layouts, including responsive behavior.
- `server.js` must add protected endpoints and validation for locations, pending attendance, review decisions, and audit data. Existing IDs are composite for attendance and there is no generic CRUD or review helper.
- Existing UI builds some markup using `innerHTML`; new user-controlled names/comments/reasons must be escaped with `escapeHtml()` or inserted through `textContent`/DOM APIs, not directly interpolated.
- Append-only `auditLog` behavior is new; current `saveDatabase()` rewrites the full state and has no audit facility. Ensure every specified mutation and review decision appends a durable entry and do not expose mutable audit editing routes.

## 12. Differences from `README.md` and `PROJECT_OVERVIEW.md`

- `PROJECT_OVERVIEW.md` calls the application "dependency-free" in its summary, but `package.json` has the runtime dependency `pg`; README correctly instructs `npm install` and documents PostgreSQL.
- `PROJECT_OVERVIEW.md` says attendance includes approved location name and "coordinates context." The current record stores location ID/name and distance, but not the employee's submitted latitude/longitude, location centre, or accuracy. The proposed spec's coordinate and accuracy storage is genuinely new.
- `PROJECT_OVERVIEW.md` describes `/api/config` as returning configured locations; the current values are a hardcoded `LOCATIONS` constant, not admin-configured or persisted locations.
- `PROJECT_OVERVIEW.md` explicitly notes that `start.bat` prints `http://localhost:4000`; `server.js` defaults to port `3000`, and `start.bat` does not set `PORT`. The batch file's printed address is therefore wrong unless the environment supplies another port. README's run directions use port 3000.
- The docs accurately describe the current four persisted collections, two 500 m sites, and the absence of multi-instance/concurrent transaction guarantees. Neither doc describes the proposed location management, field attendance/review, or audit log because those features do not exist yet.

## Proposed implementation plan

This section is planning only; it does not implement the feature.

1. **State and migration — `server.js`:** add `locations` and `auditLog` defaults/validation in `emptyDatabase()` and `validateDatabase()`. Add a startup migration before `server.listen()` that seeds the two existing site IDs and coordinates exactly once when upgrading a state with no `locations` property; preserve existing configured rows and inactive rows. Define a migration actor/value for required `createdBy` because the feature spec does not state one. Persist a migration before accepting requests. Retain `LOCATIONS` only as migration seed data or replace it after migrating.
2. **Server geofence and attendance — `server.js`:** update `findAllowedLocation()` and nearest-location calculation to query active persisted circles and return both the nearest measurement and an optional matching boundary. Extend `POST /api/attendance` with finite/range validation for accuracy, explicit field-request/reason validation (10–300 characters), and an `OUTSIDE_BOUNDARY` response carrying nearest name/distance. Store the location coordinates, accuracy, nearest site/distance, mode, review status, reason, and event-specific review metadata with each check-in/check-out. Apply this independently to both actions. Preserve existing duplicate/check-out state rules and old record compatibility.
3. **Admin APIs and audit — `server.js`:** add admin-protected location list/create/update/active-toggle routes, with server-side validation for names (1–80 chars), latitude, longitude, radius (20–5000 m), supported `type: "circle"`, and boolean active state. Use soft deactivation only. Add admin endpoints for listing pending field events and approving/rejecting them; require a non-empty comment on rejection, record `{ by, at, comment }`, and append audit entries for location create/update/deactivate and each review decision. Define and document how reactivate actions are represented in audit.
4. **API bootstrap/config and data ownership — `server.js`, `app.js`:** return persisted public locations through `/api/config` and `/api/bootstrap` as appropriate; decide whether employees need active locations in bootstrap. Keep attendance/user data filtering intact. Add a consistent pending count source for the admin badge (either bootstrap or a dedicated endpoint).
5. **Locations and review UI — `index.html`, `app.js`, `styles.css`:** add admin-only Locations and Field Review pages/nav links, an active/inactive location list and editor, map-centre selection, radius/name controls, pending count badge, pending event details (selfie, map pin, nearest office/distance/reason), and approve/reject dialog/comment handling. Render user-supplied values escaped or with text nodes. Add employee-visible status labels, treating missing new fields as Verified/office for historical rows.
6. **Self-hosted Leaflet/static delivery — `assets/`, `server.js`, `index.html`, `styles.css`:** vendor the approved Leaflet distribution locally under `assets/`, add its JS/CSS/image files to the server's exact allowlist with correct MIME types, load only same-origin scripts/styles, and add narrowly scoped OSM tile image permission to the CSP. Include required tile attribution and comply with the OSM tile service usage policy. The map adds an external tile dependency even though Leaflet itself is self-hosted.
7. **CSV — `app.js`:** extend `exportCsv()` with the requested columns (`mode`, `reviewStatus`, `reviewedBy`, `reviewedAt`, `reviewComment`, `fieldReason`, `accuracy`) and define whether the values represent the selected punch or each of the two punches. Preserve CSV quoting and current filtering/download behavior.
8. **Focused tests — new project-owned test files and `package.json`:** add tests for migration idempotence/legacy IDs, geofence boundary and nearest-site behavior, attendance outside/field validation and independent check-out decisions, role enforcement/input validation, review transitions/audit entries, legacy display defaults, and CSV export shape. The project currently has no test script/framework, so choose a minimal test approach consistent with the server and add a documented test command.

### Spec points to resolve against the existing model

- **Punch-level versus day-level fields/reviews:** current storage is one daily record with nested check-in and check-out. The spec's independent boundary decision at check-out means a day can have mixed office/field modes and distinct review outcomes. Define per-punch review granularity and the employee-facing aggregate before designing routes or CSV values.
- **Review target identity:** there is no record ID. Use a composite employee/date plus punch action, or add a stable record/event ID and define migration behavior.
- **"Nearest location" for office attendance:** the feature requires storing nearest location/distance, while current code stores the nearest *allowed* location (which is also nearest because all entries are sorted). Preserve distinction between nearest active office and matched office if future boundary types/selection logic could differ.
- **Location update semantics:** the shape includes `createdAt`/`createdBy`/`updatedAt` but does not state which fields are editable, whether a name change affects old record display, or how updates are audited. Existing attendance stores a historical `locationName` snapshot, which should remain stable for past records.
- **Leaflet and tiles:** self-hosting Leaflet satisfies the no-CDN library requirement, but OSM tiles still need network access and a CSP exception. Clarify permitted tile endpoint and production tile policy if the app must avoid third-party requests.
- **Accuracy requirement:** the client browser currently sends no accuracy. The feature says to always store it but gives no acceptable maximum/required behavior if the browser reports poor or unavailable accuracy; define whether accuracy is informational or affects acceptance.
