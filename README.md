# Yitran ERP

Yitran ERP is a Node.js attendance website with administrator-managed office boundaries, employee and administrator accounts, live selfie check-in and check-out, and field attendance review.

## Run on your computer

Requirements: Install Node.js 20.9 or newer (LTS) and Visual Studio Code. Node.js includes npm, which installs the server's PostgreSQL driver. VS Code cannot find Node.js until Node is installed and VS Code is restarted. Download the Windows installer from https://nodejs.org/en/download, keep the default option to add Node to PATH, finish setup, then restart VS Code.

Do not use VS Code’s generic **Run Code** button on `index.html` or `app.js`; that opens or runs a file directly without the server. The sign-in screen explains the correct startup steps if a file is opened directly.

1. Open this folder in Visual Studio Code.
2. Select **Terminal → New Terminal** and run `npm install` once to install the server dependency.
3. For the simplest start, open **Run and Debug** (Ctrl+Shift+D), choose **Run Yitran ERP**, and press **F5**. VS Code starts the server and opens the website.
4. Or double-click `start.bat` from File Explorer; it starts the server and opens your browser.
5. You can also run `node server.js` in the terminal, then open [http://localhost:3000](http://localhost:3000).
6. On first use, create the administrator name, username (or email address), and password.
7. Sign in as administrator and add employees with the register fields: employment status, name, automatically assigned employee ID, designation, phone, email, emergency contact details, and address. The system generates an initial password in the form `Firstname@123`.

Run the integration tests with `npm test`.

Use **Tab** and **Shift+Tab** to move between controls. Press **Enter** to activate the focused button or submit from a single-line field. In multi-line fields, Enter adds a new line and **Ctrl+Enter** submits.

Employees sign in with their employee ID and password. Admins sign in with their admin username or email address and password. On an employee's first sign-in, the app recommends changing the temporary password; they can choose **Skip for now** and continue working. Until it is changed, a reminder appears at most once per India Standard Time calendar day. Employees can change it later from **Profile**, using their current password. Employee accounts cannot access employee management, holiday editing, location controls, field review, or audit history. The server also checks roles for those actions, even if someone changes the page in their browser.

The sign-in page has separate employee and administrator options. Only administrators receive the employee register and all attendance records. Employees receive their own attendance history only. The administrator can activate or deactivate employee accounts, or delete an account while keeping its attendance history in reports.

On the **Employees** page, administrators can search by partial employee name, ID, phone number, or email. Administrators can update their own display name and sign-in username from **Profile**; changing the username changes the value used at the next sign-in.

Employee avatars appear in the directory and attendance tables. Employees can add or replace their own picture from **Profile**, and administrators can change an employee's picture using **Change photo** in the directory. Until the first picture is uploaded, the avatar shows the employee's initials. Pictures are cropped and resized by the browser before storage; a saved picture cannot be cleared, only replaced.

## Office locations and field attendance

On first startup, the two original 500 m Agartala sites are migrated into the persisted location list while keeping their IDs so existing attendance history remains linked. Administrators can add, edit, deactivate, and reactivate circular office boundaries from **Locations**. Deactivation is reversible and does not erase historical records. An unused location can be permanently deleted; any location referenced by an attendance punch must be deactivated instead.

Administrators can click the map to set a centre or type coordinates directly. Leaflet is served locally from `assets/leaflet/`; map imagery is provided by OpenStreetMap at `tile.openstreetmap.org`, so map tiles require an internet connection and are subject to [OpenStreetMap's tile usage policy](https://operations.osmfoundation.org/policies/tiles/).

The employee signs in, then uses one attendance button: it shows **Sign in** before the first punch and **Sign out** after check-in. After signing in, a visible countdown keeps sign-out disabled for 10 minutes; the server independently rejects early sign-out attempts. The employee grants camera and location access, then takes a selfie. The page has no file picker or gallery upload control. Each punch is checked independently against all active locations. Inside a boundary it is normally marked **Office / Verified**. A check-in on Sunday or a configured holiday is **Pending** administrator review, including when it is inside an office boundary; check-out is not automatically queued for those days. Outside every active boundary, the employee may submit a reason (10–300 characters) as **Field / Pending**. Administrators review the selfie, map pin, nearest office, distance, and reason where applicable, then approve or reject (with a required comment for rejection). The employee sees the punch's current status.

Each punch stores its selfie, India Standard Time timestamp, coordinates, GPS accuracy, nearest location, distance, mode, and review status. Reports include mode, review status, reviewer, review time and comment, field reason, and accuracy.

Signed-in workspaces check for saved changes every 15 seconds and refresh when the browser tab regains focus. Administrators can select pending punches for bulk approval, select multiple employees for bulk activate/deactivate/delete actions, and permanently delete selected attendance records within an inclusive date range. Attendance deletion retains the append-only audit log; employee account deletion retains attendance history.

## Employee password reset

An employee selects **Forgot employee password?**, enters their employee ID, and requests a reset code. The code appears only in the signed-in administrator's app under **Employee password reset requests**. The administrator shares the code privately with the employee; the employee enters it with a new password. Codes expire after 15 minutes and allow up to five attempts. The app does not send SMS or email; the administrator passes the code to the employee.

## Administrator password recovery

If an administrator forgets their password, select **Administrator** on the sign-in screen, then choose **Forgot administrator password?** and enter the administrator username or email. The app creates a one-time 6-digit recovery code and prints it only to the server console/terminal. The server operator or person managing the Yitran server retrieves the code from that console, gives it to the administrator privately, and the administrator enters it with a new password of at least 10 characters. The code expires after 15 minutes and allows up to five attempts. On success, all existing administrator sessions are signed out. This recovery method requires no external email or SMS service.

Employee accounts receive only their own identity and attendance records from the server. The employee directory (including contact details and profile pictures) and reset codes are returned only to an administrator session. Passwords are never displayed in the employee list; an initial password is shown once when the account is created.

## Importing employee rosters

Administrators can import `.xlsx` workbooks or `.csv` files from the **Employees** page. The importer detects a header row even when the company title appears above it, including the register headers `Emp Status`, `Employee_Name`, and `Emp. ID`. It also recognizes designation, phone number, email, emergency contact relation and phone, and address columns; those contact fields may be blank. Employee IDs must be unique, names and statuses must be valid, and duplicate email addresses or invalid contact details must be corrected before an import can be applied. Files are limited to 1 MB and 1,000 employee rows.

The **Import register** button opens a row-by-row preview and does not change any accounts until an administrator confirms a valid import. Active, working, employed, probation, and on-leave statuses keep an account active; resigned, terminated, inactive, deactivated, and retired statuses deactivate it. An imported ID that already belongs to an employee updates that employee's profile and status while preserving the password and attendance history. Administrators can also edit an employee's profile from the employee directory. Employees can view their own details from **Profile**. New roster IDs are kept as provided, advance the automatic `YIT-ARA-NNN` sequence when applicable, and receive the existing `Firstname@123` temporary password. Employees are prompted to change it at first sign-in, but can defer the change and receive one reminder per day until they do. Newly created initial passwords are displayed once after a successful import so the administrator can share them privately. The employee register export uses the same columns as the import format; attendance exports include the selected records and are formatted for spreadsheet applications.

Administrators also have a read-only audit activity list for location changes and field attendance decisions. New administrative routes are role-protected on the server, independently of navigation visibility.

## Employee details

Employees can submit and update their personal and bank details from **Profile**, with supporting PDF documents and a profile photo. Profile photos accept JPG/JPEG and PNG images; employee-detail documents accept PDF files only. Employee details and documents are stored unencrypted. Keep the database and backups private and restrict who can access Render and Neon. Administrators can review submitted details and manage completion reminders and enforcement from the employee-details page. Incomplete details receive a 72-hour completion deadline after the employee first opens the workspace. Resigned and terminated accounts stop having workspace access on their recorded end date.

Employee-detail document uploads accept PDFs only; profile photos accept JPG/JPEG and PNG. The Aadhaar number is validated independently and is not compared with the uploaded Aadhaar PDF. Employees and administrators can preview PDFs before upload, and administrators can preview saved documents. The server checks PDF structure, active content, visible page data, and common category-specific keywords in searchable PDFs; scanned/image-only PDFs remain allowed and must be checked in the preview. These checks do not prove document authenticity. Previously stored employee-detail JPG/PNG files are rejected at startup, removed, and reported to the employee with a request to upload the same document as a PDF. For a rejected document, the 12-hour correction window starts when the employee next signs in and receives the notification; a further rejected upload after that window blocks check-in for 72 hours, excluding Sundays. Check-out remains available and profile-enforcement settings cannot override this rule.

## Birthdays

Authenticated employees and administrators can request `GET /api/birthdays`. It returns names, employee IDs, designations, and any saved profile pictures for eligible birthdays; tomorrow’s heads-up appears from 12:00 noon IST. Birthday announcements are visible to all employees and administrators, with no employee opt-out. Dates of birth and ages are never returned.

## Announcements and document storage

Administrators can publish employee announcements from **Announcements**. Employees can review them from the notification bell; important items are also shown after a fresh sign-in. PDF, JPEG, and PNG attachments are limited to 2 MB. Documents are stored outside the main application state, in `data/documents/` for local runs or the PostgreSQL `documents` table when `DATABASE_URL` is configured.

## Install Yitran ERP on your phone
Android: Open the secure Yitran ERP address in Chrome, sign in, then tap **Install** on the home page.
iPhone: Open the secure address in Safari, sign in, tap **Share → Add to Home Screen → Add**.
The installed iPhone app keeps its own login; each employee signs in once inside it.
Attendance recording still requires an internet connection.

## Using employee phones at the office

Phone browsers require a secure HTTPS website before they allow camera and precise location access. `http://localhost:3000` is for running and setting up the site on the computer itself. To use phones, host the Node server behind an HTTPS reverse proxy and give staff that HTTPS address. Point the proxy to this server on port 3000. Keep the Node server and its `data` folder on a trusted machine; do not expose port 3000 directly to the public internet.

## Deploying on Render with free persistent data

Render's free service filesystem is temporary, so its local `data/attendance.json` can disappear on a fresh deploy. For persistent storage without a Render disk, use a free [Neon Postgres](https://neon.com/pricing) database. Neon's free plan currently includes 1 GB of storage per project and scales compute to zero when idle; selfie images count toward the storage limit.

Configure Neon **before creating the administrator account**:

1. Create a Neon free project and copy its pooled PostgreSQL connection string from the **Connect** dialog.
2. In Render, open the web service's environment settings and add `DATABASE_URL` with the full connection string. Remove `DAYMARK_DATA_DIR` if it is set.
3. Save and deploy. The server creates its PostgreSQL table automatically. On first initialization, it imports `data/attendance.json` if that file is still available; otherwise, the database starts empty.
4. Open the app and create the administrator once. Accounts, attendance, holidays, locations, and audit history will then be stored in Neon and remain available after Render redeploys.

Keep the Render service at one instance. This app maintains its current state in one process and is not designed for multiple instances. Protect the Neon connection string as a secret, and back up your data. If a previous Render deploy already lost its temporary JSON file, Neon cannot recover those accounts or attendance records.

## Project files

```text
daymark-vscode/
├── app.js            Sign-in, role-based pages, camera and location access
├── .vscode/launch.json VS Code Run and Debug configuration
├── holiday-lists.js  Tripura and Central Government holidays for 2026
├── index.html        Website page structure
├── package.json      Start command and project dependencies
├── package-lock.json Locked npm dependency versions
├── yarn.lock         Locked server dependency versions
├── README.md         Setup and deployment instructions
├── server.js         Accounts, attendance, geofence checks, and web server
├── start.bat         Starts the server on Windows without npm
├── styles.css        Page layout and responsive styling
└── assets/           Logos and locally served Leaflet map library
```

Locally, the server stores its database in `data/attendance.json` by default. On Render, set `DATABASE_URL` to use Neon Postgres; `DAYMARK_DATA_DIR` remains available for local file storage or a mounted persistent disk. The database contains password hashes, attendance records, and selfie images, so protect credentials and back up the data.

The server treats a missing database file or PostgreSQL state row as a fresh install, but it stops rather than offering new administrator setup if existing data cannot be read or has an invalid structure. This avoids silently replacing damaged data with an empty database.

## Security limits

Passwords are stored as salted scrypt hashes. Sessions use HttpOnly, SameSite cookies; use HTTPS for employee devices. The server enforces account roles and validates coordinates against active, configured office boundaries. A regular website cannot prove that a device's GPS coordinates were not spoofed, or that a live camera image was not manipulated by a modified browser. Strong device attestation requires a managed mobile app or trusted attendance hardware.

## Performance and hosting

- Static HTML uses `Cache-Control: no-cache` with ETags. Versioned CSS, JavaScript, fonts, Leaflet assets, and logos are immutable for one year and are served compressed with Brotli or gzip.
- Leaflet is downloaded only when an administrator opens Locations or Attendance review.
- Attendance bootstrap responses contain metadata and photo URLs, not selfie base64 bytes. Selfies are served privately through `/api/attendance/photo` and remain excluded from long-lived caches.
- The health endpoint is `GET /healthz` and returns `{"ok":true}` without authentication or database access. Render's health check can use this endpoint. An external uptime monitor can request it every five minutes to reduce idle sleep, but only a paid always-on instance guarantees no cold start.
- Neon/PostgreSQL remains protected by one pooled connection, a pool error listener, keep-alive settings, connection and idle timeouts, and a single save retry after an idle/closed connection.

The holiday page includes 2026 Tripura State public holidays and compulsory Central Government holidays for offices in Tripura. Dates are maintained in `holiday-lists.js`; update that file for future years. Sources:

- [Tripura public holidays 2026](https://hrengage.ai/holiday-list/tripura/2026), reflecting Tripura notification F.17(1)-GA(SA)/2025/830.
- [Central Government holiday notification for Tripura offices](https://cag.gov.in/uploads/media/SCAN0235-069369b73e445e3-98387662-06937a2e813fa71-91760691.pdf).

