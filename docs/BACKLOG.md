# FC Manager — backlog

Ideas and planned work not started yet. Newest at the top. Move an item to a spec in
`docs/superpowers/specs/` when work on it begins.

Brand: **CortixSoft** is the company; **FC Manager** is one of its products. We say "clients",
not "clubs" (panel, alerts and these notes).

---

## By priority

Every item has a fixed ID (`BL-nn`): the next new item gets the next number; IDs are never reused or
renumbered. Priorities: **P1** = next, **P2** = after that, **P3** = later / when needed, **Done**.
Priorities set 2026-12-05 (proposed by Claude, owner may change them).

| ID | Priority | Item | Size |
|---|---|---|---|
| BL-17 | **P1 — deadline: released before 15 Dec 2026** | New monthly fee from January 2027 (30 000 → 25 000, non-competition groups) | small–medium |
| BL-01 | P1 | VPS: encrypted client backups, tied to licences | large |
| BL-11 | P1 | Report the database size without the WAL file | small |
| BL-12 | P1 | CortixSoft credit inside the app | small |
| BL-19 | P2 (with BL-18) | Telegram mark on the student + «Գրել ծնողին» via the parents' bot | small |
| BL-03 | P2 | Updates from our own server, then make the GitHub repo private | small–medium |
| BL-06 | P2 | Password recovery | small–medium |
| BL-07 | P2 | Admin platform on our server: see all clients at a glance | medium |
| BL-08 | P2 | Licence payments (clients paying us) | medium |
| BL-15 | P2 (part A) · P3 (part B) | Web version of FC Manager (browser, no install) | A medium · B large |
| BL-04 | P3 | A separate codebase per client (tenant) on our server | medium |
| BL-05 | P3 | Demo version (7 days) | small–medium |
| BL-09 | P3 | VPS as a stand-in main PC (failover) | large |
| BL-10 | P3 | Remote access for client staff (VPN) | medium |
| BL-13 | P3 | Put Cloudflare (free plan) in front of *.cortixsoft.com | small |
| BL-14 | P3 | Server control from the CortixSoft Telegram bot (maintenance buttons) | medium |
| BL-02 | Done | Background reporting of logs and app errors to our server | medium |
| BL-20 | P2 | Small fixes found in the 1.11.5 / 1.11.6 reviews | small |
| BL-21 | P2 | Student without a group missing from the Students list | small |
| BL-22 | P3 | More in the parents' bot: announcements, attendance, timetable, Telegram reminders for overdue | medium |
| BL-16 | Done (1.11.5 + 1.11.6) | Side menu in blocks: «Կառավարում» and «Կարգավորումներ» | small |
| BL-18 | Done (1.11.5 + 1.11.6) | Telegram bot for parents: see the child's debt (and more) | first version small–medium, full medium |

---

## BL-20 · Small fixes found in the 1.11.5 / 1.11.6 reviews

**Priority:** P2 · **Added:** 2026-12-05 · **Status:** idea · **Size:** small

Found by the Opus reviews and QA; none loses data or sends twice.
- **Wrong absence-period error text:** `error.PERIOD_REQUIRED` exists twice in `electron/locales.mjs` (en and hy); the
  later one wins, so the absence-period error says "Please choose a month". Give one of them its own key.
- **Parents' bot outbox:** a reminder that hits a "never reached Telegram" error stops the whole send round
  (`break` in `electron/notify.js`), so if only Telegram is unreachable (internet fine) receipt e-mails wait too.
  Skip only the remaining parents' bot rows instead.
- **Unlink during a failing send:** a reminder being sent while staff unlink that chat, if the send then fails
  with a connect/DNS error, is put back as pending and sent later to the unlinked chat. Seconds-wide window.
- **Typed-phone limit is a fixed window,** not sliding (a burst around the 10-minute mark can pass 5 tries).
- **Գնացուցակ prices** (Ուսումնամարզական / Առաջնություն) are stored as typed: add a digits-only check on the
  server before they are ever used for billing.
- `route.sales` stays in the route after the sales list is closed (cosmetic: the list can reopen on its own).

## BL-21 · Student without a group missing from the Students list

**Priority:** P2 · **Added:** 2026-12-05 · **Status:** to check · **Size:** small

QA (2026-12-05) on a copy of the real data: a student with `group_id` NULL does not show in Սաներ under
"All", and `students.list` returns it neither. Check whether that is intended (e.g. old data) or a filter bug.

## BL-22 · More in the parents' bot

**Priority:** P3 · **Added:** 2026-12-05 · **Status:** idea · **Size:** medium

Ideas left from BL-18: club announcements (closures, schedule changes) to all linked parents or one group;
the child's timetable and this month's attendance; overdue reminders by Telegram besides the 16th one.
(See also BL-19.)

---

## BL-19 · Telegram mark on the student + «Գրել ծնողին» via the parents' bot

**Priority:** P2 (BL-18 is done, so this can start) · **Added:** 2026-12-05 · **Status:** idea · **Size:** small (~2–3 days on top of BL-18)

### What the owner wants
1. When a student's parent is linked to the parents' Telegram bot (BL-18), the student page shows a
   **Telegram icon right after the discount icon** (`StudentProfile.jsx`, next to the «Կարգավիճակ»
   `DiscountBurst` mark; when there is no discount icon it takes its place).
   Hover: «Ծնողը միացված է Telegram բոտին · 05.12.2026» / "Parent linked to the Telegram bot".
2. **«Գրել ծնողին» uses Telegram automatically** for such a student, instead of WhatsApp / Viber.

### How «Գրել ծնողին» works today (checked 2026-12-05)
`src/components/Messenger.jsx`: opens WhatsApp Desktop (text typed in) or Viber Desktop (text copied, Ctrl+V)
on that computer, with the club's number; a person presses Send. Used on the student page, in the debtors
list («Հիշեցնել բոլորին») and after a payment («Ուղարկե՞լ վճարման հաստատումը»).

### With a linked parent
- Same window, same texts and templates (reminder, receipt, free text, termination); the channel shows
  **Telegram** and the button is «Ուղարկել Telegram-ով» — the **bot sends the message itself**, no
  WhatsApp/Viber window, no Ctrl+V. Result in the window: "Sent ✔" / "Will be sent when online".
- Sent through the outbox queue (power-cut / offline safe, never twice), like the bot's payment message.
- A small switch in the window to still use WhatsApp / Viber for this message (e.g. the parent asked).
- "Remind all": linked parents get Telegram automatically, the rest go the WhatsApp/Viber way as today.
- After a payment: the bot already sends the payment message (BL-18), so the «send the confirmation?»
  offer is not shown for linked parents (no double message).
