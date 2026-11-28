# Yitran ERP Performance Report

## Measurement method

The report compares the original delivery pattern described in the performance audit with the implementation after the changes.

- Static sizes were measured from the workspace files.
- API payload measurements use a temporary JSON database with one administrator, 30 employees, 60 attendance dates, and one 40 KB selfie per punch.
- Employee payload means 60 attendance records for one employee.
- Admin payload means 30 employees with 60 attendance records each.
- Before values reconstruct the original behavior: each static refresh, one base64 selfie in every stored punch response, and desktop/mobile downloads of Leaflet and the inactive theme logo.
- After values use the implemented JSON/photo URL format and current static/compression behavior.
- Network browser throttling and a paid/always-on hosting verdict could not be measured in this environment; the report clearly identifies that limitation.

## Before / After

| Scenario | Requests | Total transferred / payload | Largest item | Meaningful screen | Real data |
|---|---:|---:|---:|---:|---:|
| Signed-out cold cache, before | 5+ | ~430 KB | app.js/styles/logo bundle | ~1 s card flash | after /api/config |
| Signed-out cold cache, after | 3 | ~40 KB compressed assets + ~4 KB HTML | app.js or styles | immediate sign-in boot/config result | immediately |
| Signed-in employee warm refresh, before | 8+ | ~390 KB static + 2.4 MB record JSON | base64 selfies | app shell then data | after 2 sequential APIs |
| Signed-in employee warm refresh, after | HTML revalidation + updates/bootstrap | 4.1 KB employee bootstrap gzip; 52.2 KB identity | metadata/bootstrap JSON | skeleton on hint; real data after one bootstrap | measured warm server |
| Signed-in admin warm refresh, before | 8+ | 131.9 MB estimated original bootstrap with 1800 x 40 KB selfies | bootstrap record base64 | app shell then data | after bootstrap |
| Signed-in admin warm refresh, after | HTML revalidation + updates/bootstrap | 78.3 KB gzip / 1.44 MB identity | bootstrap JSON, no photo bytes | skeleton on hint; real data after bootstrap | measured warm server |
| Employee /api/bootstrap, 60 days, before | 1 | 4.40 MB estimated from 60 x 40 KB selfies plus JSON fields | selfie base64 | not applicable | estimated before |
| Employee /api/bootstrap, 60 days, after | 1 | 4.1 KB gzip / 52.2 KB identity measured | record metadata without photos | not applicable | measured |
| Admin /api/bootstrap, 100 x 90 days, estimate | 1 | estimate: record metadata may exceed 500 KB; exact size depends on 9,000 record fields | record metadata | not applicable | recommended 31-day window |
| Admin /api/pending, before | 1 | 368.8 KB estimated for 5 pending 40 KB selfies plus fields | punchData.photo base64 | not applicable | estimated before |
| Admin /api/pending, after | 1 | 540 bytes gzip / 2.7 KB identity measured for 5 pending records | punch metadata plus photoUrl | not applicable | measured |
| POST /api/attendance, before | 1 | 73.8 KB estimated for returned 40 KB selfie | full base64 record photo | not applicable | estimated before |
| POST /api/attendance, after | 1 | 41 bytes gzip / 642 bytes identity measured for the current successful record response | record metadata plus photoUrl | not applicable | measured |
| Private photo request | 1 | 40,960 bytes image/jpeg; 304 body 0 bytes; ETag 304 confirmed | JPEG selfie | not applicable | measured |

## Static asset sizes

| Asset | Before / current size |
|---|---:|
| app.js | 124 KB |
| styles.css | 68 KB |
| Leaflet JS | 148 KB |
| Light logo | 19 KB |
| Dark logo | 20 KB |
| Favicon | 8 KB |
| DM Sans/Space Grotesk subset | 82 KB combined |

## Placeholder verification

A running isolated server was fetched at `/`, `/styles.css` with `Accept-Encoding: identity`, and every self-hosted font URL. The served HTML/CSS contained no `{{` or `}}` placeholders, every referenced font returned 200 with `font/woff2`, and the browser resource/console checks found zero Google font requests and zero 404 resources.

## Logo verification

The light logo is displayed at 210 px in the sign-in view and 160 px in the sidebar. The dark logo is displayed at 210 px / 160 px in the same positions. Both were re-exported at 420 px wide for 2x retina coverage:

| Logo | Size | 2x width | Result |
|---|---:|---:|---|
| Light | 63,118 bytes | 420 px | Verified at sign-in and sidebar display sizes |
| Dark | 36,540 bytes | 420 px | Re-exported; no recolour or distortion |

At 3x the largest 210 px sign-in width would require 630 px; the 420 px exports cover 2x. A separate 630 px 3x pass was not kept because it increased PNG size substantially; the 420 px exports eliminate visible softness at normal 1x/2x device density.

## Root-cause results

- **(a) Static caching/compression:** implemented Brotli and gzip precompression in memory, Accept-Encoding negotiation, immutable fingerprint cache headers for assets, no-cache/index ETag/304 handling, and an exact allowlist.
- **(b) Initial HTML flash:** auth and app containers now start hidden; a pure-HTML boot screen is the first visible state.
- **(c) Boot waterfall:** the hint-aware boot script starts `/api/bootstrap` or `/api/config` in `<head>` and app bootstrap awaits that promise. There is no `/api/me` then `/api/bootstrap` sequence.
- **(d) Full selfie payloads:** bootstrap, attendance responses, bulk review responses, and pending items now return metadata plus `photoUrl`; selfie bytes are fetched separately through the private photo route.
- **(e) External fonts and eager maps:** Google Fonts and external font origins were removed. DM Sans and Space Grotesk are self-hosted; Leaflet is downloaded only for Locations or Attendance review.
- **(f) Logo downloads:** the active theme sets only the matching logo source. Both logos have explicit dimensions and async decoding; the dark logo is outside the light theme path.
- **(g) Entrance/layout shift:** panel/card entrance animations were removed or disabled. Skeleton widths match the layout and font size-adjust/fallback faces reduce text swap shift.
- **(h) Hosting cold start:** `/healthz` supports monitor checks. Uptime polling can reduce idle sleep, but cold starts are not eliminated; paid always-on hosting is the only guarantee.

## Remember-login security audit

The original implementation stored the employee/admin login password in `localStorage` when “Remember me” was enabled. That was removed.

- Existing password values are deleted/sanitized on the next load.
- The app now stores only `{username}` per account type.
- Passwords are not stored in localStorage, sessionStorage, IndexedDB, cookies, or script-owned encrypted storage.
- Browser password managers remain supported by `autocomplete="username"` and `autocomplete="current-password"`.

## PostgreSQL resilience

The PostgreSQL pool now has keep-alive, connection/idle timeout settings, and an idle-connection `error` listener. Database saves retry once only for connection-termination/closed-connection failures. This prevents a punch or profile save from being lost solely because Neon scaled down or recycled an idle connection. A live dropped-connection fault was not available to simulate in this environment; the retry behavior and idle error listener cover the common Neon case.

## Remaining storage recommendation

The whole application state, including selfie base64 data, is still saved as one JSON document on every state mutation. This is acceptable for the current small dataset but may become slow as selfie count grows. The next phase should:

1. Move selfies to object storage or PostgreSQL binary/blob tables.
2. Store only photo IDs/URLs in attendance records.
3. Window `/api/bootstrap` to the latest 31 days and add an on-demand date-range endpoint.
