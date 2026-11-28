# Yitran ERP - Attendance Project Overview

## Project summary

Yitran ERP is a small Node.js employee attendance web application branded "Daymark" in the server and browser code. It provides separate administrator and employee experiences, live selfie check-in/check-out, admin-managed geofences, field attendance review, holiday management, employee account management, password resets, attendance history, and CSV export.

The application is intended to run locally or behind an HTTPS reverse proxy. Employee devices require HTTPS or localhost so that browser camera and geolocation APIs are available.

## Technology stack

- **Runtime:** Node.js 18 or newer
- **Backend:** Native Node.js HTTP server
- **Frontend:** HTML, CSS, and vanilla JavaScript
- **Storage:** Local JSON file at `data/attendance.json`; PostgreSQL JSONB via `DATABASE_URL` on Render
- **Password hashing:** Node.js `crypto.scrypt`
- **Sessions:** In-memory session map with HTTP-only cookies
- **Geolocation:** Browser Geolocation API
- **Camera:** Browser MediaDevices `getUserMedia` API
- **Office map:** Self-hosted Leaflet 1.9.4 with OpenStreetMap tiles

The server uses the `pg` npm package to connect to PostgreSQL when `DATABASE_URL` is configured.

## Repository structure

```text
Yitran-ERP/
├── app.js              Browser-side application logic and UI rendering
├── server.js           HTTP server, API routes, authentication, and persistence
├── index.html          Application markup and dialog structure
├── styles.css          Layout, components, and responsive styling
├── holiday-lists.js    2026 Tripura and Central Government holiday seed data
├── package.json        Node package metadata and start script
├── start.bat           Windows startup helper
├── README.md           Setup and usage instructions
├── .vscode/launch.json VS Code launch configuration
├── assets/             Yitran and company logo assets
└── data/               Runtime JSON database, excluded from Git
```

## Main components

### `server.js`

The backend is a single native Node.js HTTP server. It provides static-file delivery and JSON API endpoints.

Important server responsibilities include:

- First-run administrator setup
- Employee and administrator authentication
- Scrypt password hashing and verification
- HttpOnly, SameSite session cookies
- Role enforcement for administrator-only operations
- Employee account activation, deactivation, and deletion
- Employee password-reset requests and verification
- Holiday storage and merging
- Attendance record creation
- Haversine distance checks against active, persisted office locations
- Field attendance review and append-only audit entries
- Local JSON database reads and atomic writes, or PostgreSQL JSONB persistence
- Static file serving with security headers

The server listens on `0.0.0.0:3000` by default. It can be configured with the `HOST` and `PORT` environment variables. Locally, runtime data is stored in `data/attendance.json` by default or in a custom directory selected with `DAYMARK_DATA_DIR`. On Render, set `DATABASE_URL` to use persistent PostgreSQL storage; the server requires this setting on Render rather than silently using temporary local storage.

### `app.js`

The browser application handles:

- Sign-in and administrator setup
- Employee and administrator role switching
- Session/bootstrap checks
- Role-based page visibility
- Employee, attendance, and holiday rendering
- Employee directory search by partial name, ID, phone number, or email
- Employee profile pictures, initials-based avatar fallback, and role-protected picture updates
- Administrator profile editing for display name and sign-in username
- Live camera capture
- Browser geolocation
- Camera preview, retake, selfie preview, and form dialogs
- Employee password-reset flow
- Employee account actions
- Holiday calendar and upcoming day-off rendering
- Office location map/editor, field review queue, and audit activity
- CSV report export
- Periodic session/reset-request refresh

### `index.html`

`index.html` defines the authentication screen and the role-based workspace. It includes:

- Overview
- Attendance records
- Employee register
- Holidays and Sundays
- Password-reset UI
- Administrator setup form
- Live camera dialog
- General form dialog
- Field attendance and review dialogs
- Toast notifications

### `holiday-lists.js`

This file seeds 2026 holidays for:

- Tripura State public holidays
- Compulsory Central Government holidays for Central Government offices in Tripura

The browser and server each load the holiday list. Custom holidays are stored with the other runtime data.

### `styles.css`

The stylesheet provides the application layout, navigation, tables, cards, authentication forms, calendar, dialogs, responsive behavior, and status styling.

## User roles

### Administrator

An administrator can:

- Complete the initial setup
- Add employees with contact details, automatically assigned IDs, and an initial password reminder
- Search employees by partial name, employee ID, phone number, or email
- Change employee profile pictures from the Employees directory and update the administrator's own picture from Profile
- Update the administrator's own display name and sign-in username from Profile
- Activate or deactivate employees
- Delete employees while preserving attendance history
- View all attendance records
- Search and filter today's attendance
- Add and remove company holidays
- View employee password-reset requests and codes
- Export all attendance records to CSV
- Create, edit, deactivate, and reactivate office boundaries
- Permanently delete office boundaries that are not referenced by attendance history
- Review pending field check-in and check-out punches
- Bulk approve pending attendance and apply account actions to selected employees
- Delete selected attendance records within a chosen date range
- Receive automatic workspace updates when saved data changes

### Employee

An employee can:

- Sign in with an employee ID and password
- Choose to change the administrator-provided initial password at first sign-in or skip and change it later
- Request a password reset
- View only their own attendance history
- Check in and check out with a live selfie
- View their check-in/check-out status
- Add or replace their profile picture from Profile

New or imported employees use an initials avatar until a picture is added. Profile pictures are cropped and resized in the browser, stored with account state, and cannot be cleared once set; users can replace them with another picture.

Employees cannot access administrator endpoints or administrator navigation. Server-side role checks are also enforced independently of the browser UI.

## Attendance workflow

1. The employee signs in.
2. The attendance button shows **Sign in** before the first punch and **Sign out** after check-in.
3. Sign-out remains disabled for 10 minutes after check-in; the server enforces the same limit.
4. The browser requests camera and high-accuracy location permission.
5. The application opens a live front-camera preview.
6. The employee takes a selfie.
7. The browser submits the JPEG image and coordinates to `/api/attendance`.
8. The server validates:
   - Employee role and active account
   - Supported action
   - JPEG data URI format and size
   - Valid latitude and longitude
   - Distance from active office boundaries
   - Check-in/check-out state
9. If outside all boundaries, the employee can submit a 10–300 character field reason; this creates a pending review entry. Office punches are verified immediately.
10. The server stores each punch with:
   - Employee ID and name
   - India Standard Time date and time
   - Check-in or check-out selfie
   - Office/field mode, review status, and review metadata
   - Latitude, longitude, GPS accuracy, nearest location and measured distance
   - A field reason when submitted outside the boundaries

A check-out requires a same-day check-in and at least 10 minutes since that check-in. A second check-in or check-out is rejected.

## Office locations and field attendance

On first startup, the two original locations are migrated once into persisted state, retaining their IDs:

| Location | Latitude | Longitude | Radius |
|---|---:|---:|---:|
| Attendance site 1 | 23.842863 | 91.276013 | 500 m |
| Attendance site 2 | 23.840653 | 91.284947 | 500 m |

Administrators manage circular boundaries from the Locations page. Deactivation is soft and preserves history. The server checks every active boundary with the Haversine formula. Each check-in and check-out independently resolves to `office` / `verified` when inside any boundary or can be explicitly submitted as `field` / `pending` when outside all of them. Administrators approve or reject each punch; rejection requires a comment. All location changes and review decisions append an audit entry.

The map library is vendored under `assets/leaflet/`; map tiles are loaded from `https://tile.openstreetmap.org/{z}/{x}/{y}.png` and require internet access. The server allows this host only for map images in its Content-Security-Policy.

## Authentication and password reset

- The first user must be created through the setup endpoint.
- Administrators sign in with a username or email address.
- Employees sign in with an employee ID.
- New employee IDs are assigned sequentially as `YIT-ARA-NNN`. Their initial password is `Firstname@123`; first login recommends changing it with the current password, but the employee may skip and continue working. Until changed, the app reminds the employee at most once per India Standard Time calendar day.
- Passwords are stored as salted scrypt hashes.
- Sessions expire after eight hours.
- Sessions use HttpOnly, SameSite=Strict cookies.
- Secure cookie behavior is enabled when the connection or forwarded protocol is HTTPS.

Password reset codes:

- Are six digits
- Expire after 15 minutes
- Allow five attempts
- Are shown only to the signed-in administrator
- Are stored as SHA-256 hashes in the database
- Must be changed together with a new password

The application does not send SMS or email.

## API overview