- The message goes **only to the linked chat(s) of that student** (and never to another family); written in
  Մատյան (who sent what, when).
- Works from secondary PCs too: they ask the main PC to send it (the bot runs only on the main PC).

### Also (small, same work)
- Students list: optional column / filter "Telegram" (linked or not) to see who still needs to join.
- The same icon in the debtors list next to the name.
- New strings hy + en.

---

## BL-18 · Telegram bot for parents: see the child's debt (and more)

**Priority:** Done · **Added:** 2026-12-05 · **Status:** DONE (owner, 2026-12-05) — merged into main (PR #10, then typed-phone changes with full-name confirmation in PR #11); the notes below are the original plan, the code is the reference · **Size:** first version small–medium (~1 week), full medium (~2–3 weeks)

### What the owner wants
A parent opens the club's Telegram bot, enters the child's contract number and sees what is owed.

### What exists today (checked 2026-12-05)
- A Telegram bot for **staff** only (Settings → Notifications: token, chats; `electron/notify.js`), used by
  automations and summaries.
- Payment reminders to **parents go by email only** (`sendReminders`); many parents have no email or don't read it.
- Students have `parent_phone`, `parent_messenger`, `contract_no`.

### Important: the contract number alone is not safe
Contract numbers follow a pattern (`26-08-` + the next number), so anyone could try 1, 2, 3… and see other
children's debts and names. **Proposal: verify the parent by phone number.** Telegram's "Share my phone
number" button gives the bot the phone number of that Telegram account (Telegram confirms it; the parent cannot
type someone else's).
- **Decided (owner, 2026-12-05): contract number OR phone number** — either one is enough to link:
  - **Phone:** "Share my phone number" → linked to the child whose `parent_phone` matches (compared in one
    format: +374 / 0…, spaces ignored). Safe: Telegram confirms the number.
  - **Contract number:** typed by the parent → linked to the child with that `contract_no`.
- **Risk of the contract-number way (noted for the owner):** numbers are sequential, so a stranger could guess
  one and see a child's first name and debt. Guards that keep it small without changing the rule:
  - few tries per chat (e.g. 3 wrong numbers → locked for 1 h; 10 a day), same answer for "wrong" and "locked";
  - a contract number can link **one chat only**; a second chat trying the same number gets "Please contact
    the club" and the club is alerted (staff bot);
  - every new link is listed for staff («Ծնողները բոտում»: child, how linked, date) and staff can unlink it;
  - the bot shows only the first name, debts and payments — no surname, group, phone or other data.
- If nothing matches: "Please contact the club" (no hint whether the contract exists).
- Rate limit + lock after a few wrong tries; the parent can unlink ("Stop"); staff can unlink a chat.
- Show only what the parent needs: the child's first name, the months owed and the total; no other data.

### A linked chat sticks to its child (owner, 2026-12-05)
Once a Telegram chat is linked to a student, it is **locked to that student**:
- The chat shows only that student **and the student's «Փոխկապակցված անձ»** (related students, e.g.
  siblings — the existing links in the student's «Փոխկապակցված» tab, `student_links`; everyone connected
  through links counts, as `relatedOf` does today).
- Entering another contract number / phone in the same chat does **not** add or switch to another child; the
  bot answers "This chat is already linked. Contact the club to change it."
- Re-linking only by the club: staff unlink the chat in the app (or the parent presses "Stop" and links
  again — still only to a child whose data matches, and the new link replaces the old one, never adds).
- A new sibling appears in the chat automatically once staff link the two students in FC Manager; when a link is
  removed, that student disappears from the chat.
- Stored per chat: the Telegram chat id + the one student it was linked to (atomic save), never a list
  the parent can grow.

### Buttons (owner, 2026-12-05)
The parent talks to the bot with **buttons** (Telegram keyboard under the chat), not by typing commands.
Several children (related students) → the bot first asks which child, or shows each one.
- **«Պարտքեր» / "Debts":** total owed, by month (e.g. «Դեկտեմբեր — 30 000», «Հունվար — 12 500 (½ ամիս)»),
  due date, overdue mark. Nothing owed → "No debt ✔".
- **«Վերջին վճարում» / "Last payment":** **date** of payment, **amount**, **the month(s) it paid for**
  (e.g. «05.12.2026 — 30 000 ֏ — Դեկտեմբեր 2026»; one payment for several months → each month listed);
  ՀԴՄ receipt № when there is one.
- **«Ինչպես վճարել» / "How to pay":** the club's payment details / address / working hours (text from Settings).
- **«Կապ ակումբի հետ» / "Contact the club":** the club's phone.
- Languages: hy (default), en.

### Automatic message after a payment (owner, 2026-12-05) — in the first version
When a payment for a linked child is saved in FC Manager, the bot sends the parent the same text as
"Last payment" right away: «Վճարումը ստացված է՝ 05.12.2026, 30 000 ֏, Դեկտեմբեր 2026 (ՀԴՄ կտրոն № …)»,
plus what is still owed, if anything.
- Sent through the app's existing outbox queue (like emails today): saved together with the payment, so a
  power cut or no internet only delays it, never loses it and never sends it twice.
- No message when a payment is later edited or cancelled (owner, 2026-12-05).
- Only for payments saved after the parent linked the chat; a per-club switch to turn these messages off.

### Later
- **Reminders by Telegram** instead of (or with) email: the existing "Send payment reminders" automation
  gets a Telegram channel → much more read than email.
- **Club announcements:** closures (16 Dec – 15 Jan), schedule changes, to all linked parents or a group.
- **Timetable and attendance** of the child (this month: present / absent).
- Staff side: a "Parents in the bot" list (who is linked, unlink), and a count on the dashboard.
(Online payment in the bot: not planned — online card payments were dropped by the owner.)

