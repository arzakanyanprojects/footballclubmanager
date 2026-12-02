# FC Manager — backlog

Ideas and planned work not started yet. Newest at the top. Move an item to a spec in
`docs/superpowers/specs/` when work on it begins.

---

## Licence payments (clubs paying us)

**Added:** 2026-12-01 · **Status:** idea · **Size:** small (step 1) → medium (step 2)

### What we want
A way for clubs to pay us for their licences, connected to licence management on the admin
platform, so a payment renews the licence.

### Plan
1. **First: invoice + bank transfer (manual).** Clubs are companies and usually pay by bank
   transfer against an invoice (they need a tax invoice for their accounting). On the admin
   platform: create the invoice → mark it "paid" when the money arrives → renew the licence in
   one click. Enough for the first 5–10 clubs.
2. **Then: online card payment.** Stripe does not serve Armenia — use an Armenian bank's online
   card payment service (Ameriabank, Inecobank, ACBA… for ArCa / Visa / Mastercard) or
   Idram / Telcell. A payment page on the VPS and a «Վճարել» / "Pay" button in the app. When the
   bank confirms the payment (server-to-server confirmation, never trusting the browser), the
   licence renews automatically and the club gets a receipt.
3. **Later: saved card with automatic monthly / yearly charging** (most Armenian banks support it).

### Pricing models to decide
- per club per month, or per year with a discount;
- by size: number of PCs or number of students;
- a club's own custom changes (its own code branch, see the per-club codebase item) charged
  separately — per change or a monthly support fee;
- remote support included or paid extra.

### Rules
- Reminders 14, 7 and 1 days before expiry, in the app and by email / Telegram (to the club, and
  to us on the admin platform).
- **Grace period after expiry** (e.g. 7 days — bank transfers in Armenia can take 1–2 days)
  before the app goes read-only.
- **Never delete data for not paying** — read-only only, unlocked as soon as the payment is in.
- Payment history per club on the admin platform (paid on, amount, invoice, method).
- A payment must never renew a licence twice (same payment ID processed once) — the same
  "no double saves" rule as in the app.

### Before building — ask the accountant
- To sell licences we need a company or a registered sole trader.
- Which tax invoices we must issue (e-invoicing), and whether card payments need a fiscal
  receipt on our side.

---

## Admin platform on our server: see all clients at a glance

**Added:** 2026-12-01 · **Status:** idea · **Size:** medium (grows with the other VPS items)

### What we want
A web page on our VPS (only for us, with login) showing what is happening at every client: their
main PC, connected secondary PCs, licences, database sizes, metrics and stats.

### What it shows
- **Clubs list:** club name, licence type (demo / paid), **days until the licence expires**
  (demos and paid ones about to expire highlighted), club's code branch and version installed.
- **Main (host) PC per club:** online / last seen, app version, Windows version, uptime,
  power-cut restarts detected, free disk space, **database size** and its growth over time.