| Method | Route | Purpose |
|---|---|---|
| GET | `/api/config` | Setup status |
| POST | `/api/setup` | Create the initial administrator |
| POST | `/api/login` | Start an employee or administrator session |
| POST | `/api/logout` | End the current session |
| GET | `/api/me` | Get the current user |
| PATCH | `/api/admin/profile` | Update the signed-in administrator's name and username |
| PATCH | `/api/profile/picture` | Update the signed-in user's profile picture |
| POST | `/api/password/change` | Change an employee password using the current password |
| POST | `/api/password/reminder-seen` | Record that the signed-in employee saw today's temporary-password reminder |
| GET | `/api/updates` | Check whether saved workspace data changed and whether a password reminder is due |
| GET | `/api/bootstrap` | Get role-filtered workspace data |
| POST | `/api/password-reset/request` | Request an employee password reset |
| POST | `/api/password-reset/complete` | Complete a password reset |
| GET | `/api/admin/password-resets` | List pending reset requests |
| GET | `/api/employees/next-id` | Preview the next employee ID (administrator only) |
| POST | `/api/employees` | Create an employee with contact details and generated initial password |
| PATCH | `/api/employees/:id` | Activate or deactivate an employee |
| PATCH | `/api/employees/:id/profile-picture` | Update an employee picture (administrator only) |
| DELETE | `/api/employees/:id` | Delete an employee while preserving history |
| POST | `/api/holidays` | Add a custom holiday |
| DELETE | `/api/holidays/:date` | Remove a custom holiday |
| POST | `/api/attendance` | Record check-in or check-out |
| DELETE | `/api/admin/attendance` | Delete selected records inside a date range |
| GET | `/api/admin/locations` | List office locations |
| POST | `/api/admin/locations` | Create an office location |
| PATCH | `/api/admin/locations/:id` | Update or toggle an office location |
| DELETE | `/api/admin/locations/:id` | Permanently delete an unused office location |
| GET | `/api/admin/attendance/pending` | List pending attendance punches |
| POST | `/api/admin/attendance/review` | Approve or reject a pending punch |
| POST | `/api/admin/attendance/review/bulk-approve` | Approve selected pending punches |
| GET | `/api/admin/audit` | List recent audit entries |

## Data model

The local `data/attendance.json` file, or the PostgreSQL JSONB record when `DATABASE_URL` is configured, contains:

- `users`
- `records`
- `customHolidays`
- `passwordResetRequests`
- `locations`
- `auditLog`
- `employeeIdSequence`

Each user includes role, name or username, optional JPEG profile picture, active status, password salt and hash, and creation metadata. Employee profiles also store phone, email, and address; newly created accounts retain `mustChangePassword: true` until their first password change, while `passwordReminderDate` ensures a skipped prompt is repeated no more than once per India Standard Time calendar day. `employeeIdSequence` prevents reuse of generated employee IDs.

Attendance records contain employee identity, date, status, check-in details, and optional check-out details. Each punch includes time, ISO timestamp, base64 JPEG selfie, coordinates, GPS accuracy, nearest location and distance, mode, review status, and review metadata. Historical punches without mode/status display as office/verified.

`locations` stores circular office boundaries and creator/update metadata. `auditLog` is append-only and records location changes and review decisions. The JSON file and PostgreSQL JSONB state use the same structure.

The database contains sensitive account and selfie data. Local database files are ignored by Git; hosted database credentials must remain private, and the data should be backed up securely.

## Running the project

Requirements:

- Node.js 18 or newer
- A modern browser
- Camera and location permissions

### Windows VS Code

Run **Run Yitran Attendance** from VS Code Run and Debug.

### Windows batch file

Double-click `start.bat`.

### Terminal

```bash
node server.js
```

Then open `http://localhost:3000`.

The VS Code launch configuration sets `DAYMARK_OPEN_BROWSER=1`. The server also accepts `PORT`, `HOST`, `DAYMARK_DATA_DIR`, and `DATABASE_URL` environment variables.

Run the integration suite with `npm test`.

## Deployment considerations

- Employee phones need HTTPS for camera and location access.
- The default localhost setup is suitable for local testing only.
- Put the Node server behind an HTTPS reverse proxy for phone use.
- On Render, set `DATABASE_URL` to a persistent PostgreSQL database; the service will refuse to start without it, rather than silently losing accounts in Render's temporary filesystem.
- Keep the Render service at one instance because the application writes its full state as a single JSON document.
- Do not expose port 3000 directly to the public internet.
- Keep the server and its database on trusted infrastructure.
- Browser GPS data and camera images are not strong proof of physical presence or a live person; a managed mobile application or trusted hardware would provide stronger attestation.
- Session state is held in memory, so sessions end when the server restarts.
- The single JSON state document does not provide concurrent transaction guarantees and is intended for a single server instance.

## Known naming and configuration notes

- The package name and server branding use "Daymark", while the visible product and project folder use "Yitran".
- `server.js` defaults to port `3000`.
- The VS Code launch configuration opens the server through the launch configuration.
- `start.bat` prints `http://localhost:3000`, matching the server default.
- The package has a `npm start` script mapped to `node server.js`; after installing dependencies, the server can also be started with `node server.js`.
- A missing database file or PostgreSQL state row means first-time setup; an unreadable or malformed database stops startup instead of silently appearing as a new installation.