### Where the bot runs — decided (owner, 2026-12-05): the client's own bot, not our server
- **Each client has its own bot** (made by the client in Telegram's @BotFather: the club's name and logo, the
  client's token, owned by the client). The token is entered in FC Manager → Settings; it is never sent to our server.
- The bot is run by **FC Manager on the client's main PC**: the app reads the bot's messages (polling — no
  server, no open port) and answers from the live database. Fits the architecture decision (main PC =
  source of truth); **nothing about parents or debts goes to our VPS.**
- Limit: the bot answers only while the main PC is on and online. During a power cut or outage the parents'
  messages wait at Telegram (kept up to 24 h) and are answered when the PC is back; the payment messages
  are queued and sent then.
- Separate from the staff bot (its own token), so parents never reach staff chats and staff alerts never
  reach parents.

### Other notes
- Parents' consent: a short privacy text the first time; the club's agreement with parents should mention it.
- Works on host only (secondary PCs never answer the bot, so no double replies).
- Power cuts: linking a chat is a small atomic save; replies are idempotent (Telegram `update_id` stored
  so nothing is answered twice after a restart).
- New strings hy + en; tests for phone matching (+374 / 0… formats), rate limits, unlinking.

### As built (released in 1.11.5, typed phone in 1.11.6, 2026-12-05)
Design: `docs/superpowers/specs/2026-12-05-bl18-parents-bot-design.md` (main). Owner decisions that changed the
plan above:
- **Linking by phone only.** Contract-number linking was removed after the review: numbers are sequential, so a
  stranger guessing a near number would link a real child.
- The parent **shares** the Telegram number **or types it**; both go through a confirmation showing the matched
  child's **first + last name + parent name** (✅ Այո / ❌ Ոչ). The owner accepted that someone who types a
  parent's number sees those names. Answers after linking show the first name only.
- One number on several families → pick list (with «❌ Ոչ մեկը»). At most 5 typed numbers per chat per 10
  minutes; a pending confirmation expires after 30 minutes.
- No "payment received" message; no Stop button for parents (staff unlink in the app).
- **Debt reminder on the 16th** at 12:00 = a tick in Ծանուցումներ (not an automation); at most once per
  chat/student/month; one send try (waits if the internet isn't back after a power cut); not resent after a restore.
- Club's own bot (@BotFather), token only on the main PC, the staff bot's token is refused. Card host-only.
- Inactive students can't be linked and get "contact the club".
- Follow-ups: BL-19, BL-20, BL-22.

### Open questions for the owner
- ~~Reminders by Telegram in the first version too, or later?~~ Decided: reminder on the 16th (tick), in the first version.

---

## BL-17 · New monthly fee from January 2027 (30 000 → 25 000, non-competition groups)

**Priority:** P1 (deadline) · **Added:** 2026-12-05 · **Status:** idea, plan proposed · **Size:** small–medium (~3–5 days incl. QA)

### What the client wants
From **January 2027** every student of a **non-competition** group pays **25 000** a month instead of
30 000; a student with a 50% discount pays **12 500** instead of 15 000. Months up to December 2026 stay
at the old price.

### How fees work today (checked in the code, 2026-12-05)
- Each group has a full monthly fee (`groups.monthly_fee`, 30 000 / 35 000) and a flag «Առաջնություն»
  (`groups.championship` = competition team). **Non-competition = championship off** («Ուսումնամարզական»).
- Each student has their **own** fee (`students.monthly_fee`), already discounted: 30 000, 15 000 for 50%,
  0 for free, or a special agreed amount. Their discount category is `students.category`.
- Changing a student's fee today re-prices that student's unpaid months **from the current month on**
  (`repriceMonthly`). The ՀԴՄ receipt prints the **group's** fee × the month's share, then the discount
  (student's fee vs the group's fee) → with group 25 000 and student 12 500 it prints
  «25000.00 × …» and «Զեղչ 50 %» by itself.
- So doing it by hand today means editing every group and every student, and on the right day: done in
  December it would also re-price December's unpaid month at 25 000 (wrong); done in January it is
  ~hundreds of edits with mistakes likely. → a small tool is needed.

### Plan (proposal): «Նոր գին ամսից» — a price change from a chosen month
In Settings → Club (or Groups), admin only (`payments.fee`):
1. **Choose:** from month (2027-01), old fee 30 000 → new fee 25 000, groups (pre-ticked: all
   non-competition groups with fee 30 000; the owner can untick/tick).
2. **Preview** (nothing saved yet), per student:
   - fee 30 000 → 25 000;
   - discounted fees scale by the same ratio (25/30): 15 000 → 12 500 (50%), 22 500 → 18 750 (25%) …;
   - fee 0 (free) stays 0;
   - a **special fee** that is not 30 000 × a discount → listed as "check by hand", not changed;
   - individual («Անհատական») students and competition groups are not touched.
   Excel export of the preview so the accountant can check it.
3. **Save as scheduled:** the change is stored and applied **on the first app start on/after
   1 Jan 2027** (the club is closed 16 Dec – 15 Jan, nobody has to be there): one database transaction
   (power-cut safe: all or nothing, applied once even after a restart), restore point taken just before.
   It sets the groups' fee, the students' fees, and re-prices **unpaid** monthly charges with period
   ≥ 2027-01 only (December and earlier never change).
4. Every change goes in Մատյան («Գնի փոփոխություն 2027-01») and in the student's history.
5. After it: new students in those groups get 25 000 by default; new contracts print 25 000.

### Things to check / edge cases
- **January 2027 is a part month** (closure until 15 Jan) → 25 000 × 0.5 = 12 500, with 50% → 6 250;
  receipt code 85.60 for the closure month stays as today.
- **January already paid ahead at 30 000** (or 15 000): never changed automatically; the preview lists
  them → the club decides (refund / leave as a credit / keep).
- Unpaid January charge created before the change (e.g. pre-billed): re-priced, as long as it was at
  the usual price.
- Automations that set fees (`setFee`) must not undo the new price.
- Secondary PCs: the change runs only on the main PC (source of truth); clients just see the new data.
- Contracts already signed keep their old amount in the document (the club's legal question, not ours).
- Tests: scaling + rounding, special fees left alone, December untouched, paid months untouched,
  power cut in the middle, applied once; QA host + client.

### Quick way if there is no time (fallback, no code)
On the first working day of January (after 1 Jan, before taking payments): change the groups' fee and
each student's fee by hand (Students → fee). The app then re-prices January and later unpaid months.
Slow and easy to get wrong; only if BL-17 is not released in time.

### Open questions for the client
- Exactly which groups: all non-competition («Ուսումնամարզական») groups? Any 35 000 groups affected?
- Students with special agreed fees (not 30 000 / 15 000 / 0): change them, and to what?
- January already paid at the old price: refund, credit, or keep?

---

## BL-16 · Side menu in blocks: «Կառավարում» and «Կարգավորումներ»

**Priority:** Done · **Added:** 2026-12-05 · **Status:** DONE (owner, 2026-12-05) — merged into main (PR #11, branch `bl-16-rest`) · **Size:** small (~1–2 days incl. QA)

### Why
Make the app **look richer / more expensive**: more visible menu items and a clear, grouped menu, so a
client sees at a glance how much the product does (owner, 2026-12-05). The features themselves do
not change.

### What we want
Split the left side menu into two titled blocks (owner's sketch, 2026-12-05):
- **Կառավարում / Management** (top): Սաներ, Հաշվետվություններ, Խմբեր, Հաճախումներ, Դասացուցակ,
  Պայմանագրեր, Անհատական — the same items as today.
- **Կարգավորումներ / Settings** (bottom, above the connection status and the user): menu items
  **Կարգավորումներ**, **Մատյան**, **Ակումբ**, **Ավտոմատացումներ**. Մատյան, Ակումբ and Ավտոմատացումներ are
  today tabs inside Settings (`src/pages/Settings.jsx`: `activity`, `club`, `automations`); they become
  their own menu items and leave the Settings tab bar. The other Settings tabs stay where they are.

### How (notes for the work)
- `src/App.jsx` side menu: `navItems` gets a block for each item; a small block title (muted, small
  caps) above each block. A block with no visible items (permissions) shows no title.
- The three new items use the same permissions as their tabs today (`settings.club`, `settings.log`,
  `settings.automations`) and the same icons (Building2, History, Workflow).
- Old links that open those tabs (`nav('settings', { tab: 'activity' | 'club' | 'automations' })`)
  must open the new pages; the active-item highlight must follow.
- Texts that say "Կարգավորումներ → Ավտոմատացումներ" (e.g. `notify.movedToAutomations`) → just
  "Ավտոմատացումներ".
- New strings (hy + en): block titles «Կառավարում» / "Management", «Կարգավորումներ» / "Settings".
- Check small screens (laptop 768 px high): the menu must scroll, not hide the bottom block.
- QA on the main PC and a secondary PC, with an admin and a limited user.

### Decided
- 2026-12-05 (owner): the first item of the bottom block keeps the name «Կարգավորումներ» (not renamed).

### As built (released 2026-12-05)
- **1.11.5:** the two menu blocks; Մատյան, Ակումբ, Ավտոմատացումներ as menu items; permissions editor groups
  (Settings None / View only / All also switch them); individual student's Տվյալներ tab shows only the
  individual form's fields (plus filled extras).
- **1.11.6** (4 later commits that missed 1.11.5): Settings → «Գնացուցակ» tab (individual lesson prices moved
  there from Ակումբ; «Ամսավճարներ» with Ուսումնամարզական / Առաջնություն as two information-only prices);
  a student opened from Reports goes back to Reports with today's sales reopened.

### Open questions for the owner
- Order of the bottom items: Կարգավորումներ, Մատյան, Ակումբ, Ավտոմատացումներ (as written) — OK? (shipped in this order)

---

## BL-15 · Web version of FC Manager (browser, no install)

**Priority:** P2 (part A) · P3 (part B) · **Added:** 2026-12-05 · **Status:** idea · **Size:** part A medium (~2–3 weeks), part B large (~2–3 months)

### What we want
Use FC Manager from a web browser, without installing the app, in two cases:
- **A. Secondary PCs on the client's network** (no HDM): open `http://<main PC>:<port>` in a browser and
  work exactly like a secondary FC Manager does today. The **main PC stays the source of truth**.
- **B. A client whose main PC has no HDM, with the database on our server**: the client has no main PC at
  all; staff log in to a web page and the client's database lives on the VPS.

### Why it is doable (what the code already has)
- Every screen talks to the data through one call, `window.fc.rpc(method, params)` (94 uses in `src/`),
  and the main PC already answers the same calls over HTTP (`POST /rpc` in `electron/network.js`).
- `electron/service.js` (~150 methods) and `db.js` do not use Electron → they can run in plain Node,
  on the main PC or on the server.
- Request ids (`rid`) already stop double saves when a network call is repeated.

### Part A — browser on the client's network (medium, ~2–3 weeks)
- The main PC also serves the built screens (the same React bundle) next to `/rpc`.
- A small browser version of `window.fc`: `rpc` → `fetch('/rpc')`; desktop-only things hidden in the
  browser (backups, Google Drive, firewall, setup, updates, HDM printing, choosing folders).
- **Login instead of the club access code**: the browser must never keep the client's access code. The
  user signs in with the normal user/password → a session cookie (HttpOnly, expires, logout); roles and
  permissions stay as they are.
- Files: Excel/Word exports and reports become browser downloads; normal (non-fiscal) printing through
  the browser's print dialog. **No ՀԴՄ fiscal receipts from the browser** — those stay on the main PC.
- Plain HTTP on the local network (as the app uses today); HTTPS only if it is opened from outside.
- Settings → a switch "Allow browser access" (off by default), the address to open, and the firewall check.
- Remote staff outside the club: through the VPN item, or later through our server (relay).
- Tests + QA in Chrome/Edge; hy/en for every new text.

### Part B — client database on our server, no main PC (large, ~2–3 months)
**Changes the architecture decision of 2026-12-02** (main PC = source of truth): needs the owner's
decision, only for clients **without HDM** who accept "no internet = no work".
- A headless FC Manager server on the VPS: one process (or one database file) per client, the same
  `service.js`, web screens from part A, HTTPS on `*.cortixsoft.com`.
- Internet-facing security: strong logins, rate limits, optional 2FA, lock-out, audit of logins; each
  client fully separated from the others.
- Our backups of each client's database (hourly + daily, off-site copy), monitoring and alerts; we carry
  the uptime and the children's personal data → privacy agreement with each client.
- Moving a client: desktop → server (upload their database) and back (download it) without losing or
  doubling payments.
- Ties into licences (who may use it, until when), the admin panel (create/stop a client) and the
  "separate codebase per client" and "VPS failover" items, which need the same headless server.
- Every action ~100–200 ms slower than on the local network; no work during internet/router outages.

### Suggested order
1. Part A first: useful at once for existing clients, keeps the current design, and builds the
   browser screens that part B needs.
2. Part B after licences and the encrypted-copies work, starting with one test client.

---

## BL-14 · Server control from the CortixSoft Telegram bot (maintenance buttons)

**Priority:** P3 · **Added:** 2026-12-04 · **Status:** idea · **Size:** medium

### What we want
Run the everyday server maintenance from the existing CortixSoft alert bot instead of opening
SSH: a menu with buttons that shows the state of the server and runs a few safe tools.

### Buttons (first version)
- **Status:** service up/down, version (git commit), uptime, schema version, CPU/RAM, free disk,
  size of the database, of the encrypted copies and of the backups.
- **Clients:** how many online / late / silent right now; open problems; late encrypted copies.
- **Logs:** the last 20 warning/error lines of the service (secrets masked).
- **Backup now:** make a server database backup and report its size.
- **Restart service** and **Deploy latest** (the existing `deploy.sh`: tests, panel build,
  pre-deploy backup, restart, health check) — both behind a confirm button.
- **Disk clean-up preview:** what the retention jobs would delete; run only after confirm.

### Safety rules (must have)
- Answers **only the owner's Telegram user id** (and only in the private chat), never a group or
  anyone who finds the bot. Every other sender gets no reply.
- Dangerous actions (restart, deploy, clean-up) need a **second step**: a confirm button that
  expires after 60 s, plus a fresh 6-digit code from the panel's 2FA app.
- **Fixed menu only**: buttons map to a short list of built-in actions; never a free-text shell
  command, never "run anything".
- No secrets in messages: no tokens, keys, client IPs, passwords; logs are masked.
- Every action is written to the server's audit log (who, what, when, result) and echoed to the chat.
- Rate limit (e.g. 10 actions / 10 min); the bot keeps working if the panel is down, and the
  panel keeps working if Telegram is down.
- Anyone who takes over the owner's Telegram account gets these buttons: turn on Telegram's
  two-step password; keep "deploy" and "restart" behind the 2FA code.

### Notes
- The bot token already lives on the VPS (`/etc/fcm-server/env`); today the bot only sends.
  This adds receiving (long polling, no open port needed) inside the fcm-server process, or a
  small separate service with fewer rights.
- Restart/deploy from inside the service needs a helper (a systemd unit or a sudo rule limited
  to exactly those scripts) so the bot never gets general root.

---

## BL-13 · Put Cloudflare (free plan) in front of *.cortixsoft.com

**Priority:** P3 · **Added:** 2026-12-04 · **Status:** idea, to evaluate · **Size:** small (DNS move + TLS settings)

### What we want
Move the DNS of `cortixsoft.com` to Cloudflare's free plan so the panel and the status-reporting
endpoint get free DDoS protection, free TLS, a hidden VPS IP and optional WAF rules.

### What the free plan gives (checked 2026-12-04, re-check before acting)
- Authoritative DNS, CDN with no bandwidth charge, always-on DDoS protection, Universal SSL.
- ~5 custom WAF rules, 1 rate-limit rule, basic bot protection. Email Routing (forwarding).
- Cloudflare Tunnel and Zero Trust (up to 50 users): could put the panel behind a login, or
  replace opening ports for SSH.
- No SLA, community support only.

### Limits that matter for us
- Universal SSL covers `cortixsoft.com` and `*.cortixsoft.com` one level only (no `a.b.cortixsoft.com`).
- Proxy (orange cloud) is HTTP/HTTPS on standard ports only. SSH and any raw TCP / custom port
  stay DNS-only (grey cloud) or go through a Tunnel. A grey-cloud record still shows the VPS IP.
- 100 MB max request body when proxied (relevant if clients ever upload backups over HTTPS:
  the VPS backup item must use chunks or a grey-cloud host).
- The whole zone must be hosted at Cloudflare (nameserver change); one subdomain alone cannot
  be delegated on the free plan.

### Plan
1. Check how the app reaches the VPS today (telemetry sender: scheme, port, host) and that it
   works through a proxy (HTTPS 443, no pinned certificate).
2. Copy every existing DNS record first (MX, SPF, DKIM, TXT, `panel`, status endpoint, SSH).
3. Switch nameservers at the registrar; set SSL mode **Full (strict)** with a Let's Encrypt or
   Cloudflare Origin certificate on the VPS. Keep SSH DNS-only.
4. Make the VPS firewall accept 80/443 only from Cloudflare IP ranges (origin can't be hit directly).
5. Make the server log the real client IP (`CF-Connecting-IP`) for the alerts / burst logic.
6. Test: panel login with 2FA, Telegram alerts, a client PC reporting through the proxy.
   Rollback = set records to grey cloud.

### Risks
- A Cloudflare outage makes the panel and reporting unreachable (the app keeps working offline, as now).
- Server-side rate limits keyed on IP would see Cloudflare's IPs: use the real-IP header.

---

## BL-12 · CortixSoft credit inside the app

**Priority:** P1 · **Added:** 2026-12-04 · **Status:** approved by the owner, not started · **Size:** small

### What we want
Show that FC Manager is made by CortixSoft (https://cortixsoft.com) in a few quiet places.

### Where (all approved)
1. **Sidebar footer**, always visible: "FC Manager 1.10.0 · by CortixSoft.com".
2. **Login / security-code screen** (`src/components/Auth.jsx`): small "Developed by CortixSoft.com"
   under the form.
3. **"About" card in Settings**, next to the Diagnostics card: **logo**, version, website link,
   support contact, licence / club-agreement note.
4. **Installer and window metadata** (`package.json`): `author` → CortixSoft, add `homepage`,
   add `copyright` in the electron-builder config. Shows in the installer and in Windows
   Properties → Details. **The installer should also show the CortixSoft logo** (NSIS header or
   sidebar image, or installer icon; needs the logo file in `build/`).
5. **Auto-update banner and "What's new" notes**: soft mention such as "Update from CortixSoft".

### Not wanted
- Nothing on printed or exported documents (contracts, reports, group exports): owner said no.

### Notes
- The website link opens in the user's default browser (`shell.openExternal`), not in the app window.
- New UI strings need hy and en in `electron/locales.mjs`; the brand name itself stays as is.
- **Received from the owner (2026-12-04), ready to start when he says so:**
  - Logo: `build/cortixsoft-logo.png` (on this branch), 1024×1024 PNG, transparent background,
    red circle with a white mark. Slightly soft edges (upscaled): fine for icons and the card;
    an SVG redraw would be sharper. Thin red lines vanish below ~32 px, so in small places show
    the "CortixSoft.com" text next to it. No wide (logo + name) variant: set the name as text.
  - Support contact for the About card: email **info@cortixsoft.com**, phone **+374 44 809888**.

---

## BL-11 · Report the database size without the WAL file

**Priority:** P1 · **Added:** 2026-12-04 · **Status:** idea · **Size:** small (bundle with the next app release)

`electron/telemetry/status.js` reports `dbSizeBytes` as the database file **plus** its `-wal`
file. After power cuts the WAL can stay large for hours and then vanish at the next clean start
(FC Pyunik, 2026-12-02 → 12-03: 12.5 MB → 7.8 MB with no data lost), which makes the panel chart
look like data was lost. Report the main file only (optionally the WAL size as a separate number)
so the "sudden drop is worth a call" hint in the panel stays meaningful.

---

## BL-08 · Licence payments (clients paying us)

**Priority:** P2 · **Added:** 2026-12-01 · **Status:** partly done — the panel records payments and packages by hand
(panel v2, 2026-12-04); invoices and licence renewal still to do · **Size:** small

### What we want
A way for clients to pay us for their licences, connected to licence management on the admin
platform, so a payment renews the licence.

### Plan
1. **Invoice + bank transfer (manual).** Clients are companies and usually pay by bank
   transfer against an invoice (they need a tax invoice for their accounting). On the admin
   platform: create the invoice → mark it "paid" when the money arrives → renew the licence in
   one click.
- Online card payments (bank / Idram / Telcell, saved cards) were dropped by the owner on
  2026-12-04: not planned.

### Pricing models to decide
- per client per month, or per year with a discount;
- by size: number of PCs or number of students;
- a client's own custom changes (its own code branch, see the per-client codebase item) charged
  separately — per change or a monthly support fee.

### Rules
- Reminders 14, 7 and 1 days before expiry, in the app and by email / Telegram (to the client, and
  to us on the admin platform).
- **Grace period after expiry** (e.g. 7 days — bank transfers in Armenia can take 1–2 days)
  before the app goes read-only.
- **Never delete data for not paying** — read-only only, unlocked as soon as the payment is in.
- Payment history per client on the admin platform (paid on, amount, invoice, method).
- A payment must never renew a licence twice (same payment ID processed once) — the same
  "no double saves" rule as in the app.

### Before building — ask the accountant
- To sell licences we need a company or a registered sole trader.
- Which tax invoices we must issue (e-invoicing).

---

## BL-07 · Admin platform on our server: see all clients at a glance

**Priority:** P2 · **Added:** 2026-12-01 · **Status:** first version live (2026-12-02, https://panel.cortixsoft.com: clients list, status, errors, Telegram alerts, working hours, login with 2FA); the rest below is still to do · **Size:** medium (grows with the other VPS items)

### What we want
A web page on our VPS (only for us, with login) showing what is happening at every client: their
main PC, connected secondary PCs, licences, database sizes, metrics and stats.

### What it shows
- **Clients list:** client name, licence type (demo / paid), **days until the licence expires**
  (demos and paid ones about to expire highlighted), client's code branch and version installed.
- **Main (host) PC per client:** online / last seen, app version, Windows version, uptime,
  power-cut restarts detected, free disk space, **database size** and its growth over time.
- **Secondary PCs:** how many are connected now / registered, their versions, last seen
  (shows clients stuck on an old version or that can't reach the host).
- **Backups:** last local backup, last VPS backup, size, failures.
- **Errors:** new errors per client (from the log-reporting item), most common errors across clients.
- **Usage stats (counts only):** number of students, groups, payments this month, receipts
  printed, active users — to see which clients really use the app (and demos that are not used).
- **Updates:** which clients have taken a release, which are behind.
- **Support:** remote-support sessions log (from the remote-support item).
- **Alerts to us (Telegram):** host offline for long, backups stopped, disk almost full,
  licence/demo expiring in N days, new error type.

### Design notes
- Data comes from a **heartbeat** the host PC sends every few minutes (same channel as the
  log-reporting item); the host reports its secondary PCs too. Works through power cuts: missed
  heartbeats just show "last seen", queued data is sent when back online.
- **Privacy:** counts and sizes only — no student/parent names, phones, amounts per person.
- **Security:** HTTPS, login with a strong password + 2FA for us, never public.
- Later: other actions from this page (start a support request, push a client's update) — each one
  logged.

### Licence management from the platform (owner asked, 2026-12-01)
- **Create:** new client → client ID, name, type (demo / paid), number of PCs, features, start and
  expiry date → the server signs the licence. The client's data key is created once here (see the
  licence item) and never changes.
- **Renew / extend:** new expiry date (e.g. +1 year); extend a demo by N days; upgrade (more PCs,
  more features). Same client, same data key, so all backups stay readable.
- **Move to a new PC:** when a client's PC dies (it happened to us in 2026-11), release the old PC
  and allow the new one, without a new licence.
- **Suspend / revoke:** e.g. not paid. The app goes read-only (same as an expired demo), data
  is never deleted.
- **History per client:** every licence issued, renewed, changed, who did it and when.
- **Optional later:** payment record per licence (paid on, amount, invoice), reminders to us
  before a licence expires so we contact the client in time.
- **How the new licence reaches the client:** automatically with the next heartbeat when the main
  PC is online; if the client has no internet, we give them a licence code/file to enter by hand.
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
  mean every client needs a new licence.

### More for the admin platform (owner chose these, 2026-12-01)
Not wanted: HDM health per client.

**Releases and code**
- **Release control:** upload a build, choose which clients get it; try on one client first, then the
  rest; roll a single client back to its previous version.
- **Per-client code overview:** each client's branch, how far behind core it is, which important core
  fixes it hasn't received yet.
- **Remote settings per client:** turn screens/features on or off, change texts, without a new
  build (cheaper than a code branch for small wishes). Signed by our server, applied by the app.

**Talking to clients**
- **Support requests from the app:** «Հաղորդել խնդրի մասին» / "Report a problem" attaches a
  screenshot and logs (no personal data); we track it (open / in progress / done) with history
  per client.
- **Messages shown in the app:** e.g. maintenance tonight, "what's new", to one client or all.
- **Feature requests per client:** what each client asked for and what we charged (ties to the
  per-client codebase and payments items).

**Our business**
- **Income and clients at a glance:** monthly income, clients per plan, licences expiring this month,
  unpaid invoices, demo → paid conversion.
- **Small client list (CRM):** owner and accountant contacts, phones, contract, notes, call
  history. The registered contacts are also used to verify identity (password recovery below).
- **Demo leads:** who installed a demo, how much they used it, when to call them.

**Safety and health**
- **Security events at clients:** many failed logins, access-code changes, unknown PCs trying to
  connect.
- **Health of the VPS itself:** disk, CPU, HTTPS certificate expiry, and **a backup of the VPS
  itself** to another place — it holds every client's backups, so it must not be a single point
  of failure.
- **Our team accounts with roles:** e.g. support can see clients but not issue licences; every
  action of ours logged.

**Remote actions (only after the client approves)**
- "Back up now", "collect diagnostics", "check the HDM connection" for one client.

---

## BL-06 · Password recovery

**Priority:** P2 · **Added:** 2026-12-01 · **Status:** idea · **Size:** small–medium

### Today
User passwords in the app are stored as scrypt hashes (`electron/auth.js`). An admin can set
another user's password, but if the **only admin** (or every admin) of a client forgets the password,
there is no way back in without editing the database by hand.

### 1. A client's admin lost their password → we help from the admin platform
- On the login screen: «Մոռացել եմ գաղտնաբառը» / "Forgot password" → the app shows a
  **request code** (client ID + this PC + a random one-time number).
- The client calls us / sends it. We **verify identity** using the contacts registered in the
  client list (call the owner on the registered phone) — never just because someone asked.
- The admin platform makes a **one-time reset code**, signed with our key, valid only for that
  client, that PC, that user and that request, for ~30 minutes. Works by phone too (no internet
  needed — power cuts).
- The client enters it and sets a **new password themselves** — we never see or know any password,
  and we cannot read their data with it.
- Logged on both sides (who, when, which user); all other sessions of that user are logged out.
- **Without us:** a printed recovery code shown once when the client is set up (kept by the owner)
  can also reset the admin password.

### 2. We lost the password to our own admin platform
- 2FA on every platform login; **printed recovery codes** made at setup, kept offline.
- At least **two platform admins** who can reset each other.
- Last resort: a command on the VPS over SSH (key only).
- **No password reset by email alone** — whoever gets into that email would control every
  client's licences.

---

## BL-05 · Demo version (7 days)

**Priority:** P3 · **Added:** 2026-12-01 · **Status:** idea · **Size:** small–medium (builds on the licence item)

### What we want
A demo version a new client can install and use for **7 days**, so they can try FC Manager before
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
  data would make a client angry and lose the sale.
- **Show the days left** in the app (e.g. top bar: «Փորձնական տարբերակ — մնաց 5 օր» / "Demo — 5
  days left"); all new strings in hy and en.
- **HDM fiscal receipts — decided (owner, 2026-12-01):** the demo never prints real fiscal
  receipts (they go to the tax system). HDM works in test mode only, or is blocked.
- **Other limits during the demo — to discuss later with the owner:** VPS backups,
  notifications, updates (allowed or not during the demo); max number of PCs / students.
- **Optional:** a "load sample data" button (made-up groups, students, payments) so the demo looks
  alive before the client enters its own data.
- **We see demos on the server:** who installed, when it expires, whether they used it (from the
  log/heartbeat item) — so we know whom to call before the 7 days end.

---

## BL-04 · A separate codebase per client (tenant) on our server

**Priority:** P3 · **Added:** 2026-12-01 · **Status:** idea · **Size:** medium to set up, ongoing cost per client

### What we want
Each client gets **its own version of the code**, not one shared code for everyone. Clients in Armenia
each want things their own way (screens, receipts, rules, reports), and the differences can be
big. Our server holds each client's code, builds its installer, and serves its updates.

### Design notes
- **Per client on the server:** its own code (repo or branch), its own builds, its own update channel
  (`https://updates.<domain>/<clientId>/` → `latest.yml` + exe + blockmap), its own licence, logs and
  backups. A client only ever receives its own builds.
- **How to keep the cost under control:** with N fully separate copies, every fix (e.g. the HDM
  receipt rule, power-cut safety, security fixes) has to be made N times, and clients drift apart
  until a fix no longer applies cleanly. Recommended shape, still "own code per client":
  - one **core** branch (`main`): database safety, backups, HDM/fiscal, network, updater,
    licence, logging — the parts that must be right for everyone;
  - one **branch per client** (`client/<clientId>`) made from core, where that client's changes live —
    any screen, rule or report can be changed there, as much as the client wants;
  - core fixes are merged into each client branch (tests run per client before its build is
    released); client changes never go back into core unless we choose to.
  - Lighter differences (texts, logo, prices, which screens are shown, receipt wording) can be
    settings instead of code, so not every wish needs its own branch.
- **Database:** each client branch may add its own tables/columns, but migrations must stay
  numbered without clashes (e.g. core uses v1–v999, client migrations use a separate range or
  their own migration table) so a core update never breaks a client's data.
- **Server pieces:** git hosting for the client repos/branches (private), a build step per client
  (Windows build machine or CI runner, since the installer is built for Windows), the per-client
  update folders, and a page listing each client: its branch, version installed, last backup,
  last errors (from the log-reporting item).
- **Example workflow — client 2 asks for a change:** we find it in `client/client2`, change it there,
  test, build client 2's installer, upload it to client 2's update folder → **only client 2's PCs
  update**; every other client stays on its own version and doesn't notice anything. Each client has
  its own version numbers (e.g. `1.9.0-client2.3`) so we always know what each client runs.
- **Release per client:** build → QA for that client → upload to that client's update folder. Asking
  the owner before releasing still applies per client.
- **Open questions:** how many clients before full copies become too costly to maintain; who pays
  for client-specific work; whether a client can later move back onto the plain core version.

---

## BL-03 · Updates from our own server, then make the GitHub repo private

**Priority:** P2 · **Added:** 2026-12-01 · **Status:** idea · **Size:** small–medium

### What we want
The app downloads updates from our VPS instead of GitHub Releases, so the GitHub repository can
be made private.

### Today
`electron/updater.js` uses electron-updater with `build.publish` = GitHub provider
(`arzakanyanprojects/footballclientmanager`), checks every 30 min, downloads in the background,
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
  have to reinstall by hand at the client). Plan:
  1. release a version that points at our server (and keep publishing it on GitHub too);
  2. wait until every client PC shows that version (the log/status reporting item below can confirm);
  3. only then make the repo private.
- Later, with licences: the update server can require a valid licence (per-client token in the
  request header) and offer different channels (stable / test) per client.
- Note: a private repo hides the source on GitHub, but the installed app's JS (in `app.asar`) is
  still readable by anyone with the installer — see the copy-protection caveat in the licence item.
- Power-cut safety: electron-updater already verifies the download hash (sha512 in `latest.yml`)
  before installing; keep it that way.

---

## BL-02 · Background reporting of logs and app errors to our server

**Priority:** Done · **Added:** 2026-12-01 · **Status:** DONE — released in FC Manager 1.10.0 (2026-12-02): queue, scrubber, sender, status every 5 min, Diagnostics card; shows in the panel and Telegram · **Size:** medium

### What we want
A background worker in the app that sends logs and app errors to our VPS, so we see problems at
the clients without someone calling us or sending screenshots.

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
  backup time, disk space) so we can see which clients are on old versions or stopped backing up.
- **Privacy:** no student/parent names, phones, amounts or receipt contents in logs — strip them or
  send only IDs. Client identity = licence/client ID once licences exist (anonymous install ID until
  then). Settings switch to see what is sent.
- **Server side:** an HTTPS endpoint that stores entries per client, simple page to browse them, and
  alerts (Telegram to us) for new error types or a client whose backups stopped.
- Power-cut safety: the log file is append-only and the queue lives in SQLite, so a cut can lose
  at most the last line, never corrupt the database.

---

## BL-01 · VPS: encrypted client backups, tied to licences

**Priority:** P1 · **Added:** 2026-12-01 · **Status:** IN PROGRESS — designed (server repo `docs/spec-copies.md`); server tasks C1–C5 done, C6–C9 and app K1–K4 to do; licences (the second half of this item) not started · **Size:** large (licence + crypto + server)

### What we want
1. Each client's app sends its database to our VPS (public IP), **encrypted on the client PC before
   it leaves**. The VPS stores only encrypted files and can never read client data.
2. Apps get **licences** (future). A licence must:
   - stop the app from being copied to another client / PC and used without one;
   - be the thing that **encrypts and decrypts that client's data**, so a backup made under client A's
     licence can only be opened with client A's licence ("matching" licence ↔ data).

### Design notes (to be settled in the spec)
- **Licence file** = client ID, client name, expiry, allowed features, max PCs, signed by our private
  key (e.g. Ed25519). The app checks the signature with a public key built into the app. Only we can
  issue licences.
- **Keys:** each client gets a random data key (AES-256-GCM) once. Backups are encrypted with that key.
  The data key is stored *wrapped* (encrypted) by a secret that comes with the client's licence, so:
  - the right licence → can unwrap the key → can restore; another client's licence → cannot;
  - renewing or upgrading a licence must **not** change the data key (old backups stay readable),
    so the wrapping secret is per client, not per licence file.
- **Losing the licence = losing the backups**, unless there is a recovery path. Decide: a printed
  recovery code kept by the owner, and/or an escrow copy held by us (then we *could* read data —
  privacy trade-off to decide with the owner).
- **Upload:** from a consistent snapshot (same as the restore points), written with
  `safeFile` semantics; the VPS keeps the previous copy until the new one is fully received and its
  checksum verified (power cut mid-upload must never leave the client with no good backup).
  Keep several restore points on the VPS (e.g. hourly × 30 days), not just the latest.
- **Restore:** new PC → install → enter licence → list the client's backups on the VPS → download →
  decrypt → normal restore flow.
- **VPS side:** HTTPS only (domain + Let's Encrypt), auth per client derived from the licence,
  per-client storage quota, SSH by key only, firewall open on 443 only.
- **Copy protection caveat:** the repo is public and Electron JS can be patched, so a licence
  check in the app alone is only a deterrent. Real protection = things that need *our* server
  (VPS backups, notifications, updates) only work with a valid, unrevoked licence.
- **Open questions:**
  - Bind licence to a machine (hardware ID) or only to a client + number of PCs? Hardware binding
    hurts when a PC dies (it happened in 2026-11).
  - Encrypt the live local `fcmanager.db` too? `node:sqlite` has no built-in encryption
    (SQLCipher would mean a different driver) — separate item if wanted.
  - Online licence check how often, and how long the app keeps working offline (power cuts often
    take the internet down too).
  - Where the existing Google Drive copy fits: keep it, or replace it with the VPS.

### Related later items (from the same discussion)
- Email / Telegram notifications and payment reminders run on the VPS so they keep working when
  the client PC is off.
- Read-only owner view (dashboard, debts, attendance) on the VPS.
- Multi-client: one database file per client (see discussion 2026-12-01), VPS keeps each client apart.

---

## Architecture decision (2026-12-02, decided): the client's main PC stays the source of truth

**Decided by the owner.** FC Manager keeps its logic: each client's database lives on that client's **main PC**
(works offline, drives the HDM fiscal printer, power-cut safe). Our VPS is **not** the client's live
database. The VPS is: (1) the admin panel + monitoring of all clients (status, errors, alerts),
(2) the **secondary, encrypted copy** of each client's database (see "VPS: encrypted client backups"),
(3) later licences, updates, support and payments.
Why not "no main PC, everything on the VPS": no internet = no work and no fiscal receipts at the client
(power cuts often take the router down), HDM printing is local to the client's network, every action
would add ~150 ms, all clients would stop together if the VPS fails and the owner would carry all
clients' children's data and uptime, and an "encrypted, we can't read it" backup design would no
longer hold. A full cloud-hosted tier could come much later (needs a safe offline/sync story).

## BL-10 · Remote access for client staff (VPN)

**Priority:** P3 · **Added:** 2026-12-02 · **Status:** idea, test first · **Size:** medium

Staff working remotely run the normal FC Manager app as a secondary computer connected to the
client's main PC through a private network (WireGuard hosted on our VPS).
- One separate WireGuard network per client (client A can never reach client B); one key per person/device;
  a lost phone = revoke its key. Inside the tunnel the app's own protection stays (client access code,
  user login and role permissions).
- Admin panel later: "Add staff device" (QR / config file), "Remove device" (ties into licences).
- Limits: the client's main PC must be on and online; about 150 ms per request through the VPS; the app
  finds the main PC by LAN broadcast, which does not work over a VPN → add a "connect to this address"
  setting for remote staff; the client's Windows firewall must allow the VPN network (one-time setup).
- **First a short experiment:** a test network on the VPS + two computers → does the app work over a
  VPN, how does it feel with the delay.

## BL-09 · VPS as a stand-in main PC (failover)

**Priority:** P3 · **Added:** 2026-12-02 · **Status:** idea (needs the encrypted-backup item) · **Size:** large

If a client's main PC dies, start that client's latest copy on the VPS and let the client's computers connect
to it (HTTPS) until a new main PC is set up. Needs: a headless client server reusing `service.js` +
`network.js`, an HDM/printing path from a front-desk PC, a safe way to move back (no lost or double
payments, receipt numbering), and the key/licence design from the backup item.