- **Secondary PCs:** how many are connected now / registered, their versions, last seen
  (shows clients stuck on an old version or that can't reach the host).
- **Backups:** last local backup, last VPS backup, size, failures.
- **Errors:** new errors per club (from the log-reporting item), most common errors across clubs.
- **Usage stats (counts only):** number of students, groups, payments this month, receipts
  printed, active users — to see which clubs really use the app (and demos that are not used).
- **Updates:** which clubs have taken a release, which are behind.
- **Support:** remote-support sessions log (from the remote-support item).
- **Alerts to us (Telegram):** host offline for long, backups stopped, disk almost full,
  licence/demo expiring in N days, new error type.

### Design notes
- Data comes from a **heartbeat** the host PC sends every few minutes (same channel as the
  log-reporting item); the host reports its secondary PCs too. Works through power cuts: missed
  heartbeats just show "last seen", queued data is sent when back online.
- **Privacy:** counts and sizes only — no student/parent names, phones, amounts per person.
- **Security:** HTTPS, login with a strong password + 2FA for us, never public.
- Later: other actions from this page (start a support request, push a club's update) — each one
  logged.

### Licence management from the platform (owner asked, 2026-12-01)
- **Create:** new club → club ID, name, type (demo / paid), number of PCs, features, start and
  expiry date → the server signs the licence. The club's data key is created once here (see the
  licence item) and never changes.
- **Renew / extend:** new expiry date (e.g. +1 year); extend a demo by N days; upgrade (more PCs,
  more features). Same club, same data key, so all backups stay readable.
- **Move to a new PC:** when a club's PC dies (it happened to us in 2026-11), release the old PC
  and allow the new one, without a new licence.
- **Suspend / revoke:** e.g. not paid. The app goes read-only (same as an expired demo), data
  is never deleted.
- **History per club:** every licence issued, renewed, changed, who did it and when.
- **Optional later:** payment record per licence (paid on, amount, invoice), reminders to us
  before a licence expires so we contact the club in time.
- **How the new licence reaches the club:** automatically with the next heartbeat when the main
  PC is online; if the club has no internet, we give them a licence code/file to enter by hand.
  Revoking only takes effect when the app next goes online.
- **Offline rule — owner's idea (2026-12-01): 7 days offline, counted by the PC clock, no going
  back in time.**
  - Every successful contact with our server saves the **server's time** ("last online").
    While offline the app counts days on the PC clock from that moment; any successful contact
    (even one minute online) restarts the 7 days.
  - **Rollback protection:** the app keeps the **latest time it has ever seen** (from the PC
    clock, server time and the newest record in the database, e.g. a payment or attendance date),
    stored signed in more than one place (DB + config). If the PC clock is earlier than that,
    time went backwards → the 7 days don't restart; the app asks to go online.
  - Day 4–7: a banner «Միացեք համացանցին» / "Connect to the internet — N days left".
    After day 7: **read-only** (view and export work, no new entries) — never locked out, never
    data deleted. Going online once unlocks immediately.
  - **Power-cut trap to handle:** an old PC with a dead clock battery resets its clock (to 2000s
    or a wrong date) after a power cut. That looks like "going back in time" but is not
    cheating. So a backwards clock must not punish permanently: show "the PC's date is wrong",
    allow fixing the date, and accept once time is again later than the latest time seen, or
    once the app reaches our server. Same for a clock that jumps far forward (wrong year): don't
    expire the licence because of it — ask to go online to confirm.
  - Same rules apply to the 7-day demo.
- **Security — the signing key is the most important secret:** whoever has it can make licences.
  Keep it off the public web server if possible (a separate signing service or hardware key),
  back it up offline, 2FA for platform logins, every licence action logged. Losing it would
  mean every club needs a new licence.

### More for the admin platform (owner chose these, 2026-12-01)
Not wanted: HDM health per club.

**Releases and code**
- **Release control:** upload a build, choose which clubs get it; try on one club first, then the
  rest; roll a single club back to its previous version.
- **Per-club code overview:** each club's branch, how far behind core it is, which important core
  fixes it hasn't received yet.
- **Remote settings per club:** turn screens/features on or off, change texts, without a new
  build (cheaper than a code branch for small wishes). Signed by our server, applied by the app.

**Talking to clubs**
- **Support requests from the app:** «Հաղորդել խնդրի մասին» / "Report a problem" attaches a
  screenshot and logs (no personal data); we track it (open / in progress / done) with history
  per club.
- **Messages shown in the app:** e.g. maintenance tonight, "what's new", to one club or all.
- **Feature requests per club:** what each club asked for and what we charged (ties to the
  per-club codebase and payments items).

**Our business**
- **Income and clubs at a glance:** monthly income, clubs per plan, licences expiring this month,
  unpaid invoices, demo → paid conversion.
- **Small client list (CRM):** owner and accountant contacts, phones, contract, notes, call
  history. The registered contacts are also used to verify identity (password recovery below).
- **Demo leads:** who installed a demo, how much they used it, when to call them.

**Safety and health**
- **Security events at clubs:** many failed logins, access-code changes, unknown PCs trying to
  connect.
- **Health of the VPS itself:** disk, CPU, HTTPS certificate expiry, and **a backup of the VPS
  itself** to another place — it holds every club's backups, so it must not be a single point
  of failure.
- **Our team accounts with roles:** e.g. support can see clubs but not issue licences; every
  action of ours logged.

**Remote actions (only after the club approves)**
- "Back up now", "collect diagnostics", "check the HDM connection" for one club.

---

## Password recovery

**Added:** 2026-12-01 · **Status:** idea · **Size:** small–medium

### Today
User passwords in the app are stored as scrypt hashes (`electron/auth.js`). An admin can set
another user's password, but if the **only admin** (or every admin) of a club forgets the password,
there is no way back in without editing the database by hand.

### 1. A club's admin lost their password → we help from the admin platform
- On the login screen: «Մոռացել եմ գաղտնաբառը» / "Forgot password" → the app shows a
  **request code** (club ID + this PC + a random one-time number).
- The club calls us / sends it. We **verify identity** using the contacts registered in the
  client list (call the owner on the registered phone) — never just because someone asked.
- The admin platform makes a **one-time reset code**, signed with our key, valid only for that
  club, that PC, that user and that request, for ~30 minutes. Works by phone too (no internet
  needed — power cuts).
- The club enters it and sets a **new password themselves** — we never see or know any password,
  and we cannot read their data with it.
- Logged on both sides (who, when, which user); all other sessions of that user are logged out.
- **Without us:** a printed recovery code shown once when the club is set up (kept by the owner)
  can also reset the admin password.

### 2. We lost the password to our own admin platform
- 2FA on every platform login; **printed recovery codes** made at setup, kept offline.
- At least **two platform admins** who can reset each other.
- Last resort: a command on the VPS over SSH (key only).
- **No password reset by email alone** — whoever gets into that email would control every
  club's licences.

---

## Remote support (only after the club approves)

**Added:** 2026-12-01 · **Status:** idea · **Size:** small (step 1) → medium (step 2)

### What we want
We can connect to a club's PC to help them, **only after they approve**, as a support service.

### Plan
1. **First: ready-made remote desktop, self-hosted on our VPS.** RustDesk (open source, like
   AnyDesk) with its server (ID + relay) on our VPS, so sessions go through our server.
   - In FC Manager: a **«Support» button** (hy + en) that starts RustDesk, shows the club's ID
     and tells us (e.g. Telegram to us) that the club is waiting for help.
   - The club must press **Accept** for every session; they can end it any time.
   - Covers app, Windows, printer/HDM and network problems.
2. **Later: remote diagnostics without the screen** (works with the log-reporting item): after
   approval we see logs, settings, backup status, version, disk space, HDM connection test.
   Often enough to find the problem without disturbing the club.
3. **Only if clubs complain about privacy:** support built into the app that shares only the
   FC Manager window (WebRTC through a relay on the VPS, banner «Support connected», End
   button). Large work; doesn't help with Windows/printer problems.

### Rules (any option)
- No silent access: every session needs the club's approval at that moment.
- The club always sees that we are connected and can stop it.
- Every session is logged (who, when, how long), kept on the VPS.
- During support we see students' and parents' personal data — cover this in the licence /
  service terms.
- The RustDesk server must be secured like the rest of the VPS (keys, firewall, updates).

---

## Demo version (7 days)

**Added:** 2026-12-01 · **Status:** idea · **Size:** small–medium (builds on the licence item)

### What we want
A demo version a new club can install and use for **7 days**, so they can try FC Manager before
buying a licence.

### Design notes
- **A demo is a licence of type `demo`** (same signed licence as the licence item), valid 7 days.
  Converting to paid = entering a full licence; **all data entered during the demo is kept**.
- **Count from the server, not the PC clock.** On first run the app registers with our VPS
  (install ID / machine ID) and the server records the start date and signs the demo licence.
  This stops "change the Windows date" and "uninstall and install again" from restarting the 7
  days. If there is no internet on first run, allow a short grace period, then require it.
- **Clock checks offline:** remember the latest time seen; if the PC clock goes backwards, treat
  the demo as expired (or ask to connect to the internet).
- **When the 7 days end — never lose or lock away their data:** the app opens read-only (view and
  export work, no new entries) with a screen to enter a licence or contact us. Deleting or hiding
  data would make a club angry and lose the sale.
- **Show the days left** in the app (e.g. top bar: «Փորձնական տարբերակ — մնաց 5 օր» / "Demo — 5
  days left"); all new strings in hy and en.
- **HDM fiscal receipts — decided (owner, 2026-12-01):** the demo never prints real fiscal
  receipts (they go to the tax system). HDM works in test mode only, or is blocked.
- **Other limits during the demo — to discuss later with the owner:** VPS backups,
  notifications, updates (allowed or not during the demo); max number of PCs / students.
- **Optional:** a "load sample data" button (made-up groups, students, payments) so the demo looks
  alive before the club enters its own data.
- **We see demos on the server:** who installed, when it expires, whether they used it (from the
  log/heartbeat item) — so we know whom to call before the 7 days end.

---

## A separate codebase per club (tenant) on our server

**Added:** 2026-12-01 · **Status:** idea · **Size:** medium to set up, ongoing cost per club

### What we want
Each club gets **its own version of the code**, not one shared code for everyone. Clubs in Armenia
each want things their own way (screens, receipts, rules, reports), and the differences can be
big. Our server holds each club's code, builds its installer, and serves its updates.

### Design notes
- **Per club on the server:** its own code (repo or branch), its own builds, its own update channel
  (`https://updates.<domain>/<clubId>/` → `latest.yml` + exe + blockmap), its own licence, logs and
  backups. A club only ever receives its own builds.
- **How to keep the cost under control:** with N fully separate copies, every fix (e.g. the HDM
  receipt rule, power-cut safety, security fixes) has to be made N times, and clubs drift apart
  until a fix no longer applies cleanly. Recommended shape, still "own code per club":
  - one **core** branch (`main`): database safety, backups, HDM/fiscal, network, updater,
    licence, logging — the parts that must be right for everyone;
  - one **branch per club** (`club/<clubId>`) made from core, where that club's changes live —
    any screen, rule or report can be changed there, as much as the club wants;
  - core fixes are merged into each club branch (tests run per club before its build is
    released); club changes never go back into core unless we choose to.
  - Lighter differences (texts, logo, prices, which screens are shown, receipt wording) can be
    settings instead of code, so not every wish needs its own branch.
- **Database:** each club branch may add its own tables/columns, but migrations must stay
  numbered without clashes (e.g. core uses v1–v999, club migrations use a separate range or
  their own migration table) so a core update never breaks a club's data.
- **Server pieces:** git hosting for the club repos/branches (private), a build step per club
  (Windows build machine or CI runner, since the installer is built for Windows), the per-club
  update folders, and a page listing each club: its branch, version installed, last backup,
  last errors (from the log-reporting item).
- **Example workflow — club 2 asks for a change:** we find it in `club/club2`, change it there,
  test, build club 2's installer, upload it to club 2's update folder → **only club 2's PCs
  update**; every other club stays on its own version and doesn't notice anything. Each club has
  its own version numbers (e.g. `1.9.0-club2.3`) so we always know what each club runs.
- **Release per club:** build → QA for that club → upload to that club's update folder. Asking
  the owner before releasing still applies per club.
- **Open questions:** how many clubs before full copies become too costly to maintain; who pays
  for club-specific work; whether a club can later move back onto the plain core version.

---

## Updates from our own server, then make the GitHub repo private

**Added:** 2026-12-01 · **Status:** idea · **Size:** small–medium

### What we want
The app downloads updates from our VPS instead of GitHub Releases, so the GitHub repository can
be made private.

### Today
`electron/updater.js` uses electron-updater with `build.publish` = GitHub provider
(`arzakanyanprojects/footballclubmanager`), checks every 30 min, downloads in the background,
installs after a 3-minute warning. Releases are published with `gh release create`.

### Design notes
- Switch `build.publish` to the **`generic` provider** with a URL on our server
  (e.g. `https://updates.<domain>/fcmanager/`). The server only has to serve static files:
  `latest.yml`, the `.exe` and its `.blockmap` (HTTPS required).
- Release step: `npm run dist`, then upload those 3 files to the server (upload the exe and
  blockmap first, `latest.yml` **last**, so clients never see a version whose files are missing).
  Keep older versions on the server for rollback.
- **Order matters — do not make the repo private first.** Versions up to 1.8.2 look for updates on
  GitHub. If the repo goes private before they update, they can never update again (someone would
  have to reinstall by hand at the club). Plan:
  1. release a version that points at our server (and keep publishing it on GitHub too);
  2. wait until every club PC shows that version (the log/status reporting item below can confirm);
  3. only then make the repo private.
- Later, with licences: the update server can require a valid licence (per-club token in the
  request header) and offer different channels (stable / test) per club.
- Note: a private repo hides the source on GitHub, but the installed app's JS (in `app.asar`) is
  still readable by anyone with the installer — see the copy-protection caveat in the licence item.
- Power-cut safety: electron-updater already verifies the download hash (sha512 in `latest.yml`)
  before installing; keep it that way.

---

## Background reporting of logs and app errors to our server

**Added:** 2026-12-01 · **Status:** idea · **Size:** medium

### What we want
A background worker in the app that sends logs and app errors to our VPS, so we see problems at
the clubs without someone calling us or sending screenshots.

### Today
Errors only go to `console.error` (e.g. `[backup] failed`, `[restore] failed`, `[host] could not
start LAN server` in `electron/main.js`). In the installed app nobody sees them and they are lost.
There is no log file and no `uncaughtException` / `unhandledRejection` handler.

### Design notes
- **Local log first:** a small logger in the main process writing to a log file in the data folder
  (rotating, e.g. 7 days / a few MB), and catching `uncaughtException`, `unhandledRejection`,
  renderer crashes (`render-process-gone`) and React errors (error boundary → IPC to main).
  Client PCs log too and send through the host or directly.
- **Outbox → send:** entries go into a local queue (like the email/Telegram `outbox`) and a
  background timer sends them in batches to the VPS over HTTPS. If there is no internet (power
  cuts), they wait and are sent later; nothing is lost and nothing blocks the app.
- **What is sent:** time, app version, PC role (host/client), Windows version, level, area
  (`backup`, `hdm`, `network`…), message, stack trace. Plus a small heartbeat (version, last
  backup time, disk space) so we can see which clubs are on old versions or stopped backing up.
- **Privacy:** no student/parent names, phones, amounts or receipt contents in logs — strip them or
  send only IDs. Club identity = licence/club ID once licences exist (anonymous install ID until
  then). Settings switch to see what is sent.
- **Server side:** an HTTPS endpoint that stores entries per club, simple page to browse them, and
  alerts (Telegram to us) for new error types or a club whose backups stopped.
- Power-cut safety: the log file is append-only and the queue lives in SQLite, so a cut can lose
  at most the last line, never corrupt the database.

---

## VPS: encrypted club backups, tied to licences

**Added:** 2026-12-01 · **Status:** idea, not designed · **Size:** large (licence + crypto + server)

### What we want
1. Each club's app sends its database to our VPS (public IP), **encrypted on the club PC before
   it leaves**. The VPS stores only encrypted files and can never read club data.
2. Apps get **licences** (future). A licence must:
   - stop the app from being copied to another club / PC and used without one;
   - be the thing that **encrypts and decrypts that club's data**, so a backup made under club A's
     licence can only be opened with club A's licence ("matching" licence ↔ data).

### Design notes (to be settled in the spec)
- **Licence file** = club ID, club name, expiry, allowed features, max PCs, signed by our private
  key (e.g. Ed25519). The app checks the signature with a public key built into the app. Only we can
  issue licences.
- **Keys:** each club gets a random data key (AES-256-GCM) once. Backups are encrypted with that key.
  The data key is stored *wrapped* (encrypted) by a secret that comes with the club's licence, so:
  - the right licence → can unwrap the key → can restore; another club's licence → cannot;
  - renewing or upgrading a licence must **not** change the data key (old backups stay readable),
    so the wrapping secret is per club, not per licence file.
- **Losing the licence = losing the backups**, unless there is a recovery path. Decide: a printed
  recovery code kept by the owner, and/or an escrow copy held by us (then we *could* read data —
  privacy trade-off to decide with the owner).
- **Upload:** from a consistent snapshot (same as the restore points), written with
  `safeFile` semantics; the VPS keeps the previous copy until the new one is fully received and its
  checksum verified (power cut mid-upload must never leave the club with no good backup).
  Keep several restore points on the VPS (e.g. hourly × 30 days), not just the latest.
- **Restore:** new PC → install → enter licence → list the club's backups on the VPS → download →
  decrypt → normal restore flow.
- **VPS side:** HTTPS only (domain + Let's Encrypt), auth per club derived from the licence,
  per-club storage quota, SSH by key only, firewall open on 443 only.
- **Copy protection caveat:** the repo is public and Electron JS can be patched, so a licence
  check in the app alone is only a deterrent. Real protection = things that need *our* server
  (VPS backups, notifications, updates) only work with a valid, unrevoked licence.
- **Open questions:**
  - Bind licence to a machine (hardware ID) or only to a club + number of PCs? Hardware binding
    hurts when a PC dies (it happened in 2026-11).
  - Encrypt the live local `fcmanager.db` too? `node:sqlite` has no built-in encryption
    (SQLCipher would mean a different driver) — separate item if wanted.
  - Online licence check how often, and how long the app keeps working offline (power cuts often
    take the internet down too).
  - Where the existing Google Drive copy fits: keep it, or replace it with the VPS.

### Related later items (from the same discussion)
- Email / Telegram notifications and payment reminders run on the VPS so they keep working when
  the club PC is off.
- Read-only owner view (dashboard, debts, attendance) on the VPS.
- Multi-club: one database file per club (see discussion 2026-12-01), VPS keeps each club apart.

---

## Architecture decision (2026-12-02): the club's main PC stays the source of truth

**Decided by the owner.** FC Manager keeps its logic: each club's database lives on that club's **main PC**
(works offline, drives the HDM fiscal printer, power-cut safe). Our VPS is **not** the club's live
database. The VPS is: (1) the admin panel + monitoring of all clubs (status, errors, alerts),
(2) the **secondary, encrypted copy** of each club's database (see "VPS: encrypted club backups"),
(3) later licences, updates, support and payments.
Why not "no main PC, everything on the VPS": no internet = no work and no fiscal receipts at the club
(power cuts often take the router down), HDM printing is local to the club's network, every action
would add ~150 ms, all clubs would stop together if the VPS fails and the owner would carry all
clubs' children's data and uptime, and an "encrypted, we can't read it" backup design would no
longer hold. A full cloud-hosted tier could come much later (needs a safe offline/sync story).

## Remote access for club staff (VPN)

**Added:** 2026-12-02 · **Status:** idea, test first · **Size:** medium

Staff working remotely run the normal FC Manager app as a secondary computer connected to the
club's main PC through a private network (WireGuard hosted on our VPS).
- One separate WireGuard network per club (club A can never reach club B); one key per person/device;
  a lost phone = revoke its key. Inside the tunnel the app's own protection stays (club access code,
  user login and role permissions).
- Admin panel later: "Add staff device" (QR / config file), "Remove device" (ties into licences).
- Limits: the club's main PC must be on and online; about 150 ms per request through the VPS; the app
  finds the main PC by LAN broadcast, which does not work over a VPN → add a "connect to this address"
  setting for remote staff; the club's Windows firewall must allow the VPN network (one-time setup).
- **First a short experiment:** a test network on the VPS + two computers → does the app work over a
  VPN, how does it feel with the delay.

## VPS as a stand-in main PC (failover)

**Added:** 2026-12-02 · **Status:** idea (needs the encrypted-backup item) · **Size:** large

If a club's main PC dies, start that club's latest copy on the VPS and let the club's computers connect
to it (HTTPS) until a new main PC is set up. Needs: a headless club server reusing `service.js` +
`network.js`, an HDM/printing path from a front-desk PC, a safe way to move back (no lost or double
payments, receipt numbering), and the key/licence design from the backup item.
