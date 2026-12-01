# FC Manager status reporting (app side) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every FC Manager PC (main and secondary) registers with our server and sends a status message every 5 minutes plus its errors, queued power-safely while offline, without ever slowing or disturbing the app.

**Architecture:** Small modules under `electron/telemetry/` (queue, scrubber, logger, status collector, sender), wired in `electron/main.js`. The host queues in a new club-DB table; clients queue in a power-safe JSON file. The host hands the club join secret to its clients over the existing access-key LAN connection and records which clients it sees.

**Tech Stack:** Electron main process, `node:sqlite`, `node:test`, global `fetch` with `AbortSignal.timeout`, React (Settings page), `electron/locales.mjs` (hy + en).

**Spec:** `docs/superpowers/specs/2026-12-01-vps-status-reporting-design.md` (sections 7.2, 7.3, 7.7). Server side: `docs/superpowers/plans/2026-12-01-fcm-server-step1.md` (endpoints S2, S3).

**Branch:** `vps-monitoring`. Commit + push after every task. **Starts after the server's S2+S3 exist** (tests use a fake server; QA uses the real one locally).

## Team (CLAUDE.md model policy)

| Role | Agent | Model |
|---|---|---|
| Find code | `explorer` | Haiku (grep `service.js`/`locales.mjs`, never read whole) |
| Each task | `implementer` | Sonnet |
| Each task review | `reviewer` | Sonnet |
| QA on host + client | `qa-tester` | Sonnet (Task A7) |
| Final review of `git diff main...HEAD` | general-purpose on **Opus** | Opus — data loss, power-cut safety, double saves, app never blocked |

## Global Constraints

- Server URL constant `https://api.<domain>` in `electron/telemetry/config.js`; override with env `FC_TELEMETRY_URL` (tests/QA). While the constant is empty (no domain yet), telemetry is **off** silently.
- Status every **5 minutes** + right after start; events sent in batches ≤ **100**; HTTP timeout **10 s**; backoff 1 → 5 → 15 → 60 min on failure.
- Queue caps: **5 000 rows / 5 MB**; drop order when full: oldest `status`, then oldest `warn`, `error` last; status rows older than **1 day** collapsed to the newest one.
- Delete queued rows **only after** the server acks their uuids.
- Never on the UI path; never shows an error to the club; never throws out of telemetry code (all wrapped).
- **No personal data**: no names, phones, e-mails, amounts, receipt text, passwords, access codes. Log IDs only.
- Every file write power-safe (`electron/safeFile.js` or one SQLite transaction).
- New UI strings in hy **and** en in `electron/locales.mjs`; edit files with editor tools only (Armenian text).
- Diagnostics **on by default**; switching off stops sending and empties the queue.

## Review Focus

