# BL-18 Parents' Telegram Bot Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each club runs its own Telegram bot where a linked parent sees the child's debts and last payment, plus an optional debt reminder on the 16th.

**Architecture:** All decisions and DB writes live in the service (`service.parentBot.*`, one transaction per Telegram update, the update_id saved in the same transaction). A thin poller (`electron/parentBot.js`) on the host reads `getUpdates`, hands each update to the service and sends the replies it returns. Reminders are outbox rows (`channel = 'telegram-parent'`) sent by the existing notify worker with the parents' token. Bot texts (hy/en) live in `electron/parentBotText.js`; app UI strings in `electron/locales.mjs`.

**Tech Stack:** Electron main process (CommonJS), node:sqlite, React (`src/components/Notify.jsx`), node:test.

**Spec:** `docs/superpowers/specs/2026-12-05-bl18-parents-bot-design.md`

## Global Constraints
- Host only: polling, reminders and outbox sending run only when `config.mode === 'host'`. Like the rest of Ծանուցումներ, the card shows on the host only (clients see the existing `notify.clientNote`). *(This replaces the spec line "the card shows on clients too": every notify setting is per host today.)*
- Every DB change for one update and the stored `parent_bot_update_id` commit in **one** transaction. Replies are sent after the commit.
- Config writes go through the existing `saveConfig()` (atomic). Never `Set-Content`/`Out-File` on source files.
- The parent sees only: the student's first name, debts, payments, ՀԴՄ receipt № (8 digits, zero-padded). No surname, group, phone.
- Contract guard: **5 wrong numbers → that chat locked 10 min, no daily cap**; global guard: **>30 wrong numbers in an hour across all chats → contract linking paused 1 h** + staff alert. Same answer «contact the club» for wrong / locked / paused / already linked elsewhere.
- One chat linked **by contract** per student at a time; phone-linked chats unlimited.
- Reminder: on the 16th from **12:00** host-local, catch-up later in the same month only, once per (chat, student, YYYY-MM). No message to a student with no debt; archived/terminated students skipped (same student filter as `remindOverdue`).
- No "payment received" message. No unlink button for parents.
- Every new UI string: hy + en in `electron/locales.mjs`. Bot texts: hy + en in `parentBotText.js`.
- Commit and push after every task.

## Review Focus
1. A chat already linked sends a phone or contract number → must answer "already linked", never relink or add (Task 3 test `linked chat refuses another child`).
2. One phone on two unrelated families → names offered as buttons; a typed name that isn't a button, or a pick after a restart with stale candidates, must not link (Task 3 test `pick only from offered candidates`).
3. Restart in the middle of a batch of updates → no update answered twice, none skipped (Task 3 test `update_id stored with the change`; Task 6 test `resumes from stored offset`).
4. Telegram returns 409 (same token in another program) or 401 (bad token) → polling stops, status shown, app keeps working (Task 6 tests).
5. A sibling link added or removed in «Փոխկապակցված» after linking → the chat shows the new set on the next press (Task 4 test `related set follows links`).

---

### Task 1: Schema, config defaults, pure helpers

**Files:**
- Modify: `electron/db.js` (append migration v45 after v44)
- Modify: `electron/notify.js` (DEFAULTS)
- Create: `electron/parentBotText.js`
- Test: `tests/parentBot.core.test.js`

**Interfaces:**
- Produces: tables
  - `parent_chats (chat_id TEXT PRIMARY KEY, student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE, linked_by TEXT NOT NULL CHECK (linked_by IN ('phone','contract')), phone TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')))` + index on `student_id`
  - `parent_bot_state (chat_id TEXT PRIMARY KEY, lang TEXT NOT NULL DEFAULT 'hy', awaiting TEXT, candidates TEXT, wrong INTEGER NOT NULL DEFAULT 0, locked_until TEXT)` — `awaiting` ∈ `NULL|'contract'|'pick'`, `candidates` JSON `[{id,label}]`
  - settings keys `parent_bot_update_id` (last handled id), `parent_bot_guard` (JSON `{hour:'YYYY-MM-DDTHH', wrong:n, pausedUntil:iso|null}`)
- Produces: `notify.DEFAULTS.parentBot = { enabled: false, token: '', howToPay: '', reminder16: false }`; `state.parentReminderFrom` ('YYYY-MM' or absent)
- Produces from `parentBotText.js`: `normalizePhone(s: string) -> string|null` (last 8 digits prefixed `374`, null if fewer than 8 digits), `money(n) -> '30 000 ֏'`, `monthName(period, lang) -> 'Դեկտեմբեր 2026' | 'December 2026'`, `partLabel(part, lang) -> '' | '(½ ամիս)' | '(ամսվա 20%)'` (en: `(½ month)`, `(20% of month)`), `BUTTONS[lang]` with keys `share, contract, debts, last, howToPay, contact, lang`, `T(lang, key, vars)` for all bot messages, `receiptNo(s) -> 8-digit zero-padded`.

