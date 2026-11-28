# Phase 1 manual test checklist

Use an HTTPS deployment or `http://localhost:3000` for camera and geolocation tests. A real device with location services is needed to verify GPS behavior.

## Locations

- [ ] Sign in as an administrator and open **Locations**. Confirm the two migrated Agartala locations appear with their saved circles.
- [ ] Add a location by clicking the map, then set a name and valid radius. Confirm the centre marker and circle update as coordinates and radius are edited.
- [ ] Drag the centre marker and save. Confirm the list and map show the saved values after reload.
- [ ] Edit the name, coordinates, and radius of a location. Confirm the update is reflected on the map.
- [ ] Deactivate a location and confirm it remains visible as inactive; reactivate it and confirm it becomes active again.
- [ ] Try invalid coordinates, an out-of-range radius, an empty name, and a duplicate active name. Confirm the form shows a clear error without saving.
- [ ] Open the page with map tiles unavailable (for example, browser offline). Confirm one warning appears per map while markers, circles, and manual coordinate entry remain usable.
- [ ] Sign in as an employee and confirm the Locations and Field review navigation/pages are not available.

## Attendance and review

- [ ] Inside an active boundary, check in with a selfie. Confirm the punch displays **Office / Verified** and stores the reported GPS accuracy.
- [ ] Outside all active boundaries, begin check-in. Confirm the employee sees the nearest office and distance, then submit a 10–300 character reason. Confirm the punch displays **Field / Pending**.
- [ ] Repeat outside-boundary submission with an invalid/empty reason; confirm no attendance is saved.
- [ ] Check out from inside a boundary after a field check-in, and from outside after an office check-in. Confirm each punch is classified independently.
- [ ] As an administrator, open **Field review**. Confirm each pending punch shows the employee, date/time, selfie, reason, nearest office, distance, accuracy, and map pin.
- [ ] Approve a pending punch with an optional comment. Confirm it leaves the queue, is added to recent activity, and displays **Field / Approved** in attendance history.
- [ ] Reject another punch without a comment, then with a comment. Confirm rejection requires a comment and the punch displays **Field / Rejected**.
- [ ] Confirm the pending navigation badge changes after submission and review, including when a second admin session submits/reviews an item.
- [ ] Confirm the employee sees their own pending/approved/rejected status and any rejection comment, but cannot access the review or audit APIs.

## Reports, compatibility, and regression

- [ ] Export attendance with both office and field punches. Confirm separate check-in/check-out columns include mode, review status, reviewer, review time/comment, field reason, and accuracy.
- [ ] Include a value beginning with `=`, `+`, `-`, or `@` in test data. Confirm the downloaded CSV prefixes it as text rather than a spreadsheet formula.
- [ ] Confirm a historical attendance record without mode/review fields still renders and exports as **Office / Verified**.
- [ ] Confirm normal employee sign-in, password reset, holiday management, employee management, selfie viewing, filters, and existing CSV filtering still work.
