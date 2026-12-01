# FCM Server (step 0 + 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Our own server that receives status messages and errors from FC Manager PCs, stores them per club, shows them in a secure admin panel and sends Telegram alerts.

**Architecture:** One Node.js service (Fastify) on `127.0.0.1:3000` with a SQLite file, behind Caddy for HTTPS. Two areas: `/v1/*` for the apps (Bearer PC token), `/api/admin/*` + static React panel for us (session cookie after password + TOTP). A timer-driven alert engine sends Telegram messages.

**Tech Stack:** Node.js 24 LTS, `node:sqlite` (same as the app), Fastify 5 (+ `@fastify/cookie`, `@fastify/static`, `@fastify/rate-limit`), `otpauth` (TOTP), React 18 + Vite for the panel, `node --test` for tests, Caddy 2, systemd.

**Spec:** `docs/superpowers/specs/2026-12-01-vps-status-reporting-design.md` (in the FC Manager repo, branch `vps-monitoring`). Read it first.

**Repo:** new **private** GitHub repo `arzakanyanprojects/fcmanager-server` (owner approves creating it), local clone `C:\Temp\ArzakanyanProjects\fcmanager-server`. Commit + push after every task.

## Team (per FC Manager `CLAUDE.md` model policy)

| Role | Agent | Model | Used for |
|---|---|---|---|
| Search/read | `explorer` | Haiku | finding things in the app repo |
| Build each task | `implementer` (brief = this task's text + Global Constraints) | Sonnet | Tasks S1–S8 |
| Task review | `reviewer` with the server checklist below | Sonnet | after each task |
| Final review | general-purpose on **Opus** | Opus | whole repo before go-live: security, data loss, auth |

Server review checklist (give it to `reviewer`): auth on every route, no secret in logs/git, input size caps, SQL only with bound parameters, cookies `HttpOnly`/`Secure`/`SameSite=Strict`, rate limits, duplicate-safe ingestion, nothing blocks on Telegram.

## Global Constraints

- Service listens on `127.0.0.1` only; Caddy is the only public entry; ports 80/443 (80 → HTTPS redirect).
- Host names: `panel.<domain>` (panel + `/api/admin/*`), `api.<domain>` (`/v1/*`). Until the domain exists the service is reached only through an SSH tunnel (`ssh -L 3000:127.0.0.1:3000 fcm-vps`); no public HTTP without TLS.
- Secrets only in `/etc/fcm-server/env` (mode 600, owner `fcm`): `SESSION_SECRET`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`. Never in git, never logged.
- Tokens: 32 random bytes, base64url; server stores only `sha256` hashes.
- Request body cap **64 KB**; events batch ≤ **100**; registration rate limit **10/hour per IP**; unknown JSON fields dropped.
- Unapproved clubs/PCs auto-deleted after **30 days**; events kept **90 days**; status history thinned to **1/hour after 7 days**, kept **90 days**.
- Panel: one user now, `admin_users` table allows more; session cookie **12 h**; 10 recovery codes; scrypt password hash.
- Working hours per club per weekday, **Asia/Yerevan** time; default **Mon–Sun 09:00–22:00**.
- Alert rules exactly as spec 7.5: silent > **1 h** in working hours (+ back message), "didn't start" by **opening + 1 h**, no backup during last working day the PC was on, free disk < **2 GB**, new error kind or same error > **20/hour**, new club/PC waiting. One message per problem.
- Server DB: WAL, numbered migrations, nightly online backup to `/var/backups/fcm-server/`, 30 kept.
- Panel in English.

## Review Focus

1. **Duplicate delivery after a power cut** — the app may resend a batch whose ack was lost; each item's `uuid` must be stored once (test in S3).
2. **Clock skew at clubs** — a PC whose clock is wrong (dead battery) sends `at` years off; the server must use its own receive time for "last seen" and alerts, keeping the PC's time only for display (test in S3, S6).
3. **Telegram down or slow** — alert sending must not block ingestion or the panel; failed sends retried on the next tick, still "once per problem" (test in S6).
4. **Working hours across midnight / days off** — a club with Sunday off or hours `18:00–02:00` must not alert wrongly (test in S6).
5. **Brute force on the panel login** — password and TOTP attempts rate-limited and logged; a correct password with a wrong code must not create a session (test in S4).

---

## File Structure

```
fcmanager-server/
  package.json            scripts: test, start, build:panel, migrate
  src/
    server.js             builds the Fastify app (export buildApp({ db, config, now, telegram }))
    main.js               reads env, opens DB, starts app + timers
    db.js                 openDatabase(file) + MIGRATIONS (like the app's electron/db.js)
    tokens.js             newToken(), hashToken(t)
    apps/register.js      POST /v1/register
    apps/ingest.js        POST /v1/status, POST /v1/events
    admin/auth.js         login, TOTP, sessions, recovery codes, requireAdmin hook
    admin/api.js          /api/admin/* (clubs, errors, alerts, account)
    alerts/engine.js      evaluate(db, now) → alerts to send; workingHours helpers
    alerts/telegram.js    sendTelegram(text)
    jobs.js               retention + thinning + auto-delete + nightly backup
    cli/create-admin.js   creates the first admin user, prints TOTP secret + recovery codes
  panel/                  React + Vite app, built to panel/dist
  deploy/                 Caddyfile, fcm-server.service, fail2ban filter+jail, deploy.sh, backup timer
  test/*.test.js
```

---

### Task S1: Repo, database and migrations

**Files:** Create `package.json`, `src/db.js`, `src/tokens.js`, `.gitignore` (`node_modules`, `*.db*`, `panel/dist`, `.env*`), `README.md`, `test/db.test.js`

**Interfaces — Produces:**
- `openDatabase(file: string) → DatabaseSync` (WAL, `foreign_keys=ON`, runs migrations via `PRAGMA user_version`)
- `newToken() → string` (32 bytes base64url), `hashToken(t: string) → string` (sha256 hex)
- Tables (migration 1):
  - `clubs(id, host_id UNIQUE, name, approved INTEGER, removed INTEGER, join_secret_hash, hours_json, created_at, approved_at)`
  - `pcs(id, pc_id UNIQUE, club_id NULL REFERENCES clubs, role, pc_name, token_hash, approved INTEGER, removed INTEGER, flagged TEXT NULL, created_at, last_seen_at, last_status_json)`
  - `statuses(id, pc_ref REFERENCES pcs ON DELETE CASCADE, received_at, body_json)`
  - `events(id, uuid UNIQUE, pc_ref, club_id, received_at, at, level, area, message, stack, app_version)`
  - `alerts(id, club_id, kind, key, opened_at, closed_at, sent_at, text)` — `UNIQUE(kind, key, opened_at)`
  - `admin_users(id, username UNIQUE, password_hash, totp_secret, recovery_json, created_at)`
  - `admin_sessions(id, user_id, token_hash UNIQUE, created_at, expires_at)`
  - `admin_logins(id, username, ip, ok INTEGER, reason, at)`

- [ ] **Step 1:** Init repo (`npm init`, deps from Tech Stack), private remote (after owner approval).
- [ ] **Step 2: Failing tests** `test/db.test.js`: `opens with WAL and user_version = 1`; `migrations are idempotent (open twice)`; `hashToken is stable and != token`; `newToken gives 43 base64url chars`.
- [ ] **Step 3:** Implement `db.js`, `tokens.js`. Run `npm test` → PASS.
- [ ] **Step 4:** Commit `S1: repo, db, migrations` and push.

### Task S2: Registration and app authentication

**Files:** Create `src/server.js`, `src/apps/register.js`; Test `test/register.test.js`

**Interfaces:**
- Consumes: S1.
- Produces:
  - `buildApp({ db, now = () => Date.now(), telegram = async () => {} }) → FastifyInstance`
  - `POST /v1/register` body `{ clubHostId, pcId, role: 'host'|'client', clubName, pcName, appVersion, joinSecret? }` → `200 { token, joinSecret? }` (joinSecret only to a **host**), `403 { error: 'REMOVED' }`, `429`, `400`.
  - Fastify hook `requirePc` (Bearer token → `request.pc` row) used by S3; `401 { error: 'TOKEN' }` on unknown token.

Rules (spec 7.2):
- New `hostId` + role host → new club (`approved=0`), returns token + new join secret.
- Same `pcId` again → same PC row, **new token** (old one stops working), join secret re-sent if host.
- Client with matching join secret → joins club, `approved` follows the club. Without/wrong secret → PC with `club_id=NULL`, `flagged='NO_SECRET'`.
- Second host claiming an approved club's `hostId` with a different `pcId` and no valid join secret → separate entry `flagged='HOST_CLAIM'`, not approved.
- Removed club or PC → `403 REMOVED`.

- [ ] **Step 1: Failing tests:** `host registers → club not approved, token + joinSecret returned`; `same pcId re-registers → same pc row, old token rejected with 401`; `client with right joinSecret joins the club`; `client with wrong joinSecret → flagged NO_SECRET, club_id null`; `second host for approved club → flagged HOST_CLAIM`; `removed club → 403 REMOVED`; `11th registration from one IP within an hour → 429`; `body over 64 KB → 413`; `unknown fields are ignored`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement (use `app.inject` in tests, no real port). **Step 4:** Run → PASS. **Step 5:** Commit + push.

### Task S3: Status and events ingestion

**Files:** Create `src/apps/ingest.js`; Test `test/ingest.test.js`

**Interfaces:**
- Consumes: `requirePc`, tables.
- Produces:
  - `POST /v1/status` body = status object (spec 7.2 table; all fields optional except `appVersion`) → `200 { ok: true }`. Updates `pcs.last_seen_at = now()` (**server time**), `last_status_json`, inserts into `statuses`. For a host, updates its LAN clients' rows from `clientsConnected` only as display info (they report themselves too).
  - `POST /v1/events` body `{ events: [{ uuid, at, level, area, message, stack, appVersion }] }` (≤100) → `200 { accepted: [uuid…] }` — includes uuids already stored (duplicates are acked, not re-inserted).
  - `message` trimmed to 2 000 chars, `stack` to 8 000.

- [ ] **Step 1: Failing tests:** `status sets last_seen_at to server time even if body.at is 2003`; `status without token → 401`; `same event uuid twice → stored once, acked both times`; `101 events → 400`; `long message is trimmed to 2000`; `events from unapproved pc are stored with its club_id (or null)`.
- [ ] **Steps 2–5:** run fail → implement → pass → commit + push.

### Task S4: Admin login (password + TOTP + recovery codes)

**Files:** Create `src/admin/auth.js`, `src/cli/create-admin.js`; Test `test/auth.test.js`

**Interfaces — Produces:**
- `POST /api/admin/login` `{ username, password }` → `200 { step: 'totp', ticket }` (ticket valid 5 min, single use) or `401`.
- `POST /api/admin/totp` `{ ticket, code }` (6-digit TOTP or a recovery code) → sets cookie `fcm_session` (`HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=43200`) → `200 { ok: true }`.
- `POST /api/admin/logout`, `GET /api/admin/me`.
- Hook `requireAdmin` for all other `/api/admin/*` routes → `401` without a valid session.
- Rate limits: 5 login attempts / 15 min per IP and per username; every attempt written to `admin_logins` and to the log line `ADMIN_LOGIN_FAIL ip=…` (for fail2ban).
- CLI: `node src/cli/create-admin.js <username>` → asks password twice on the TTY, prints `otpauth://` URL (and a terminal QR), prints 10 recovery codes once; stores scrypt hash and hashed recovery codes.
- `POST /api/admin/account/password`, `/account/totp-reset`, `/account/recovery-codes` (all need current password).

- [ ] **Step 1: Failing tests:** `right password + wrong code → no cookie`; `right password + right TOTP → cookie with HttpOnly, Secure, SameSite=Strict`; `ticket cannot be used twice`; `recovery code works once only`; `6th attempt in 15 min → 429`; `admin route without cookie → 401`; `expired session → 401`; `login attempts are logged ok/failed`.
- [ ] **Steps 2–5:** run fail → implement → pass → commit + push.

### Task S5: Admin API (clubs, PCs, errors, alerts)

**Files:** Create `src/admin/api.js`; Test `test/admin-api.test.js`

**Interfaces — Produces (all behind `requireAdmin`):**
- `GET /api/admin/clubs` → `[{ id, name, approved, removed, status: 'green'|'orange'|'red'|'off-hours', lastSeenAt, appVersion, pcsOnline, pcsTotal, dbSizeBytes, lastBackupAt, errors24h, waiting: boolean }]` — green < 15 min, orange < 1 h, red older **during working hours**; `off-hours` outside them.
- `GET /api/admin/clubs/:id` → club + `pcs[]` (with `last_status_json` parsed) + `dbSize[]` (daily max, 90 days) + `powerCuts[]` + `latestErrors[]`.
- `POST /api/admin/clubs/:id/approve` `{ name }`, `/rename` `{ name }`, `/remove`, `/restore`, `/hours` `{ hours: { mon: ['09:00','22:00'] | null, … } }`.
- `POST /api/admin/pcs/:id/approve` `{ clubId }` (attach a flagged PC), `/remove`.
- `GET /api/admin/errors?days=7` → grouped `{ area, message, count, firstAt, lastAt, clubs: [names] }`; `GET /api/admin/errors/items?area&message` → events.
- `GET /api/admin/alerts` → alert log; `POST /api/admin/alerts/test` → sends a Telegram test.

- [ ] **Step 1: Failing tests:** `clubs list shows waiting badge for unapproved`; `status colour uses working hours (off-hours at 23:30 Yerevan)`; `approve names the club and its PCs become approved`; `remove then register again → 403`; `restore lets it register again`; `hours validation rejects '25:00'`; `errors grouped by area+message with count`.
- [ ] **Steps 2–5:** run fail → implement → pass → commit + push.

### Task S6: Alert engine + Telegram

**Files:** Create `src/alerts/engine.js`, `src/alerts/telegram.js`, wire timer in `src/main.js`; Test `test/alerts.test.js`

**Interfaces — Produces:**
- `isWorkingTime(hours, date: Date) → boolean` (Asia/Yerevan, supports ranges over midnight like `['18:00','02:00']`, `null` = day off)
- `openingToday(hours, date) → Date|null`
- `evaluate(db, now: Date) → Array<{ kind, clubId, key, text, close?: true }>` — kinds: `SILENT`, `BACK`, `NOT_STARTED`, `NO_BACKUP`, `LOW_DISK`, `NEW_ERROR`, `ERROR_BURST`, `WAITING_APPROVAL`
- `runAlerts({ db, now, telegram }) → Promise<void>` — opens/closes rows in `alerts`, sends only unsent ones, marks `sent_at` on success, leaves unsent on failure (retried next tick).
- `sendTelegram(text) → Promise<void>` using `TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID`, 10 s timeout.
- Timer: every **60 s**.

- [ ] **Step 1: Failing tests:** `silent 61 min in working hours → one SILENT`; `still silent next tick → no second message`; `back → BACK message, alert closed`; `silent at 23:00 when hours end 22:00 → nothing`; `Sunday off → no NOT_STARTED`; `hours 18:00–02:00, silent at 01:30 → SILENT`; `not seen by opening+1h → NOT_STARTED`; `no backup on last working day the PC was on → NO_BACKUP; weekend doesn't count`; `disk 1.5 GB → LOW_DISK`; `first-ever area+message → NEW_ERROR; 21 same in an hour → ERROR_BURST`; `unapproved club → WAITING_APPROVAL once`; `telegram throws → alert stays unsent and is sent next tick`; `unapproved clubs never get PC alerts`.
- [ ] **Steps 2–5:** run fail → implement → pass → commit + push.

### Task S7: Retention jobs and server backup

**Files:** Create `src/jobs.js`, wire in `src/main.js`; Test `test/jobs.test.js`

**Interfaces — Produces:** `runRetention(db, now)` (events > 90 d deleted; statuses > 7 d thinned to 1/hour per PC, > 90 d deleted; unapproved clubs/PCs > 30 d deleted, removed ones kept), `backupDb(db, dir, now)` (`VACUUM INTO` tmp + fsync + rename, like the app's `backups.js`; keep 30), both scheduled daily at **03:30 UTC**.

- [ ] **Step 1: Failing tests:** `events older than 90 days deleted`; `statuses of day 8 thinned to one per hour`; `unapproved club of 31 days deleted, removed club kept`; `backup file is a valid sqlite db; 31st backup prunes the oldest`.
- [ ] **Steps 2–5:** run fail → implement → pass → commit + push.

### Task S8: Panel (React)

**Files:** Create `panel/` (Vite + React), pages `Login.jsx`, `Clubs.jsx`, `Club.jsx`, `Errors.jsx`, `Alerts.jsx`, `Account.jsx`; served by `@fastify/static` from `panel/dist` on the panel host; Test `test/panel-smoke.test.js`

**Interfaces — Consumes:** S4, S5 routes only (no other API).

Screens as spec 7.4 (Clubs table with the sketch's columns; Club page with PCs table, DB size chart, power cuts, latest errors, approve/rename/remove/restore, working hours editor; Errors grouped → items with stack; Alerts log + Telegram test; Account). Desktop layout only. No local storage of anything except UI preferences.

- [ ] **Step 1: Failing test** `panel-smoke`: build exists, `GET /` on panel host returns index.html, `GET /api/admin/clubs` without cookie → 401 (the panel never bypasses auth).
- [ ] **Step 2:** Implement pages; `npm run build:panel`.
- [ ] **Step 3:** Run tests → PASS; manual check through SSH tunnel with seeded data (`npm run seed:demo` script creating 2 fake clubs in a temp DB, never on the VPS DB).
- [ ] **Step 4:** Commit + push.

### Task S9: Deploy to the VPS

**Files:** Create `deploy/Caddyfile`, `deploy/fcm-server.service`, `deploy/fail2ban/filter.d/fcm-admin.conf`, `deploy/fail2ban/jail.d/fcm-admin.local`, `deploy/fcm-backup.timer`, `deploy/deploy.sh`, `deploy/README.md`

- `fcm-server.service`: `User=fcm`, `EnvironmentFile=/etc/fcm-server/env`, `ExecStart=/usr/bin/node src/main.js`, `Restart=always`, `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ReadWritePaths=/var/lib/fcm-server /var/backups/fcm-server`.
- Caddyfile: two sites `panel.{$DOMAIN}` and `api.{$DOMAIN}` → `reverse_proxy 127.0.0.1:3000`; `api.` only passes `/v1/*`; `panel.` blocks `/v1/*`; security headers (HSTS, no-sniff, frame-deny). **Not enabled until the domain exists** (spec: domain later).
- fail2ban jail on `ADMIN_LOGIN_FAIL` lines (journald), 5 fails / 15 min → 1 h ban.
- `deploy.sh` (runs on the VPS as `fcadmin`): `git pull` → `npm ci --omit=dev` → `npm run build:panel` → `npm test` → `sudo systemctl restart fcm-server` → health check `curl -fsS 127.0.0.1:3000/health`.
- Install Node 24 LTS from NodeSource, create user `fcm`, dirs `/var/lib/fcm-server` (700), `/etc/fcm-server` (700), `/var/backups/fcm-server`.
- Add `GET /health` (no auth, returns `{ ok: true }` only, bound to localhost check in Caddy: not exposed).

- [ ] **Step 1:** Ask the owner before each server change that could cut access (memory rule). Install Node, user, dirs, service; deploy; `curl 127.0.0.1:3000/health` on the VPS → `{"ok":true}`.
- [ ] **Step 2:** `create-admin.js` run **by the owner** in his own terminal (password + TOTP setup are his).
- [ ] **Step 3:** Panel check through the SSH tunnel: login with password + TOTP, empty clubs list.
- [ ] **Step 4:** Telegram: owner creates the bot and writes the token into `/etc/fcm-server/env` himself; test button sends a message.
- [ ] **Step 5 (when the domain exists):** DNS A records `panel`, `api` → VPS IP; enable Caddy; `curl -I https://api.<domain>/v1/register` → `405`/`400` with a valid certificate; `http://` → redirect.
- [ ] **Step 6:** Opus review of the whole server repo (security, auth, data loss, duplicate ingestion), fix findings, commit + push.
