# Daymark employee attendance

Daymark is a small Node.js attendance website with administrator and employee accounts, live selfie check-in and check-out, and two 500 m attendance zones in Agartala.

## Run on your computer

Requirements: Install Node.js 18 or newer (LTS) and Visual Studio Code. VS Code cannot find Node.js until Node is installed and VS Code is restarted. Download the Windows installer from https://nodejs.org/en/download, keep the default option to add Node to PATH, finish setup, then restart VS Code. npm is not required.

1. Open this folder in Visual Studio Code.
2. For the simplest start, open **Run and Debug** (Ctrl+Shift+D), choose **Run Yitran Attendance**, and press **F5**. VS Code starts the server and opens the website.
3. Or double-click `start.bat` from File Explorer; it starts the server and opens your browser.
4. You can also select **Terminal → New Terminal**, run `node server.js`, then open [http://localhost:3000](http://localhost:3000).

Do not use VS Code’s generic **Run Code** button on `index.html` or `app.js`; that opens or runs a file directly without the server. The sign-in screen explains the correct startup steps if a file is opened directly.
5. On first use, create the administrator name, username (or email address), and password.
6. Sign in as administrator and create each employee with a name, employee ID, and password.

Employees sign in with their employee ID and password. Admins sign in with their admin username or email address and password. Employee accounts cannot access employee management or holiday editing. The server also checks roles for those actions, even if someone changes the page in their browser.

The sign-in page has separate employee and administrator options. Only administrators receive the employee register and all attendance records. Employees receive their own attendance history only. The administrator can activate or deactivate employee accounts, or delete an account while keeping its attendance history in reports.

## Attendance areas

The server allows check-in and check-out within 500 metres of either location:

1. **Attendance site 1** — 23.842863, 91.276013
2. **Attendance site 2** — 23.840653, 91.284947

The employee signs in, starts check-in or check-out, grants camera and location access, then takes a selfie. The page has no file picker or gallery upload control. The server records the date and time in India Standard Time when it receives the live camera capture, and checks the reported location against both 500 m circles. Check-out is available only after check-in. Attendance records include the selfie, location, and time.

## Employee password reset

An employee selects **Forgot employee password?**, enters their employee ID, and requests a reset code. The code appears only in the signed-in administrator's app under **Employee password reset requests**. The administrator shares the code privately with the employee; the employee enters it with a new password. Codes expire after 15 minutes and allow up to five attempts. The app does not send SMS or email; the administrator passes the code to the employee.

Employee accounts receive only their own attendance records from the server. Employee lists, employee IDs, and reset codes are returned only to an administrator session. Passwords are never displayed in the employee list.

## Using employee phones at the office

Phone browsers require a secure HTTPS website before they allow camera and precise location access. `http://localhost:3000` is for running and setting up the site on the computer itself. To use phones, host the Node server behind an HTTPS reverse proxy and give staff that HTTPS address. Point the proxy to this server on port 3000. Keep the Node server and its `data` folder on a trusted machine; do not expose port 3000 directly to the public internet.

## Deploying on Render with persistent data

Render's normal service filesystem is temporary. Without a persistent disk, `data/attendance.json` can disappear when the service is replaced or restarted, so the app will show first-time administrator setup again. The server uses `/var/data` automatically on Render; that path is durable only when a Render persistent disk is mounted there.

Configure the disk **before creating the administrator account**:

1. In the Render Dashboard, open the web service and add a persistent disk.
2. Set its mount path to `/var/data` and choose a size suitable for your attendance history and selfie images.
3. In the service's environment settings, set `DAYMARK_DATA_DIR` to `/var/data`.
4. Save the changes and deploy/restart the service.
5. Complete administrator setup once. Subsequent deploys and service restarts will use the same `attendance.json` on the disk.

Persistent disks are tied to one Render service instance; keep this service at a single instance. Do not remove or replace the disk without first backing it up. If the service already lost its previous temporary database, adding a disk cannot restore those records; it prevents future loss. If you still have access to the old database, copy `attendance.json` to `/var/data/attendance.json` before relying on the new disk.

## Project files

```text
daymark-vscode/
├── app.js            Sign-in, role-based pages, camera and location access
├── .vscode/launch.json VS Code Run and Debug configuration
├── holiday-lists.js  Tripura and Central Government holidays for 2026
├── index.html        Website page structure
├── package.json      Start command and project details
├── README.md         Setup and deployment instructions
├── server.js         Accounts, attendance, geofence checks, and web server
├── start.bat         Starts the server on Windows without npm
├── styles.css        Page layout and responsive styling
└── assets/           Yitran and company logos shown at sign-in
```

The server creates `attendance.json` in `DAYMARK_DATA_DIR` the first time it saves information. Locally, the default is `data/attendance.json`; on Render, the default is `/var/data/attendance.json`. This file contains account password hashes, attendance records, and selfie images. Keep it private and back it up securely. On Render, mount a persistent disk at `/var/data`; changing the default path alone does not make temporary storage durable.

The server treats a missing database as a fresh install, but it will stop rather than offer a new administrator setup if an existing database cannot be read or has an invalid structure. This avoids silently replacing damaged data with an empty database.

## Security limits

Passwords are stored as salted scrypt hashes. Sessions use HttpOnly, SameSite cookies; use HTTPS for employee devices. The server enforces account roles and validates the coordinates and 500 m boundary. A regular website cannot prove that a device's GPS coordinates were not spoofed, or that a live camera image was not manipulated by a modified browser. Strong device attestation requires a managed mobile app or trusted attendance hardware.

The holiday page includes 2026 Tripura State public holidays and compulsory Central Government holidays for offices in Tripura. Dates are maintained in `holiday-lists.js`; update that file for future years. Sources:

- [Tripura public holidays 2026](https://hrengage.ai/holiday-list/tripura/2026), reflecting Tripura notification F.17(1)-GA(SA)/2025/830.
- [Central Government holiday notification for Tripura offices](https://cag.gov.in/uploads/media/SCAN0235-069369b73e445e3-98387662-06937a2e813fa71-91760691.pdf).

