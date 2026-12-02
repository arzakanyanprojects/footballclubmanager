# Our server, step 0 + 1: secure panel and club status reporting — design

**Date:** 2026-12-01 · **Owner:** Ashot · **Status:** approved
**Backlog items:** "Admin platform" (screens 1 and alerts) and "Background reporting of logs and app
errors" in `docs/BACKLOG.md` (branch `backlog`).

## 1. Intent

We want to see what is happening at every club running FC Manager **without anyone calling us**:
is the main PC on, which version runs where, how many PCs are connected, how big the database is,
whether backups run, and what errors happen. Today errors only go to `console.error` and are lost.

This is the first piece of our own server. Everything later in the backlog (updates from our
server, licences, encrypted backups, payments, remote support) is built on top of it, so the
foundation (HTTPS, login, club identity, a safe way for the app to talk to the server) must be
right from the start.

Today there is one live club (FC Pyunik, database ~5–6 MB); 10–15 clubs are planned.

## 2. Goals

1. **Step 0 — foundation on the VPS**
   - A domain with HTTPS (automatic certificate, auto-renewed).
   - The admin panel behind a login: one user (Ashot) with password + 2FA (authenticator app) +
     printed recovery codes.
2. **Step 1 — status reporting**
   - Every FC Manager PC (main and secondary) sends a small **status message** every few minutes
     and its **errors** to our server, queued locally while there is no internet.
   - The server stores them per club and per PC.
   - The panel shows: clubs list, each club's PCs, versions, database size and growth, last backup,
     power-cut restarts, errors.
   - Telegram alerts to us when something is wrong.

## 3. Non-goals (later backlog steps)

- Licences, demo, payments, updates from our server, encrypted backups to the VPS, remote support,
  messages to clubs, per-club releases.
- Phone layout of the panel; more panel users and roles (data model leaves room, no UI).
- Usage counts (students, payments…) — later; step 1 sends technical data only.

## 4. Anti-goals (a failure even if it "works")

- **The app slows down, freezes or fails because the server or the internet is down.** Reporting
  must be fully in the background, never block a screen, never show errors to the club.
- **Personal data leaves the club**: no student/parent names, phones, amounts, receipt contents,
  user passwords or access codes in status or error messages.
- **A power cut corrupts the club's database or loses the queue** — same rules as the rest of the app.
- **The panel or the reporting endpoint becomes a way into our server or a club's PC.** The
  server never sends commands to the app in this step; the app only sends data out.
- Someone on the internet can fill our server with fake clubs or garbage.

## 5. Constraints

- **Server:** AlphaVPS, Sofia, Ubuntu 24.04, 2 vCPU / 4 GB / 40 GB, already hardened (key-only SSH as
  `fcadmin`, ufw 22/80/443, fail2ban, unattended upgrades with 04:00 UTC reboot). Server details
  are in Claude's memory, **not** in this public repo.
