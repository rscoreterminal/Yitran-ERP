# Yitran ERP - Attendance Project Overview

## Project summary

Yitran ERP is a small, dependency-free Node.js employee attendance web application branded "Daymark" in the server and browser code. It provides separate administrator and employee experiences, live selfie check-in/check-out, geofence validation, holiday management, employee account management, password resets, attendance history, and CSV export.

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
- Haversine geofence calculation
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
- Live camera capture
- Browser geolocation
- Camera preview, retake, selfie preview, and form dialogs
- Employee password-reset flow
- Employee account actions
- Holiday calendar and upcoming day-off rendering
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
- Add employee accounts
- Activate or deactivate employees
- Delete employees while preserving attendance history
- View all attendance records
- Search and filter today's attendance
- Add and remove company holidays
- View employee password-reset requests and codes
- Export all attendance records to CSV

### Employee

An employee can:

- Sign in with an employee ID and password
- Request a password reset
- View only their own attendance history
- Check in and check out with a live selfie
- View their check-in/check-out status

Employees cannot access administrator endpoints or administrator navigation. Server-side role checks are also enforced independently of the browser UI.

## Attendance workflow

1. The employee signs in.
2. The employee starts check-in or check-out.
3. The browser requests camera and high-accuracy location permission.
4. The application opens a live front-camera preview.
5. The employee takes a selfie.
6. The browser submits the JPEG image and coordinates to `/api/attendance`.
7. The server validates:
   - Employee role and active account
   - Supported action
   - JPEG data URI format and size
   - Valid latitude and longitude
   - Distance from approved attendance locations
   - Check-in/check-out state
8. The server stores the record with:
   - Employee ID and name
   - India Standard Time date and time
   - Check-in or check-out selfie
   - Approved location name and coordinates context
   - Measured distance from the approved location

A check-out requires a same-day check-in, and a second check-in or check-out is rejected.

## Approved attendance locations

Both locations have a 500-metre geofence:

| Location | Latitude | Longitude | Radius |
|---|---:|---:|---:|
| Attendance site 1 | 23.842863 | 91.276013 | 500 m |
| Attendance site 2 | 23.840653 | 91.284947 | 500 m |

The server calculates geofence membership using the Haversine formula.

## Authentication and password reset

- The first user must be created through the setup endpoint.
- Administrators sign in with a username or email address.
- Employees sign in with an employee ID.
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
| GET | `/api/config` | Setup status and configured locations |
| POST | `/api/setup` | Create the initial administrator |
| POST | `/api/login` | Start an employee or administrator session |
| POST | `/api/logout` | End the current session |
| GET | `/api/me` | Get the current user |
| GET | `/api/bootstrap` | Get role-filtered workspace data |
| POST | `/api/password-reset/request` | Request an employee password reset |
| POST | `/api/password-reset/complete` | Complete a password reset |
| GET | `/api/admin/password-resets` | List pending reset requests |
| POST | `/api/employees` | Create an employee |
| PATCH | `/api/employees/:id` | Activate or deactivate an employee |
| DELETE | `/api/employees/:id` | Delete an employee while preserving history |
| POST | `/api/holidays` | Add a custom holiday |
| DELETE | `/api/holidays/:date` | Remove a custom holiday |
| POST | `/api/attendance` | Record check-in or check-out |

## Data model

The local `data/attendance.json` file, or the PostgreSQL JSONB record when `DATABASE_URL` is configured, contains:

- `users`
- `records`
- `customHolidays`
- `passwordResetRequests`

Each user includes role, name or username, active status, password salt and hash, and creation metadata.

Attendance records contain employee identity, date, status, check-in details, and optional check-out details. Check-in and check-out details include time, ISO timestamp, base64 JPEG selfie, location ID/name, and distance.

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
- `start.bat` currently prints `http://localhost:4000` while the server default is `3000`; unless `PORT` is changed elsewhere, the actual server URL is `http://localhost:3000`.
- The package has a `npm start` script mapped to `node server.js`; after installing dependencies, the server can also be started with `node server.js`.
- A missing database file or PostgreSQL state row means first-time setup; an unreadable or malformed database stops startup instead of silently appearing as a new installation.