- [ ] **Step 1: Write failing tests** in `tests/parentBot.core.test.js`:
  - `normalizePhone`: `'+374 91 23-45-67'`, `'091234567'`, `'37491234567'`, `'91 234567'` all → `'37491234567'`; `'123'` → `null`; `''` → `null`.
  - `money(30000) === '30 000 ֏'`, `money(1250) === '1 250 ֏'`.
  - `monthName('2026-12','hy') === 'Դեկտեմբեր 2026'`, `monthName('2027-01','en') === 'January 2027'`.
  - `partLabel(null,'hy') === ''`, `partLabel(1,'hy') === ''`, `partLabel(0.5,'hy') === '(½ ամիս)'`, `partLabel(0.2,'en') === '(20% of month)'`.
  - `receiptNo('123') === '00000123'`.
  - every key in `BUTTONS.hy` exists in `BUTTONS.en`, every `T` key exists in both languages.
  - migration: `makeService()` DB has tables `parent_chats`, `parent_bot_state` (`SELECT name FROM sqlite_master`).
- [ ] **Step 2:** `node --test tests/parentBot.core.test.js` → FAIL (module missing).
- [ ] **Step 3:** Implement. Reuse the month names already in `service.js:544` (`HY_MONTHS`) by copying the list into `parentBotText.js` and exporting it (no circular import). Button labels exactly: hy `📱 Կիսվել հեռախոսահամարով`, `📄 Մուտքագրել պայմանագրի №`, `💳 Պարտքեր`, `🧾 Վերջին վճարում`, `ℹ️ Ինչպես վճարել`, `📞 Կապ ակումբի հետ`, `🌐 English`; en `📱 Share my phone number`, `📄 Enter contract number`, `💳 Debts`, `🧾 Last payment`, `ℹ️ How to pay`, `📞 Contact the club`, `🌐 Հայերեն`. Messages (keys): `welcome` (greeting with `{club}` + one-line privacy note: the bot shows only the child's first name, debts and payments), `askContract`, `contactClub` («Խնդրում ենք կապվել ակումբի հետ{phone}»), `alreadyLinked`, `linked` («Կապված է՝ {names}»), `pick` («Ընտրեք երեխային»), `noDebt` («Պարտք չկա ✔»), `total`, `overdue` (`⚠ ժամկետանց`), `noPayments`, `reminderHead` («Հիշեցում․ {name}-ի պարտքը՝»), `howToPayEmpty`, `notLinked`.
- [ ] **Step 4:** test passes; `npm test` still all green.
- [ ] **Step 5:** Commit `BL-18: parents' bot schema, defaults and text helpers` + push.

### Task 2: Notify settings switch and outbox channel

**Files:**
- Modify: `electron/main.js` (`notify:set` handler, ~line 830)
- Modify: `electron/notify.js` (`telegram()` takes a token; `sendParentTelegram`; worker branch)
- Test: `tests/parentBot.outbox.test.js`

**Interfaces:**
- Produces: `notify.telegramCall(token: string, method: string, body: object) -> Promise<result>` (the old `telegram(cfg,…)` becomes a wrapper using `cfg.telegram.token`); `notify.sendParentTelegram(cfg, { chatId, text, reply_markup? })` — throws `'Parents bot is not set up'` unless `cfg.parentBot.enabled && cfg.parentBot.token`.
- Produces: worker sends rows with `m.channel === 'telegram-parent'` through `sendParentTelegram`.
- Produces: `reminderFrom(now: Date) -> 'YYYY-MM'` exported from `notify.js`: the current month if `now` is before the 16th 12:00, else next month. `notify:set` sets `next.state.parentReminderFrom = reminderFrom(new Date())` when `parentBot.reminder16` turns from false to true.

- [ ] **Step 1: Failing tests:** stub `global.fetch` to record calls; `startWorker` with a fake service whose `outbox.pending()` returns one `telegram-parent` row → fetch URL contains `/bot<PARENT_TOKEN>/sendMessage`, not the staff token, and `outbox.sent(id)` called. With `parentBot.enabled=false` → `outbox.failed` called. `reminderFrom(new Date(2026,11,16,11,59))==='2026-12'`, `reminderFrom(new Date(2026,11,16,12,0))==='2027-01'`, `reminderFrom(new Date(2026,11,3))==='2026-12'`. Call `worker.stop()` at the end.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** test + `npm test` pass.
- [ ] **Step 5:** Commit `BL-18: parents' outbox channel and day-16 switch state` + push.

### Task 3: Linking flow in the service

**Files:**
- Modify: `electron/service.js` (new `parentBot` object returned next to `outbox`, ~line 3392/3452)
- Test: `tests/parentBot.link.test.js`

**Interfaces:**
- Consumes: Task 1 tables and text helpers; `relatedOf(id)` (service.js:193); `getNotify()` for club phone via settings `club_phone`, `club_name`, and staff chats `notify.telegram.chats`.
- Produces: `service.parentBot.handle(update: TelegramUpdate, now = new Date()) -> { replies: Reply[] }` where `Reply = { chatId: string, text: string, keyboard: 'link'|'main'|'contact'|{ pick: string[] }|null }`. `'contact'` = a keyboard with only the share-phone button (request_contact) plus the contract button. Runs in one `BEGIN…COMMIT`; ignores (but still stores) `update_id <= stored`; stores `parent_bot_update_id = update.update_id` in the same transaction. Only `update.message` from private chats is handled; anything else → no replies.
- Produces: staff alerts as outbox rows `channel='telegram'`, `kind='parent-bot'`, one per staff chat with `on !== false`, only if `notify.telegram.enabled`.

Behaviour (not linked chat): `/start` or any unknown text → `welcome` + keyboard `'link'`. Contact message: only accepted if `message.contact.user_id === message.from.id` (own number), else `contactClub`. Matching students by `normalizePhone(parent_phone) === normalizePhone(contact.phone_number)` among non-archived students: 0 → `contactClub`; 1, or all in one `relatedOf` set → link to the lowest id; several sets → state `awaiting='pick'`, candidates = one per student `{id, label: first_name}` (append ` (YYYY)` birth year when two labels clash), reply `pick` with `{pick: labels}`. Pick text equal to a candidate label while `awaiting='pick'` → link that id (linked_by 'phone', phone stored), clear state; any other text while picking → re-show the pick. Contract button → `awaiting='contract'` + `askContract`. Text while `awaiting='contract'`: trimmed, case-insensitive match on `contract_no` among non-archived students; locked (`locked_until > now`) or global paused → `contactClub` without counting; miss → `wrong+1` (5th → `locked_until = now+10 min`, wrong reset to 0), global counter for the current hour +1 (>30 → `pausedUntil = now+1h`, staff alert); match but the student already has a contract-linked chat → `contactClub` + staff alert; match → link (linked_by 'contract'), reset wrong. After linking → `linked` with the first names of the related set + keyboard `'main'`.

Behaviour (linked chat): contact or contract input → `alreadyLinked`, nothing changes. Language button toggles `parent_bot_state.lang` and re-sends the keyboard in the new language. Other buttons → Task 4.

- [ ] **Step 1: Failing tests** (use `makeService`, `seed`; build updates with a helper `msg(chatId, {text?, contact?}, updateId)`):
  - `phone links the matching child` (parent_phone `'091 23 45 67'`, contact `'+37491234567'`, user_id = from.id) → row in `parent_chats` with linked_by 'phone'; reply keyboard `'main'`.
  - `someone else's contact is refused` (contact.user_id ≠ from.id) → no row, text = `T('hy','contactClub',…)`.
  - `pick only from offered candidates`: two unrelated students share a phone → `{pick:['Արամ','Աննա']}`; text `'Գոռ'` → still no link; text `'Աննա'` → linked to Աննա.
  - `contract links once`: contract `'26-08-15'` typed as `' 26-08-15 '` → linked; a second chat with the same number → `contactClub`, one staff outbox row (`kind='parent-bot'`) when staff Telegram is enabled with one chat.
  - `5 wrong numbers lock for 10 minutes`: 5 misses → 6th try with the right number at now+5 min → `contactClub`, no link; at now+11 min → linked.
  - `global pause after 30 wrong in an hour`: 31 misses from 31 chats → a right number from a new chat → `contactClub`; one staff alert row.
  - `linked chat refuses another child`: a linked chat sends another student's contract / phone → `alreadyLinked`, still linked to the first.
  - `update_id stored with the change`: handle update 10 → setting = '10'; handle update 10 again → `replies` empty, no second row.
  - `language toggle`: press `🌐 English` → state lang 'en', reply keyboard in en.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3:** implement `service.parentBot.handle`.
- [ ] **Step 4:** tests + `npm test` pass.
- [ ] **Step 5:** Commit `BL-18: linking parents' chats (phone, contract, pick, guards)` + push.

### Task 4: Button answers (debts, last payment, how to pay, contact)

**Files:**
- Modify: `electron/service.js` (`parentBot`)
- Test: `tests/parentBot.answers.test.js`

**Interfaces:**
- Consumes: Task 3 `handle`.
- Produces: `service.parentBot.studentsOf(chatId) -> [{ id, first_name }]` (linked student + `relatedOf`, non-archived, ordered by id; empty if the linked student was deleted → chat treated as not linked); `service.parentBot.debtText(studentId, lang, today: 'YYYY-MM-DD') -> string|null` (null when nothing owed); `service.parentBot.lastPaymentText(studentId, lang) -> string`.

Debts = `charges` with `status='unpaid'` for the student: monthly lines `monthName(period) — money(amount) partLabel(month_part)`, others `description — money(amount)`, `overdue` mark when `due_date < today`, ordered by period/due_date, then `total`. Text per student starts with the first name; several students → one message each. Last payment = the newest `paid_at` among the student's `status='paid'` charges; list every charge paid with that same `paid_at`: `DD.MM.YYYY — money(sum) — monthName(...)` (one line per month when several), `ՀԴՄ կտրոն № receiptNo(hdm_receipt)` if any. How to pay → `notify.parentBot.howToPay` or `howToPayEmpty`. Contact → `club_phone` setting.

- [ ] **Step 1: Failing tests:** seed a student with Dec 2026 unpaid 15000 `month_part=0.5` due `2026-12-15` and Jan 2027 unpaid 30000 → with today `2026-12-20` text contains `Դեկտեմբեր 2026 — 15 000 ֏ (½ ամիս)`, `⚠ ժամկետանց` on Dec only, and `45 000 ֏`. No unpaid → button reply `Պարտք չկա ✔`. Pay Nov via the existing payment call with a receipt `123` → last payment contains `30 000 ֏`, `Նոյեմբեր 2026`, `00000123`. `related set follows links`: link a sibling via `students.link` → Debts reply has two messages; remove the link → one. Reply texts never contain the surname `Պետրոսյան`.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3:** implement (use the existing payment/link calls in tests, as other tests do; grep `tests/` for `payments.` usage).
- [ ] **Step 4:** tests + `npm test` pass.
- [ ] **Step 5:** Commit `BL-18: bot answers for debts, last payment, how to pay, contact` + push.

### Task 5: Day-16 reminders

**Files:**
- Modify: `electron/service.js` (`parentBot.queueReminders`)
- Modify: `electron/notify.js` (`schedule()` calls it)
- Test: `tests/parentBot.reminder.test.js`

**Interfaces:**
- Consumes: Task 4 `studentsOf`, `debtText`; Task 2 `state.parentReminderFrom`.
- Produces: `service.parentBot.queueReminders(now: Date, fromPeriod?: string) -> number` (rows queued). Due only when `now` ≥ the 16th 12:00 of its month and `period >= fromPeriod`. For each `parent_chats` row × each student of `studentsOf(chat)` with `debtText != null` and no outbox row for (`recipient=chat_id`, `student_id`, `kind='reminder-tg'`, `period`): insert `channel='telegram-parent'`, `kind='reminder-tg'`, `period`, body = `reminderHead` + debt lines in the chat's lang. All inserts in one transaction.
- `schedule()` in `notify.js`: if `cfg.parentBot.enabled && cfg.parentBot.reminder16` → `service.parentBot.queueReminders(now, cfg.state.parentReminderFrom)`.

- [ ] **Step 1: Failing tests:** on `2026-12-16 11:59` → 0; `12:00` → 1 row with body starting `Հիշեցում․ Արամ-ի պարտքը՝`; called again → 0; on `2026-12-28` → 0 (already sent); new month `2027-01-16 12:00` → 1; student with no debt → 0; `fromPeriod='2027-01'` on `2026-12-20` → 0; chat lang 'en' → English body; two linked chats (both parents) → 2 rows.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** tests + `npm test` pass.
- [ ] **Step 5:** Commit `BL-18: debt reminder to parents on the 16th` + push.

### Task 6: The poller and host wiring

**Files:**
- Create: `electron/parentBot.js`
- Modify: `electron/main.js` (start after `notify.startWorker` on the host; restart on `notify:set` when `parentBot.enabled`/`token` change; stop on shutdown/DB switch; IPC `notify:parentBotStatus`, `notify:parentBotCheck`)
- Modify: `electron/preload.js` (`notify.parentBotStatus()`, `notify.parentBotCheck()`)
- Test: `tests/parentBot.poller.test.js`

**Interfaces:**
- Consumes: Task 2 `telegramCall`; Task 3 `handle`; settings `parent_bot_update_id` via `service.parentBot.lastUpdateId() -> number`.
- Produces: `startParentBot({ getConfig, getService, fetchImpl = fetch, logger }) -> { stop(), status() }`; `status()` → `{ state: 'off'|'running'|'conflict'|'badToken'|'offline', username?, error? }`. Loop: `getUpdates { offset: lastUpdateId()+1, timeout: 25, allowed_updates: ['message'] }` (abort timeout 35 s) → for each update in order `handle()` then send each reply via `sendMessage` with `reply_markup` built from `keyboard` (`'link'`/`'contact'`: share button with `request_contact: true` + contract button; `'main'`: 2-2-1 layout of the lang's buttons; `{pick}`: one button per row; `resize_keyboard: true`). A failed send is logged and skipped (never re-handles). HTTP 409 → state `conflict`, loop stops; 401 → `badToken`, stops; network error → `offline`, retry after 30 s. `parentBotCheck` calls `getMe` and returns `{ ok, username }`.
- Main: started only when `config.mode === 'host'`, DB open and not damaged, `parentBot.enabled && token`.

- [ ] **Step 1: Failing tests** with a fake `fetchImpl`: `resumes from stored offset` (stored id 41 → first getUpdates body has `offset: 42`); two updates → `handle` called for both in order and `sendMessage` called with the reply's `chat_id`; `'main'` keyboard has 3 rows; 409 → `status().state === 'conflict'` and no further getUpdates; 401 → `badToken`; a sendMessage failure does not call `handle` again for that update. Always `stop()`.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3:** implement poller + wiring.
- [ ] **Step 4:** tests + `npm test` pass.
- [ ] **Step 5:** Commit `BL-18: parents' bot poller on the main PC` + push.

### Task 7: Settings card «Ծնողների բոտ» and linked list

**Files:**
- Modify: `electron/service.js` (RPC `parentBot.links`, `parentBot.unlink`)
- Modify: `electron/auth.js` (both → `'settings.notify'`)
- Modify: `src/components/Notify.jsx` (new `OptCard` in the «forParents» section)
- Modify: `electron/locales.mjs` (hy + en for every new key)
- Test: `tests/parentBot.staff.test.js`

**Interfaces:**
- Produces RPC: `parentBot.links() -> [{ chat_id, student_id, first_name, last_name, linked_by, created_at }]` (staff see full names); `parentBot.unlink({ chatId }) -> true` (deletes `parent_chats` row and resets `parent_bot_state` awaiting/wrong; activity-log line `parentBot.unlink` with the student's name).
- UI: OptCard (icon `Send` or `MessageCircle`), on/off = `parentBot.enabled`; inside: 3 BotFather steps, token field, "Check" button (`parentBotCheck` → toast with @username), status line from `parentBotStatus` (running / another program uses this token / wrong token / no internet), textarea «Ինչպես վճարել» (`howToPay`), tick «Ուղարկել պարտքի հիշեցում ծնողներին բոտով ամսի 16-ին» (`reminder16`), list «Ծնողները բոտում» (child full name, Phone/Contract, date, Unlink with confirm). Saving uses the existing `save()` flow of the card.
- Locale keys (prefix `notify.pb.`): `title, text, step1, step2, step3, token, check, checked, status.running, status.conflict, status.badToken, status.offline, status.off, howToPay, howToPayHint, reminder16, links, linkedBy.phone, linkedBy.contract, noLinks, unlink, unlinkConfirm, unlinked`.

- [ ] **Step 1: Failing tests:** link a chat (via `handle`) → `parentBot.links` returns it with `linked_by`; `parentBot.unlink` → gone and the chat's next button press gets `welcome`/`'link'`; a user without `settings.notify` gets a permission error on both (see how other tests check permissions); every `notify.pb.*` key exists in both locales.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3:** implement RPC, permissions, UI, locales.
- [ ] **Step 4:** `npm test` and `npx vite build` pass.
- [ ] **Step 5:** Commit `BL-18: parents' bot settings card and linked list` + push.

### Task 8: QA and review (per CLAUDE.md)

- [ ] qa-tester on host + client: card host-only, token check, status lines, linked list/unlink; bot flows exercised through `service.parentBot.handle` (no real Telegram token in QA).
- [ ] Opus review of `git diff main...HEAD` focused on data loss, power-cut safety, double sends.
- [ ] Fix findings, push, report to the owner. No merge, version bump or build without the owner's OK.