1. **Server unreachable for days** (power cuts, no internet) — queue stays within caps, the app keeps its normal speed, and everything left is sent when back (test in A1, A4).
2. **Power cut between send and ack** — rows are sent again, nothing lost, nothing deleted early (test in A1 and A4).
3. **A secondary PC whose host is off** — still reports itself (direct to server), `hostReachable: false` (test in A3).
4. **Personal data slipping into an error message** (e.g. an SQLite error quoting a student's name, a phone in an SMS error) — scrubbed before queuing (test in A2).
5. **Old host without the new LAN route** (mixed versions during update) — a new client asking `/club-join` from an old host gets 404 and registers without a secret (flagged on the server) instead of failing (test in A4).

---

## File Structure

```
electron/telemetry/config.js     URL constant, intervals, caps
electron/telemetry/queue.js      createDbQueue(db), createFileQueue(file)  — same interface
electron/telemetry/scrub.js      scrub(text) → text
electron/telemetry/logger.js     createLogger({ queue, appVersion }) → { error, warn }
electron/telemetry/status.js     collectStatus(deps) → status object
electron/telemetry/sender.js     createSender(deps) → { start, stop, flushNow, state }
electron/db.js                   + migration: telemetry_queue
electron/backups.js              + status(): last success / last error (persisted)
electron/network.js              + /club-join route, client headers, onClientSeen
electron/main.js                 wiring, console.error → logger, crash handlers, IPC
electron/preload.js              + diagnostics IPC
src/pages/Settings.jsx           + Diagnostics section
src/components/ErrorBoundary.jsx React errors → IPC
electron/locales.mjs             + strings
tests/telemetry.*.test.js
```

---

### Task A1: Telemetry queue (DB and file)

**Files:** Create `electron/telemetry/config.js`, `electron/telemetry/queue.js`; Modify `electron/db.js` (append one migration to `MIGRATIONS`); Test `tests/telemetry.queue.test.js`

**Interfaces — Produces:**
- Table `telemetry_queue(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('status','event')), level TEXT, body TEXT NOT NULL, created_at INTEGER NOT NULL)`
- `createDbQueue(db)` and `createFileQueue(file)` both return:
  - `push(kind: 'status'|'event', body: object, level?: 'error'|'warn') → uuid`
  - `take(limit: number) → Array<{ uuid, kind, body }>` (oldest first; statuses collapsed: only newest status if several)
  - `ack(uuids: string[]) → void`
  - `size() → { rows, bytes }`
  - `clear() → void`
- `config.js`: `TELEMETRY_URL`, `STATUS_EVERY_MS = 300000`, `BATCH = 100`, `TIMEOUT_MS = 10000`, `MAX_ROWS = 5000`, `MAX_BYTES = 5*1024*1024`, `BACKOFF_MS = [60000, 300000, 900000, 3600000]`.

- [ ] **Step 1: Failing tests** (both queue kinds, same suite): `push then take returns it`; `ack removes only acked uuids`; `take without ack keeps rows (resend after power cut)`; `over MAX_ROWS drops oldest status first, then warn, keeps errors`; `three statuses → take returns only the newest`; `file queue survives reopen`; `file queue write is atomic (uses writeJsonSafe)`; `migration adds telemetry_queue and existing tests still pass`.
- [ ] **Step 2:** `npm test` → FAIL. **Step 3:** implement. **Step 4:** `npm test` → all PASS (baseline tests too). **Step 5:** commit + push.

### Task A2: Scrubber and logger

**Files:** Create `electron/telemetry/scrub.js`, `electron/telemetry/logger.js`; Test `tests/telemetry.logger.test.js`

**Interfaces — Produces:**
- `scrub(text: string) → string`: replaces e-mails → `<email>`, phone-like digit runs (≥ 8 digits with optional `+`, spaces, dashes) → `<phone>`, Armenian-letter words (`[Ա-և]{2,}`) → `<hy>`, quoted strings in SQLite messages (`'…'`) → `'<v>'`, amounts with `֏`/`AMD` → `<amount>`; trims to 2 000 chars.
- `createLogger({ queue, appVersion, enabled: () => boolean }) → { error(area, message, err?), warn(area, message, err?) }` — scrubs `message` and `err.stack`, pushes `{ at, level, area, message, stack, appVersion }`; also writes to `console.error` as before; never throws.

- [ ] **Step 1: Failing tests:** `email and phone are removed`; `Armenian name «Արամ Պետրոսյան» removed`; `SQLite UNIQUE error keeps table name, drops the value`; `logger pushes an event with area and scrubbed stack`; `logger with enabled()=false pushes nothing but still prints`; `logger never throws when queue.push throws`.
- [ ] **Steps 2–5:** fail → implement → pass → commit + push.

### Task A3: Status collector + backup status + LAN client tracking

**Files:** Create `electron/telemetry/status.js`; Modify `electron/backups.js` (`status()`), `electron/network.js` (client headers, `onClientSeen`, `/club-join`); Test `tests/telemetry.status.test.js`, extend `tests/backups.test.js`, `tests/network.test.js`

**Interfaces — Produces:**
- `backups.status() → { lastLocalAt: number|null, lastError: string|null }`, persisted in `<backup dir>/backup-status.json` via `writeJsonSafe`; set on every successful `snapshot()` / failure.
- In `main.js` cloud copy code: same for `lastCloudAt`, `lastCloudError` (kept in the same file through a small `recordCloud(ok, err)`).
- `network.createRemote(...)` sends headers `x-fc-pc: <pcId>`, `x-fc-pc-name: <hostname>`, `x-fc-version: <appVersion>` on every call (new optional params `pcId`, `appVersion`).
- `network.startHost({ ..., onClientSeen?: ({ pcId, pcName, appVersion, at }) => void, getJoinSecret?: () => string|null })`; new route `GET /club-join` **after** the access-key check → `200 { joinSecret }` or `404` when none yet.
- `collectStatus({ role, config, appVersion, dbFile?, backups?, runMarkerInfo, clients?, hostReachable?, queueSize, now }) → object` with exactly the spec 7.2 fields (`dbSizeBytes` = db + `-wal`; `diskFreeBytes` via `fs.statfsSync`; `clientsConnected` = clients seen in the last 10 min).

- [ ] **Step 1: Failing tests:** `backup success records lastLocalAt, failure records lastError, survives reopen`; `/club-join without key → 401, with key → joinSecret`; `/club-join with no secret → 404`; `remote sends x-fc-pc headers and host reports the client via onClientSeen`; `host status has dbSizeBytes incl. wal and clientsConnected count`; `client status has hostReachable and no db fields`; `status contains no club user names or student data (keys whitelist)`.
- [ ] **Steps 2–5:** fail → implement → pass → commit + push.

## Amendments from the server build (2026-12-02) — binding, they override the tasks below where they differ

The server (repo `fcmanager-server`, branch `step1`) was built and reviewed. Its final behaviour:

- **installSecret (R20):** before its first `/v1/register`, each PC makes a random `installSecret` (≥ 32 bytes, base64url), **saves it power-safe in config first**, and sends it with every `/v1/register`. A re-register with the same `pcId` + the same `installSecret` is accepted as proof (token rotation) — this fixes a lost registration reply after a power cut.
- **Register responses:** `200 { token, joinSecret? }` (joinSecret only to a host); `409 PC_EXISTS` (same pcId, no proof) → make a **fresh pcId** (and fresh installSecret) once and register again; `409 ROLE_CHANGE` → never change role, log an event; `403 REMOVED` → pause 24 h; `429` and `503 BUSY` → back off per `BACKOFF_MS`, never hammer.
- **Host without join secret:** a host that has a token but no stored `joinSecret` calls `/v1/register` again (with its token/installSecret) to receive one — needed after approval/replacement.
- **Status/events limits:** the server allows ~30 `/v1/status` and 30 `/v1/events` calls per 10 minutes per PC (429 beyond) and refuses (503) when its own disk is nearly full — the sender must treat both as "retry later", keep the queue, never drop data for them.
- **Unapproved PCs** get no history on the server — nothing to do in the app.
- **Fixed error texts (R I6):** the server groups errors by `area + message` (digits, hex and UUIDs are normalised there, but don't rely on it): the logger must send a **fixed message text** per kind of error and put variable details (IDs, numbers, error codes) in a separate field/stack, never inside `message`. Add `details` (string ≤ 500 chars, scrubbed) to the event payload only if the server schema accepts it — check `src/apps/ingest.js` of the server repo; otherwise append details to `stack`.
- **Names:** texts built from `clubName`/`pcName` are cut and stripped by the server for unapproved entries; still send plain names (no URLs).
- **Time:** the server uses its own receive time; the PC's `at` is display-only. Events dated > 1 h before they arrive are treated as an offline backlog (not counted in bursts) — so always send the real `at`.

### Task A4: Sender (register, send, ack, backoff)

**Files:** Create `electron/telemetry/sender.js`; Test `tests/telemetry.sender.test.js` (fake server via `http.createServer` on a random port)

**Interfaces:**
- Consumes: A1 queue, A3 `collectStatus`, server endpoints (`/v1/register`, `/v1/status`, `/v1/events`).
- Produces: `createSender({ url, queue, getIdentity, saveIdentity, collect, getJoinSecretFromHost?, fetchImpl = fetch, now, setTimer }) → { start(), stop(), flushNow(): Promise<void>, state(): { lastSentAt, lastError, waiting } }`
  - `getIdentity() → { pcId, role, clubHostId, clubName, pcName, appVersion, token?, joinSecret? }`; `saveIdentity(patch)` persists power-safe (host: `saveConfig`; client: config too).
  - Flow per tick: if no token → register (client first asks host `/club-join`; 404/unreachable → register without secret). Push a status row, then send status (newest) and events (≤ 100) and `ack` what the server confirmed.
  - `401` → drop token, register again with the same `pcId`. `403 REMOVED` → pause 24 h. Network error/5xx → backoff per `BACKOFF_MS`. Never throws.

- [ ] **Step 1: Failing tests:** `first tick registers then sends status`; `host stores the joinSecret returned by the server`; `client gets joinSecret from host and sends it`; `old host returns 404 for /club-join → client registers without secret`; `events acked are removed, not-acked kept`; `server down → nothing removed, retry after backoff`; `ack lost (server closes after storing) → resent next tick, same uuids`; `401 → re-register with same pcId`; `403 REMOVED → no calls for 24 h`; `URL empty → sender does nothing`.
- [ ] **Steps 2–5:** fail → implement → pass → commit + push.

### Task A5: Wire into the app (main process + crashes)

**Files:** Modify `electron/main.js`, `electron/preload.js`; Create `src/components/ErrorBoundary.jsx`; Modify `src/main.jsx` (wrap `<App/>`); Test `tests/telemetry.wiring.test.js`

**Interfaces:**
- Consumes: A1–A4.
- Produces:
  - `config.pcId` (UUID made once on any PC, saved with `saveConfig`), `config.telemetry = { enabled: true, token: null, joinSecret: null }` defaults (merged like other config defaults).
  - Host: `createDbQueue(db)`; client: `createFileQueue(path.join(dataDir(), 'telemetry-queue.json'))`.
  - Every existing `console.error('[area] …', err.message)` in `main.js` → `logger.error('area', '…', err)` (prints as before).
  - `process.on('uncaughtException' | 'unhandledRejection')` → `logger.error('main', …)` (keep current behaviour otherwise); `app.on('render-process-gone')` → `logger.error('ui', reason)`.
  - IPC `telemetry:uiError({ message, stack })` from `ErrorBoundary` → `logger.error('ui', …)`.
  - IPC `diagnostics:get` → `{ enabled, lastSentAt, lastError, waiting }`; `diagnostics:set({ enabled })` → saves; when off: `sender.stop()` + `queue.clear()`.
  - Sender started after the DB/LAN is ready (host) or after the first host contact attempt (client); stopped on quit.
- [ ] **Step 1: Failing tests** (pure helpers extracted for testing): `pcId is created once and kept`; `turning diagnostics off clears the queue`; `config defaults merge keeps existing values`.
- [ ] **Step 2:** implement; `npm test` → PASS; `npm run build` OK.
- [ ] **Step 3:** commit + push.

### Task A6: Settings → Diagnostics

**Files:** Modify `src/pages/Settings.jsx`, `electron/locales.mjs`; Test: manual + covered in A7 QA

- Section **«Ախտորոշում» / "Diagnostics"** in the "This computer" tab, visible on host and client, no special permission:
  - switch **«Ուղարկել ախտորոշման տվյալներ մշակողին» / "Send diagnostic data to the developer"** (default on);
  - text: what is sent (version, PC role, number of PCs, database size, backups, disk space, errors) and **what is never sent** (names, phones, payments, receipts, passwords);
  - «Վերջին ուղարկումը» / "Last sent", «Սպասում են» / "Waiting: N", last error (short).
- [ ] **Step 1:** add strings (hy + en) and the section; `npm run build` OK.
- [ ] **Step 2:** commit + push.

### Task A7: QA, review, release prep

- [ ] **Step 1:** Run the server locally (`fcmanager-server`, `npm start` with a temp DB) and set `FC_TELEMETRY_URL=http://127.0.0.1:3000`.
- [ ] **Step 2:** `qa-tester` on **host + client** (copy of data): registration appears in the panel; status every 5 min; an error appears; Diagnostics switch on/off; **server down / no internet / slow server (10 s+)** → the app behaves exactly as today; kill the app mid-send → resent, no duplicates; host off → client still reports; old host (main branch build) + new client → client registers flagged; no personal data in any stored event.
- [ ] **Step 3:** Fix findings (implementer), re-run failed cases.
- [ ] **Step 4:** Opus review of `git diff main...HEAD` (data loss, power-cut safety, double saves, app never blocked, personal data). Fix, commit + push.
- [ ] **Step 5:** **Ask the owner** before merge, version bump, installer build and release. Release only after `api.<domain>` is live with HTTPS (spec 9, order of work).