- **No second backup place for now** (owner's decision): the server's own data is backed up on the
  VPS disk only.
- **App:** Electron + `node:sqlite` + React, hy + en UI, every write power-cut safe
  (`electron/safeFile.js`: tmp + fsync + rename; SQLite migrations in `electron/db.js`).
- **Club identity already exists:** the main PC has a permanent `config.hostId` (UUID); secondary
  PCs learn it from the host's `/ping` (`getInfo` → `{ club, host, hostId }`).
  `config.mode` is `'host'` or `'client'`. Power cuts are detected at start (`electron/runMarker.js`).
- **The app repo is public**, so the server code lives in a **new private repo**
  (`arzakanyanprojects/fcmanager-server`). No secrets in either repo.
- Pyunik is live: the app change ships as a normal release (tests + QA + Opus review), and the
  owner approves the version bump, build and release.
- The panel is desktop only, one user.

## 6. Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen by owner)** | Own small server: Node.js + SQLite + React panel, Caddy in front for HTTPS | We write it (~1–2 weeks), but it grows into licences, updates, backups, payments; same language and DB as the app |
| B | Ready-made: Uptime Kuma (heartbeats) + GlitchTip (errors) | Fast, but no idea of clubs/PCs/DB size, can't hold licences/updates later, two more systems to secure on a small VPS |
| C | Backend with built-in admin (e.g. PocketBase) | Saves login/table work at first, new technology; licence signing, updates and backups still hand-written |

## 7. The design

### 7.1 Server layout (VPS)

```
Internet ──443──▶ Caddy (HTTPS, auto certificate)
                    ├─ panel.<domain>   → panel (static React build) + /api/admin/*  ─┐
                    └─ api.<domain>     → /v1/*  (app reporting)                       ├─▶ Node.js service
                                                                                        │   (one process, systemd)
                                                                                        └─▶ SQLite  /var/lib/fcm-server/fcm.db
```

- One Node.js service (LTS), run by systemd as its own unprivileged user `fcm`, listening only on
  `127.0.0.1`; Caddy is the only public entry. Ports 80/443 only (80 just redirects to HTTPS).
- Two host names on one domain: `panel.` for us, `api.` for the apps — so later the panel can be
  restricted (e.g. to our IPs) without touching the apps.
- SQLite with WAL; migrations numbered like the app's.
- **Server data backup:** a nightly SQLite backup (online backup API) into
  `/var/backups/fcm-server/`, 30 days kept. (Off-VPS copy is a later decision.)
- Secrets (session key, Telegram bot token) in an env file readable only by `fcm`
  (`/etc/fcm-server/env`), never in git.
- Deploy: `git pull` of the private repo on the VPS + build + `systemctl restart`, via a small
  deploy script. No Docker (keeps the 4 GB server simple).

### 7.2 How a PC talks to the server

**Registration (once per PC):**
1. On first run with reporting on, the PC calls `POST /v1/register` with
   `{ clubHostId, pcId, role: 'host'|'client', clubName, pcName, appVersion }`.
   - `pcId`: a new permanent UUID per PC (`config.pcId`, made once, stored power-safe like `hostId`).
   - `clubHostId`: the host's `hostId` (on a client, learned from `/ping`).
2. The server answers with a random **PC token** (32 bytes). The PC stores it (config, power-safe).
   Only a hash of the token is kept on the server.
3. The new club/PC appears in the panel as **"new — not approved"**. Data from unapproved PCs is
   stored but marked, and doesn't trigger alerts. Ashot approves and names the club once ("Pyunik").
4. Every later call carries `Authorization: Bearer <PC token>`.

**Joining a club needs proof, not just the `hostId`** (the repo is public and `hostId` is visible
on the LAN `/ping` without the access key):
- When the **main PC** registers, the server also returns a random **club join secret**
  (stored hashed on the server, power-safe in the host's config).
- A **secondary PC** gets the join secret from the host over the existing LAN connection,
  on a route that requires the access key (like every other non-`/ping` route), and sends it with
  `/v1/register`. A matching secret → the PC joins the club automatically.
- A PC that claims a `clubHostId` without the right secret is accepted only as a separate
  **"unknown PC — not approved"** entry: no alerts, never merged into the club until approved by hand.
- A second main PC claiming an already-approved club's `hostId` → also "not approved", flagged.

**When the server rejects a token (HTTP 401):**
- The PC registers again **with the same `pcId`** (and, on clients, the join secret). The server
  matches the `pcId` and gives the old record back — no duplicate PC rows.
- A club or PC **deleted** in the panel is remembered as **"removed"** (its `pcId` / `hostId`):
  new registrations from it are rejected quietly (HTTP 403 → the app stops sending for 24 h,
  then tries once again). The panel can "restore" a removed club.
- Auto-deleted unapproved entries (30 days) are simply forgotten; if the PC is still running it
  comes back as "new".
- If the server lost its data: PCs re-register and clubs appear as "new" again; Ashot approves
  them once more. Acceptable for step 1.
- A PC that lost its config gets a new `pcId` and shows as a new PC of its club (old row goes grey
  and can be deleted in the panel).

Protection against garbage: registration is rate-limited per IP (e.g. 10/hour), message bodies are
size-capped (e.g. 64 KB), unknown fields are dropped, unapproved clubs are auto-deleted after 30 days.

**Status message** — `POST /v1/status`, every **5 minutes** (and right after start):

| Field | Example | From |
|---|---|---|
| `appVersion` | `1.9.0` | `app.getVersion()` |
| `role`, `clubName`, `pcName` | `host`, `FC Pyunik`, `RECEPTION-PC` | config / settings / `os.hostname()` |
| `windows` | `10.0.26100` | `os.release()` |
| `startedAt`, `uptimeSec` | | process |
| `lastStartAfterPowerCut` | time or null | `runMarker` |
| `dbSizeBytes` (host only) | `5800000` | size of `fcmanager.db` (+ `-wal`) |
| `lastLocalBackupAt`, `lastCloudBackupAt`, `lastBackupError` (host only) | | backups code |
| `clientsConnected` (host only) | `3` + list of `{ pcId, pcName, appVersion, lastSeenAt }` | LAN server's known clients |
| `hostReachable` (client only) | `true` | LAN client |
| `diskFreeBytes` | | data drive |
| `queueSize` | how many items still waiting to be sent | local queue |

**Errors** — `POST /v1/events`, in batches (up to 100 per call):
`{ at, level: 'error'|'warn', area: 'backup'|'hdm'|'network'|'db'|'ui'|'update'|…, message, stack, appVersion }`.

What becomes an event:
- every existing `console.error('[area] …')` in `electron/main.js` (routed through a small logger);
- `uncaughtException`, `unhandledRejection` in the main process;
- renderer crashes (`render-process-gone`) and React errors (error boundary → IPC → main);
- failed HDM / printer jobs (error text only).

**Personal data rule:** before an event is queued, its message and stack are passed through a
scrubber that removes things that look like phone numbers, e-mail addresses, Armenian/Latin
person names from known places (the logger API takes a fixed message + optional technical
details, not free-form objects), amounts and receipt bodies. Rule for developers: log **IDs**,
never names.

### 7.3 In the app: local queue and sender

- New table in the club DB (next migration number): `telemetry_queue (id, kind 'status'|'event',
  body TEXT, created_at, tries)`. Inserting a row is one SQLite transaction → power-cut safe.
- A **background sender** in the main process (timer, every 5 min + on start + after reconnect):
  takes up to 100 rows, sends, deletes them **only after the server confirms** (HTTP 2xx with the
  accepted IDs). A cut in between can at most send a row twice; the server ignores duplicates
  (each row carries a client-made UUID).
- Limits so the queue never grows without end: max ~5 000 rows / 5 MB; when full, oldest
  **status** rows are dropped first, then oldest warnings; errors are kept longest. Status rows
  waiting for more than 1 day are collapsed to the latest one.
- Timeouts short (10 s), retries with backoff, never on the UI thread, never shows anything to the
  club.
- **Clients** (secondary PCs) send directly to our server, not through the host — so we still hear
  from them when the main PC is down. They keep their own queue in a small local file, written with
  `writeJsonSafe` (they don't have the club DB).
- **Settings → «Ախտորոշում» / "Diagnostics"** (hy + en): on/off switch (**on by default**), a short text
  saying what is sent and what is never sent, "last sent at", "waiting: N". Turning it off stops
  sending and empties the queue.
- Server address is a constant in the app (`https://api.<domain>`), overridable by an env variable
  for tests (`FC_TELEMETRY_URL`), like the existing `FC_*` test variables.

### 7.4 The panel

Desktop web page (React + Vite, same style as the app; English first, Armenian later if wanted).

**Login:** username + password (scrypt hash, same as the app) → 6-digit code from an authenticator
app (TOTP). 10 printed recovery codes made at setup. Session cookie: `HttpOnly`, `Secure`,
`SameSite=Strict`, 12 h. Login attempts rate-limited and logged; fail2ban also watches panel
login failures. First user is created with a command on the VPS (no sign-up page).

**Screens:**

1. **Clubs** — one row per club: name, status (🟢 main PC seen < 15 min, 🟠 < 1 h, 🔴 older),
   last seen, version, PCs online/total, DB size, last backup, errors in last 24 h,
   "new — not approved" badge.
   ```
   Club        Main PC     Version  PCs   DB      Last backup   Errors 24h
   FC Pyunik   🟢 2 min    1.9.0    3/3   5.8 MB  today 03:00   2
   ```
2. **Club page** — main PC details (all status fields), secondary PCs table, DB size chart
   (last 90 days), power-cut restarts list, latest errors, approve / rename / delete club.
3. **Errors** — all clubs, grouped by `area` + message (count, first/last seen, clubs affected),
   click → individual events with stack.
4. **Alerts** — the alert log and Telegram settings (test button).
5. **Account** — change password, reset 2FA, regenerate recovery codes, panel login history.

### 7.5 Telegram alerts (to us)

Our own new Telegram bot (made by Ashot with BotFather), token in the server env file, sent to
Ashot's chat. Checked every minute:

**Club PCs are not on all the time** (owner, 2026-12-01: switched off at night / on days off). So
each club has **working hours** in the panel (per weekday, e.g. Mon–Sat 09:00–22:00, Armenia time;
default Mon–Sun 09:00–22:00 until set), and the PC-related alerts only fire inside them:

- main PC of an approved club not seen for **> 1 hour during working hours** (one message when it
  goes silent, one when it's back); going quiet outside working hours is normal and never alerts;
- **"main PC didn't start today"**: not seen by **1 hour after opening** on a working day;
- no successful local backup **during the last working day the PC was on** (not a fixed 26 h,
  so weekends and days off don't alert);
- free disk on a club PC **< 2 GB**;
- a **new kind of error** (area + message never seen before) or the same error > 20 times/hour;
- a new club/PC waiting for approval.

Each alert is sent once per problem (not every minute) and logged in the panel.

### 7.6 Data kept on the server

- Status: latest per PC always; history thinned to 1 per hour after 7 days, kept 90 days
  (enough for the DB-size chart).
- Events: 90 days.
- Estimated size for 15 clubs × ~4 PCs: well under 1 GB.

### 7.7 Testing

- **Server:** unit tests for registration, auth, duplicate handling, size limits, alert rules,
  retention; an end-to-end test that starts the server on a random port with a temp DB.
- **App:** tests in `tests/` (`npm test`) for the queue (insert, send, delete-after-confirm,
  duplicate-safe, limits, collapse), the scrubber, the settings switch; a power-cut test (kill
  between send and delete → row sent again, server keeps one).
- **QA (qa-tester)** on host + client against a local copy of the server (`FC_TELEMETRY_URL`),
  including: no internet, server down, server slow — the app must behave exactly as today.

## 8. Decided by the owner

- Own server (approach A).
- Panel: only Ashot, from his PC; more users maybe in future.
- No second backup place for now.
- Club PCs are not on all the time → alerts follow each club's working hours (7.5).
- Domain: bought by the owner later; the server is built and tested first, the domain is
  connected when it exists. Design approved with "build it" (2026-12-01).
- Pyunik releases need the owner's OK (version bump, build, release).

## 9. Claude's calls (owner can change any)

- Server code in a new **private** repo `fcmanager-server`; the app change in this repo.
- Caddy for HTTPS; no Docker; SQLite on the server.
- Two host names: `panel.<domain>`, `api.<domain>`.
- Status every 5 minutes; alert thresholds as in 7.5.
- Secondary PCs send directly (not through the main PC).
- Diagnostics **on by default**, with a switch in Settings.
- Technical data only in step 1 (no usage counts).
- Approval per club in the panel before alerts start.
- Panel in English first.
- Joining a club needs the club join secret (handed host → client over the access-key LAN route);
  re-registration keeps the same `pcId`; deleted clubs/PCs are remembered as "removed" (7.2).
- **Order of work:** server + domain + HTTPS go live **first**; the app release that turns
  reporting on is built only after `api.<domain>` answers. The server address stays a constant
  in the app.
- New app code needed (found by the review): the host must record its LAN clients (`pcId`,
  name, version, last seen — sent with each LAN call), and `backups.js` must record the last
  successful backup time and last error.

## 10. Needed from the owner before deploy

- **Buy a domain** (any registrar) and point `panel.` and `api.` at the VPS (we'll give the exact
  DNS records).
- **Create a Telegram bot** with BotFather for our alerts and send the token privately (put it on
  the VPS himself or via a secure route — not in chat).
- Approve creating the private GitHub repo `fcmanager-server`.

## 11. Left to the builder

Library choices (HTTP framework, TOTP library, chart library), exact table schemas, file layout of
the server repo, panel styling details, logger API shape, scrubber patterns.
