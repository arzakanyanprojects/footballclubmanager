# BL-18 · Telegram bot for parents — design

Date: 2026-12-05 · Branch: `bl-18-parents-bot` (from `bl-16-menu-blocks`, which is not merged yet)

## Why
Payment reminders go to parents by email only, and many parents have no email or don't read it. The club
wants parents to see their child's debt themselves in Telegram, and get one reminder a month when a payment is missing.

## Goals (first version)
1. Each club runs **its own** parents' bot (made by the club in @BotFather, its own token, separate from the staff bot).
2. A parent links their chat by **sharing their phone number** (matched to `parent_phone`).
   > **Changed 2026-12-05 (owner, after review): phone only.** Contract numbers are sequential, so a stranger could
   > guess a neighbouring number and link a real child. Contract-number linking is removed.
3. A linked chat is **locked to that student** and shows that student plus every student connected to them in
   «Փոխկապակցված» (`student_links`, the same set `relatedOf` returns). It never switches or grows from the chat.
4. Buttons only (Telegram reply keyboard), hy by default, en on request.
5. **Day-16 debt reminder:** a tick in Settings → Ծանուցումներ. When on, every linked chat whose student(s)
   still owe gets one message per student per month.
6. Staff see who is linked and can unlink a chat.

## Non-goals
- No "payment received" message after a payment (owner removed it 2026-12-05).
- No "Stop"/unlink button for the parent (owner removed it 2026-12-05). Only staff unlink.
- No reminders through the Automations screen (owner: a tick in Ծանուցումներ instead).
- No announcements, timetable, attendance or online payment in the bot (later / not planned).
- Nothing about parents or debts goes to our VPS. The token never leaves the club's PC.

## Anti-goals (failure even if it "works")
- A stranger reading another child's data by guessing contract numbers.
- A message answered twice, or a reminder sent twice in one month, after a restart or power cut.
- A secondary PC also answering the bot (double replies, Telegram 409 conflicts).
- Armenian text corrupted, or a UI string without hy + en.

## Constraints
- Main PC = source of truth. The bot runs **only on the host**, inside the Electron main process, using long
  polling (`getUpdates`); no server and no open port.
- Power cuts: every write is atomic (DB transaction, or `safeFile` for files). The last handled Telegram
  `update_id` is stored in the DB **in the same transaction** as whatever that update changed, so after a restart
  nothing is answered twice and nothing is lost (Telegram keeps unread updates for 24 h).
- Replies are sent after the DB commit; if a reply is lost to a power cut in that gap, the parent simply presses the button again.
- Telegram allows one `getUpdates` reader per token. On 409 Conflict the bot stops polling and shows the error
  in its Settings card ("this token is used by another program").

## Approaches considered (day-16 reminder)
- **A. Telegram option on the existing reminders automation**: flexible day/time, reuses the scheduler. *Rejected by the owner.*
- **B. A tick in Ծանուցումներ, fixed day 16** — **chosen** by the owner. Simple for the club: one switch, next to the bot's token.

## Decided by the owner
- ~~Linking by phone **or** contract number.~~ **Changed 2026-12-05 (owner, after review): phone only.**
- Locked chat + related students, as above. Trying another number in a linked chat → "This chat is already linked. Contact the club to change it."
- The buttons and texts below.
- Reminder on the 16th, as a tick in Ծանուցումներ.

