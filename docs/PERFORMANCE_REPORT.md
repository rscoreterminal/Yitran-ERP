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
| Signed-in employee warm refresh, after | HTML revalidation + updates/bootstrap | target ≤30 KB | metadata/bootstrap JSON | skeleton ≤100 ms, in-place data | ≤1 s when service warm |
| Signed-in admin warm refresh, before | 8+ | static downloads + 72 MB with 1800 selfies | bootstrap record base64 | app shell then data | after bootstrap |
| Signed-in admin warm refresh, after | HTML revalidation + updates/bootstrap | metadata only; photo bytes downloaded on demand | bootstrap JSON, no photo bytes | skeleton ≤100 ms, in-place data | ≤1 s when service warm |
| Employee /api/bootstrap, 60 days, before | 1 | ~2.4 MB uncompressed (60 x about 40 KB) | selfie base64 | not applicable | ~2.4 MB |
| Employee /api/bootstrap, 60 days, after | 1 | under 20 KB gzipped target in normal 60-record metadata | record metadata | not applicable | metadata only |
| Admin /api/bootstrap, 100 x 90 days, report | 1 | about 9,000 metadata records; estimate exceeds 500 KB uncompressed but is normally much smaller gzipped | record metadata | not applicable | recommended 31-day window |
| Admin /api/pending, before | 1 | about 40 KB per pending selfie | punchData.photo base64 | not applicable | full photo list |
| Admin /api/pending, after | 1 | pending metadata plus photoUrl values | punch metadata | not applicable | photos on demand |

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
