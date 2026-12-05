// Parents' Telegram bot: linking a chat to a student. Pure logic over the service's database helpers;
// no network. handle() returns the replies, the caller sends them after the commit.
const { normalizePhone, money, monthName, partLabel, receiptNo, BUTTONS, T } = require('./parentBotText');

// Students a parent may be linked to (same filter as remindOverdue).
const ACTIVE = `status = 'active'`;
const TYPED_MAX = 5; // typed numbers per chat before the lock
const TYPED_LOCK_MS = 10 * 60000;
const TYPED_WINDOW_MS = 10 * 60000; // the tries are counted inside this window
const STEP_TTL_MS = 30 * 60000; // a pending confirm / pick expires

function createParentBot({ db, all, one, run, relatedOf, getNotify }) {
  const setting = (key) => one('SELECT value FROM settings WHERE key = :key', { key })?.value;
  const setSetting = (key, value) =>
    run('INSERT INTO settings (key, value) VALUES (:key, :value) ON CONFLICT(key) DO UPDATE SET value = excluded.value', { key, value: String(value) });

  const getState = (chatId) => {
    const s = one('SELECT * FROM parent_bot_state WHERE chat_id = :chatId', { chatId });
    return s ? { ...s, candidates: s.candidates ? JSON.parse(s.candidates) : null } : { chat_id: chatId, lang: 'hy', awaiting: null, candidates: null, wrong: 0, locked_until: null, tries_since: null };
  };
  const saveState = (s) =>
    run(
      `INSERT INTO parent_bot_state (chat_id, lang, awaiting, candidates, wrong, locked_until, tries_since)
       VALUES (:chat_id, :lang, :awaiting, :candidates, :wrong, :locked_until, :tries_since)
       ON CONFLICT(chat_id) DO UPDATE SET lang = excluded.lang, awaiting = excluded.awaiting, candidates = excluded.candidates,
         wrong = excluded.wrong, locked_until = excluded.locked_until, tries_since = excluded.tries_since`,
      { ...s, candidates: s.candidates ? JSON.stringify(s.candidates) : null }
    );

  const reply = (chatId, text, keyboard = null) => ({ chatId, text, keyboard });

  // The club's phone follows «contact the club»; the separator lives here so an empty phone leaves no stray colon.
  const clubPhone = (lang) => {
    const phone = String(setting('club_phone') || '').trim();
    return phone ? `${lang === 'en' ? ': ' : '՝ '}${phone}` : '';
  };
  const contactClub = (chatId, lang) => reply(chatId, T(lang, 'contactClub', { phone: clubPhone(lang) }), 'contact');

  const activeStudents = () => all(`SELECT id, first_name, last_name, birth_date, parent_phone, parent_name FROM students WHERE ${ACTIVE} ORDER BY id`);

  const linkedStudent = (chatId) => one('SELECT student_id FROM parent_chats WHERE chat_id = :chatId', { chatId })?.student_id ?? null;

  // First names of the linked student and everyone connected to them.
  function namesOf(studentId) {
    const own = one('SELECT first_name FROM students WHERE id = :id', { id: studentId })?.first_name;
    const related = relatedOf(studentId).filter((r) => r.status === 'active').map((r) => r.first_name);
    return [own, ...related].filter(Boolean).join(', ');
  }

  function link(state, studentId, by, phone) {
    run('INSERT INTO parent_chats (chat_id, student_id, linked_by, phone) VALUES (:chatId, :studentId, :by, :phone)', { chatId: state.chat_id, studentId, by, phone: phone || null });
    // A successful link ends the attempt counter too.
    saveState({ ...state, awaiting: null, candidates: null, wrong: 0, tries_since: null });
    return reply(state.chat_id, T(state.lang, 'linked', { names: namesOf(studentId) }), 'main');
  }

  const fullName = (s) => `${s.first_name} ${s.last_name || ''}`.trim();

  // Pick buttons: full name and parent; a clash gets the birth year, and a clash that is still left gets the id.
  function candidatesFor(students) {
    const count = (list, key) => list.reduce((m, x) => m.set(key(x), (m.get(key(x)) || 0) + 1), new Map());
    const parentOf = (s) => String(s.parent_name || '').trim();
    let labels = students.map((s) => ({ id: s.id, label: parentOf(s) ? `${fullName(s)} (${parentOf(s)})` : fullName(s), year: String(s.birth_date || '').slice(0, 4) }));
    const clash = count(labels, (x) => x.label);
    labels = labels.map((x) => (clash.get(x.label) > 1 && x.year ? { ...x, label: `${x.label} (${x.year})` } : x));
    const still = count(labels, (x) => x.label);
    return labels.map((x) => ({ id: x.id, label: still.get(x.label) > 1 ? `${x.label} #${x.id}` : x.label }));
  }

  // Only the students whose parent phone is the typed / shared number are shown (the lowest id first, who is linked):
  // the confirm step must not reveal more than the number itself proves.
  function askConfirm(state, phone, by, matches, now) {
    const list = matches.map((s) => {
      const parent = String(s.parent_name || '').trim();
      const label = parent ? T(state.lang, 'confirmLine', { name: fullName(s), parent }) : T(state.lang, 'confirmLineNoParent', { name: fullName(s) });
      return { id: s.id, label };
    });
    saveState({ ...state, awaiting: 'confirm', candidates: { phone, by, at: now.getTime(), list } });
    return confirmReply(state.chat_id, state.lang, list);
  }

  const confirmReply = (chatId, lang, list) => reply(chatId, T(lang, 'confirm', { lines: list.map((c) => c.label).join('\n') }), 'confirm');

  // Phone (shared or typed) -> the matching students; the parent confirms before anything is linked.
  function propose(state, phone, by, now) {
    const lang = state.lang;
    const matches = phone ? activeStudents().filter((s) => normalizePhone(s.parent_phone) === phone) : [];
    if (!matches.length) return contactClub(state.chat_id, lang);
    const first = matches[0];
    const family = new Set([first.id, ...relatedOf(first.id).map((r) => r.id)]);
    if (matches.every((s) => family.has(s.id))) return askConfirm(state, phone, by, matches, now);
    const candidates = candidatesFor(matches);
    // The phone is kept with the candidates: the pick step checks it still belongs to the chosen child.
    saveState({ ...state, awaiting: 'pick', candidates: { phone, by, at: now.getTime(), list: candidates } });
    return reply(state.chat_id, T(lang, 'pick'), { pick: candidates.map((c) => c.label) });
  }

  function byContact(state, contact, from, now) {
    // Telegram vouches for the number only when the contact is the sender's own card.
    if (!contact.user_id || String(contact.user_id) !== String(from)) return contactClub(state.chat_id, state.lang);
    return propose(state, normalizePhone(contact.phone_number), 'phone', now);
  }

  // A typed number is a guess anyone can make: at most TYPED_MAX tries inside one window, then the chat is locked.
  function byTyped(state, phone, now) {
    if (state.locked_until && new Date(state.locked_until) > now) return contactClub(state.chat_id, state.lang);
    const since = state.tries_since ? new Date(state.tries_since).getTime() : NaN;
    const open = Number.isFinite(since) && now.getTime() - since <= TYPED_WINDOW_MS;
    const wrong = (open ? state.wrong : 0) + 1;
    const counted =
      wrong >= TYPED_MAX
        ? { ...state, wrong: 0, tries_since: null, locked_until: new Date(now.getTime() + TYPED_LOCK_MS).toISOString() }
        : { ...state, wrong, tries_since: open ? state.tries_since : now.toISOString(), locked_until: null };
    saveState(counted);
    return propose(counted, phone, 'typed', now);
  }

  // The club may have changed the phone since the share; then this chat has no claim on the child any more.
  function claimOk(state, student, phone) {
    if (student && phone && normalizePhone(student.parent_phone) === phone) return true;
    saveState({ ...state, awaiting: null, candidates: null });
    return false;
  }

  const byOf = (c) => (c?.by === 'typed' ? 'typed' : 'phone');
  const isYes = (t) => t === BUTTONS.hy.yes || t === BUTTONS.en.yes;
  const isNo = (t) => t === BUTTONS.hy.no || t === BUTTONS.en.no || t === BUTTONS.hy.none || t === BUTTONS.en.none;

  // «No» / «None of these»: nothing is linked and the parent may try again.
  function declined(state) {
    saveState({ ...state, awaiting: null, candidates: null });
    return reply(state.chat_id, T(state.lang, 'notConfirmed', { phone: clubPhone(state.lang) }), 'link');
  }

  function byPick(state, text) {
    const { phone, list = [] } = state.candidates || {};
    if (isNo(text)) return declined(state);
    const hit = list.find((c) => c.label === text);
    const student = hit && one(`SELECT id, parent_phone FROM students WHERE id = :id AND ${ACTIVE}`, { id: hit.id });
    if (!student) return reply(state.chat_id, T(state.lang, 'pick'), { pick: list.map((c) => c.label) });
    if (!claimOk(state, student, phone)) return contactClub(state.chat_id, state.lang);
    return link(state, student.id, byOf(state.candidates), phone);
  }

  function byConfirm(state, text) {
    const { phone, list } = state.candidates;
    if (isYes(text)) {
      const student = one(`SELECT id, parent_phone FROM students WHERE id = :id AND ${ACTIVE}`, { id: list[0].id });
      if (!claimOk(state, student, phone)) return contactClub(state.chat_id, state.lang);
      return link(state, student.id, byOf(state.candidates), phone);
    }
    if (isNo(text)) return declined(state);
    return confirmReply(state.chat_id, state.lang, list);
  }

  // The linked student and everyone connected to them, active only. A deleted student leaves no row, so the chat is unlinked.
  function studentsOf(chatId) {
    const id = linkedStudent(String(chatId));
    const own = id != null ? one(`SELECT id, first_name FROM students WHERE id = :id AND ${ACTIVE}`, { id }) : null;
    const related = id != null ? relatedOf(id).filter((r) => r.status === 'active') : [];
    const seen = new Set();
    return [own, ...related]
      .filter((s) => s && !seen.has(s.id) && seen.add(s.id))
      .map((s) => ({ id: s.id, first_name: s.first_name }))
      .sort((a, b) => a.id - b.id);
  }

  const firstName = (studentId) => one('SELECT first_name FROM students WHERE id = :id', { id: studentId })?.first_name || '';

  function chargeLine(c, lang) {
    if (c.kind === 'monthly' && c.period) return `${monthName(c.period, lang)} — ${money(c.amount)} ${partLabel(c.month_part, lang)}`.trim();
    return `${c.description || ''} — ${money(c.amount)}`;
  }

  // Text for one student's unpaid charges; null when nothing is owed. `today` is passed in so tests don't use the clock.
  function debtText(studentId, lang, today) {
    const rows = all(
      `SELECT kind, period, description, amount, due_date, month_part FROM charges WHERE student_id = :studentId AND status = 'unpaid'
       ORDER BY COALESCE(period, substr(due_date, 1, 7), ''), due_date, id`,
      { studentId }
    );
    if (!rows.length) return null;
    const lines = rows.map((c) => `${chargeLine(c, lang)}${c.due_date && c.due_date < today ? ` ${T(lang, 'overdue')}` : ''}`);
    const sum = rows.reduce((t, c) => t + c.amount, 0);
    return [firstName(studentId), ...lines, T(lang, 'total', { sum: money(sum) })].join('\n');
  }

  // The newest payment; every charge paid at that same moment is listed (one line per month).
  function lastPaymentText(studentId, lang) {
    const last = one(`SELECT MAX(paid_at) AS at FROM charges WHERE student_id = :studentId AND status = 'paid' AND paid_at IS NOT NULL`, { studentId })?.at;
    if (!last) return T(lang, 'noPayments');
    const rows = all(
      `SELECT kind, period, description, amount, hdm_receipt FROM charges WHERE student_id = :studentId AND status = 'paid' AND paid_at = :last ORDER BY period, id`,
      { studentId, last }
    );
    const date = `${last.slice(8, 10)}.${last.slice(5, 7)}.${last.slice(0, 4)}`;
    const lines = rows.map((c) => `${date} — ${money(c.amount)} — ${c.kind === 'monthly' && c.period ? monthName(c.period, lang) : c.description || ''}`);
    const receipts = [...new Set(rows.map((c) => c.hdm_receipt).filter(Boolean))];
    const tail = receipts.map((r) => `${lang === 'en' ? 'Fiscal receipt №' : 'ՀԴՄ կտրոն №'} ${receiptNo(r)}`);
    return [firstName(studentId), ...lines, ...tail].join('\n');
  }

  const localToday = (now) => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

  function infoButton(state, text, now) {
    const { chat_id: chatId, lang } = state;
    const b = BUTTONS[lang];
    const students = studentsOf(chatId);
    // Linked but the child is no longer active: never «no debt» or silence.
    if (!students.length) return [{ ...contactClub(chatId, lang), keyboard: 'main' }];
    if (text === b.debts) {
      const texts = students.map((s) => debtText(s.id, lang, localToday(now))).filter(Boolean);
      return (texts.length ? texts : [T(lang, 'noDebt')]).map((t) => reply(chatId, t, 'main'));
    }
    if (text === b.last) return students.map((s) => reply(chatId, lastPaymentText(s.id, lang), 'main'));
    if (text === b.howToPay) return [reply(chatId, String((getNotify ? getNotify() : null)?.parentBot?.howToPay || '').trim() || T(lang, 'howToPayEmpty'), 'main')];
    return [{ ...contactClub(chatId, lang), keyboard: 'main' }];
  }

  function linkedChat(state, studentId, message, now) {
    const chatId = state.chat_id;
    const text = String(message.text || '').trim();
    const b = BUTTONS[state.lang];
    if (text === BUTTONS.hy.lang || text === BUTTONS.en.lang) {
      const lang = state.lang === 'hy' ? 'en' : 'hy';
      saveState({ ...state, lang });
      return [reply(chatId, T(lang, 'linked', { names: namesOf(studentId) }), 'main')];
    }
    if ([b.debts, b.last, b.howToPay, b.contact].includes(text)) return infoButton(state, text, now);
    // Contact, a number, /start: this chat keeps its child.
    return [reply(chatId, T(state.lang, 'alreadyLinked'), 'main')];
  }

  function unlinkedChat(state, message, now) {
    const chatId = state.chat_id;
    const text = String(message.text || '').trim();
    if (message.contact) return [byContact(state, message.contact, message.from?.id, now)];
    // Old rows (no phone / `by` / time) and steps older than STEP_TTL_MS are dropped: the message is read as a new one.
    const c = state.candidates;
    const fresh = typeof c?.at === 'number' && now.getTime() - c.at <= STEP_TTL_MS;
    const stepOk = fresh && Array.isArray(c.list) && c.list.length > 0 && c.phone && (c.by === 'phone' || c.by === 'typed');
    // A new number or /start inside a step restarts it, so the parent is never stuck on a wrong list.
    const restart = text === '/start' || normalizePhone(text);
    if (stepOk && state.awaiting === 'confirm' && (isYes(text) || isNo(text) || !restart)) return [byConfirm(state, text)];
    if (stepOk && state.awaiting === 'pick' && (isNo(text) || c.list.some((x) => x.label === text) || !restart)) return [byPick(state, text)];
    if (state.awaiting) saveState({ ...state, awaiting: null, candidates: null });
    const typed = normalizePhone(text);
    if (typed) return [byTyped({ ...state, awaiting: null, candidates: null }, typed, now)];
    return [reply(chatId, T(state.lang, 'welcome', { club: setting('club_name') || 'FC Manager' }), 'link')];
  }

  function handleMessage(message, now) {
    const chatId = String(message.chat.id);
    const state = getState(chatId);
    const studentId = linkedStudent(chatId);
    return studentId ? linkedChat(state, studentId, message, now) : unlinkedChat(state, message, now);
  }

  // One update = one transaction: the changes and the stored update_id commit together, or neither does.
  function handle(update, now = new Date()) {
    const last = Number(setting('parent_bot_update_id') || 0);
    if (!(update.update_id > last)) return { replies: [] };
    db.exec('BEGIN IMMEDIATE');
    try {
      const m = update.message;
      const replies = m && m.chat && m.chat.type === 'private' ? handleMessage(m, now) : [];
      setSetting('parent_bot_update_id', update.update_id);
      db.exec('COMMIT');
      return { replies };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // Day-16 reminders: from 12:00 on the 16th, catch-up later in the month; once per (chat, student, month).
  // A failed row still counts as sent, so a retry loop can never become a second message.
  function queueReminders(now, fromPeriod) {
    const today = localToday(now);
    const period = today.slice(0, 7);
    if (now.getDate() < 16 || (now.getDate() === 16 && now.getHours() < 12)) return 0;
    if (fromPeriod && period < fromPeriod) return 0;
    let queued = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const chat of all('SELECT DISTINCT chat_id FROM parent_chats ORDER BY chat_id')) {
        const lang = getState(chat.chat_id).lang;
        for (const s of studentsOf(chat.chat_id)) {
          const debt = debtText(s.id, lang, today);
          if (debt == null) continue;
          const sent = one(`SELECT 1 AS x FROM outbox WHERE recipient = :chat AND student_id = :id AND kind = 'reminder-tg' AND period = :period`, { chat: chat.chat_id, id: s.id, period });
          if (sent) continue;
          // debtText opens with the first name; the reminder opens with its own head instead.
          const body = [T(lang, 'reminderHead', { name: s.first_name }), ...debt.split('\n').slice(1)].join('\n');
          run(
            `INSERT INTO outbox (channel, recipient, body, kind, student_id, period, created_by) VALUES ('telegram-parent', :chat, :body, 'reminder-tg', :id, :period, 'FC Manager')`,
            { chat: chat.chat_id, body, id: s.id, period }
          );
          queued++;
        }
      }
      db.exec('COMMIT');
      return queued;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  const lastUpdateId = () => Number(setting('parent_bot_update_id') || 0);
  const langOf = (chatId) => getState(String(chatId)).lang;

  // Moves past an update that keeps failing, so one bad message cannot stall the bot. Never moves back.
  function skipUpdate(id) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (id > lastUpdateId()) setSetting('parent_bot_update_id', id);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // Linked chats for the settings screen (staff see the full name).
  const links = () =>
    all(
      `SELECT c.chat_id, c.student_id, s.first_name, s.last_name, c.linked_by, c.created_at
       FROM parent_chats c JOIN students s ON s.id = c.student_id ORDER BY c.created_at DESC, c.chat_id`
    );

  // Staff unlink: the chat is a stranger again and its dialogue state starts over. Returns the student, or null.
  function unlink(chatId) {
    const id = String(chatId);
    const row = one('SELECT c.student_id, s.first_name, s.last_name FROM parent_chats c JOIN students s ON s.id = c.student_id WHERE c.chat_id = :id', { id });
    run('DELETE FROM parent_chats WHERE chat_id = :id', { id });
    run('UPDATE parent_bot_state SET awaiting = NULL, candidates = NULL WHERE chat_id = :id', { id });
    // A reminder still waiting for this chat must not reach a parent who was just unlinked.
    run(`UPDATE outbox SET status = 'failed', error = 'unlinked' WHERE channel = 'telegram-parent' AND recipient = :id AND status = 'pending'`, { id });
    return row || null;
  }

  return { handle, links, unlink, studentsOf, debtText, lastPaymentText, queueReminders, lastUpdateId, langOf, skipUpdate };
}

module.exports = { createParentBot };