### Bot screens
Not linked: greeting + privacy line (saying to press the share button), then the keyboard with one button,
`📱 Կիսվել հեռախոսահամարով` (Telegram's request_contact). Any typed text shows the greeting again; a phone that is
not found answers «contact the club». ~~`📄 Մուտքագրել պայմանագրի №`~~ — removed 2026-12-05 (phone only).

Linked keyboard:
```
💳 Պարտքեր        | 🧾 Վերջին վճարում
ℹ️ Ինչպես վճարել  | 📞 Կապ ակումբի հետ
🌐 English
```
- **Պարտքեր:** per student (first name only): each unpaid month `Դեկտեմբեր 2026 — 15 000 ֏ (½ ամիս)`,
  `⚠ ժամկետանց` past the due date, other unpaid charges by description, and the total. Nothing owed → «Պարտք չկա ✔».
- **Վերջին վճարում:** per student: date, amount, the month(s) it paid for, ՀԴՄ receipt № (8 digits) if there is one.
- **Ինչպես վճարել:** a text typed in Settings (payment details, address, hours).
- **Կապ ակումբի հետ:** the club phone (`club_phone` setting).
- **🌐:** switches the chat's language hy ↔ en (stored per chat).

Day-16 reminder text: `Հիշեցում․ Արամի պարտքը՝` + the same month lines + total.

## Builder's calls (proposed, not yet confirmed by the owner)
- ~~**Security of contract-number linking:**~~ *struck 2026-12-05 (phone only; no contract linking, so no guards): 5 wrong numbers → chat locked 10 min (owner, 2026-12-05; no daily cap); the same
  "Please contact the club" answer for wrong / locked / already-linked-elsewhere. A student can be linked from
  **one chat by contract number**; a second chat trying it gets "contact the club" and the staff bot is alerted.
  Phone linking can link several chats (both parents) because Telegram confirms the number.*
- ~~**Global guard:** more than 30 wrong contract numbers in an hour across all chats → contract linking paused for
  1 h for everyone (phone linking still works) and the staff bot is alerted.~~ *(struck 2026-12-05)*
- ~~**One contract chat:** at most one chat linked **by contract number** per student at a time; staff unlinking it
  frees the number again. Phone-linked chats don't count towards it.~~ *(struck 2026-12-05)*
- ~~**Staff alerts** go to the existing staff bot chats (`notify.telegram.chats`) as a new message; if the staff bot is
  off, the alert is skipped and the link still shows in the in-app list.~~ *(struck 2026-12-05: the contract alerts are gone)*
- **Phone matching:** digits only; `0XXXXXXXX`, `374XXXXXXXX`, `+374 XX XXX XXX` all compare as the last 8 digits
  with the Armenian prefix. If one phone matches several students (owner, 2026-12-05): the bot shows their first names as
  buttons («Ընտրեք երեխային»), the parent picks one, and the chat is locked to that student (+ its related set),
  like any other link. The pick is only offered right after the shared phone; typed text is not accepted as a pick.
- **Data shown:** first name, debts, payments only. No surname, group, phone.
- **Reminder timing:** 12:00 on the 16th; if the host is off then, the first time it runs later **in the same
  month**. One per (chat, student, month), recorded in the outbox (`channel = 'telegram-parent'`, `kind = 'reminder'`,
  `period = YYYY-MM`) inserted in one transaction, so the outbox worker sends with retries and never twice. A
  student with no debt gets nothing. Archived students are skipped.
  The reminder text is built at insert time in the chat's language (hy/en). The outbox worker sends
  `telegram-parent` rows with the **parents'** token (not the staff token). Time is host-local; part-month debts
  (½ month) count like any other debt.
- **Debt data source:** `charges` (status `unpaid`, `period`, `month_part` for the ½ marker, `due_date` for overdue,
  `amount`); last payment = the newest `paid_at` among the student's charges, all charges paid with it, `hdm_receipt`.
- **update_id:** every handled update advances the stored id, including ones that change nothing (language switch, button presses).
- **Host / clients:** polling, the reminder and the outbox run only on the host. The card shows on clients too;
  its settings save through the same path as the rest of Ծանուցումներ, and the linked list / Unlink go through the
  host's service calls like other data.
- **Storage:** new table `parent_chats (chat_id PK, student_id, linked_by 'phone'|'contract', phone, lang,
  created_at)`, `parent_bot_tries (chat_id, day, wrong, locked_until)`, and the last `update_id` in `settings`.
  New DB migration. The token and the reminder tick are stored with the other notify settings (config, atomic save).
- **Staff side:** in the "Parents' bot" card of Ծանուցումներ: token field + "Check" button, status line,
  the "Ինչպես վճարել" text, the day-16 tick, and the list «Ծնողները բոտում» (child, linked by, date, Unlink).
  Same permission as the rest of Ծանուցումներ (`settings.notify`).
- **Unlinked or deleted student:** the chat falls back to "not linked".

## Left to the builder
Exact module split (e.g. `electron/parentBot.js` beside `notify.js`), message formatting helpers, test layout.
Tests: phone normalisation, locked chat refusing a second
child, related students appearing/disappearing, update_id idempotency, reminder once per month and catch-up within
the month only, host-only polling.
