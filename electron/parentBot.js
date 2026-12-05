// Parents' Telegram bot: linking a chat to a student. Pure logic over the service's database helpers;
// no network. handle() returns the replies, the caller sends them after the commit.
const { normalizePhone, money, monthName, partLabel, receiptNo, BUTTONS, T } = require('./parentBotText');

const WRONG_LIMIT = 5;
const LOCK_MS = 10 * 60000;
const HOUR_MS = 60 * 60000;
const GLOBAL_LIMIT = 30;

// Students a parent may be linked to (same filter as remindOverdue).
const ACTIVE = `status = 'active'`;

function createParentBot({ db, all, one, run, relatedOf, getNotify }) {
  const setting = (key) => one('SELECT value FROM settings WHERE key = :key', { key })?.value;
  const setSetting = (key, value) =>
    run('INSERT INTO settings (key, value) VALUES (:key, :value) ON CONFLICT(key) DO UPDATE SET value = excluded.value', { key, value: String(value) });

  const getState = (chatId) => {
    const s = one('SELECT * FROM parent_bot_state WHERE chat_id = :chatId', { chatId });
    return s ? { ...s, candidates: s.candidates ? JSON.parse(s.candidates) : null } : { chat_id: chatId, lang: 'hy', awaiting: null, candidates: null, wrong: 0, locked_until: null };
  };
  const saveState = (s) =>
    run(
      `INSERT INTO parent_bot_state (chat_id, lang, awaiting, candidates, wrong, locked_until)
       VALUES (:chat_id, :lang, :awaiting, :candidates, :wrong, :locked_until)
       ON CONFLICT(chat_id) DO UPDATE SET lang = excluded.lang, awaiting = excluded.awaiting, candidates = excluded.candidates,
         wrong = excluded.wrong, locked_until = excluded.locked_until`,
      { ...s, candidates: s.candidates ? JSON.stringify(s.candidates) : null }
    );

  const reply = (chatId, text, keyboard = null) => ({ chatId, text, keyboard });

  // The club's phone follows «contact the club»; the separator lives here so an empty phone leaves no stray colon.
  const contactClub = (chatId, lang) => {
    const phone = String(setting('club_phone') || '').trim();
    return reply(chatId, T(lang, 'contactClub', { phone: phone ? `${lang === 'en' ? ': ' : '՝ '}${phone}` : '' }), 'contact');
  };

  // One alert per staff chat that is switched on; skipped when the staff bot is off.
  function alertStaff(text) {
    const tg = (getNotify ? getNotify() : null)?.telegram || {};
    if (!tg.enabled) return;
    for (const c of (tg.chats || []).filter((x) => x.on !== false)) {
      run(`INSERT INTO outbox (channel, recipient, body, kind, created_by) VALUES ('telegram', :recipient, :body, 'parent-bot', 'FC Manager')`, { recipient: String(c.id), body: text });
    }
  }

  const activeStudents = () => all(`SELECT id, first_name, last_name, birth_date, parent_phone, contract_no FROM students WHERE ${ACTIVE} ORDER BY id`);

  const linkedStudent = (chatId) => one('SELECT student_id FROM parent_chats WHERE chat_id = :chatId', { chatId })?.student_id ?? null;

  // First names of the linked student and everyone connected to them.
  function namesOf(studentId) {
    const own = one('SELECT first_name FROM students WHERE id = :id', { id: studentId })?.first_name;
    const related = relatedOf(studentId).filter((r) => r.status === 'active').map((r) => r.first_name);
    return [own, ...related].filter(Boolean).join(', ');
  }

  function link(state, studentId, by, phone) {
    run('INSERT INTO parent_chats (chat_id, student_id, linked_by, phone) VALUES (:chatId, :studentId, :by, :phone)', { chatId: state.chat_id, studentId, by, phone: phone || null });
    saveState({ ...state, awaiting: null, candidates: null, wrong: 0, locked_until: null });
    return reply(state.chat_id, T(state.lang, 'linked', { names: namesOf(studentId) }), 'main');
  }

  // Candidate buttons: first names; a clash gets the birth year, and a clash that is still left gets the id.
  function candidatesFor(students) {
    const count = (list, key) => list.reduce((m, x) => m.set(key(x), (m.get(key(x)) || 0) + 1), new Map());
    let labels = students.map((s) => ({ id: s.id, label: s.first_name, year: String(s.birth_date || '').slice(0, 4) }));
    const clash = count(labels, (x) => x.label);
    labels = labels.map((x) => (clash.get(x.label) > 1 && x.year ? { ...x, label: `${x.label} (${x.year})` } : x));
    const still = count(labels, (x) => x.label);
    return labels.map((x) => ({ id: x.id, label: still.get(x.label) > 1 ? `${x.label} #${x.id}` : x.label }));
  }

  function byPhone(state, contact, from) {
    const lang = state.lang;
    // Telegram vouches for the number only when the contact is the sender's own card.
    if (!contact.user_id || String(contact.user_id) !== String(from)) return contactClub(state.chat_id, lang);
    const phone = normalizePhone(contact.phone_number);
    const matches = phone ? activeStudents().filter((s) => normalizePhone(s.parent_phone) === phone) : [];
    if (!matches.length) return contactClub(state.chat_id, lang);
    const first = matches[0];
    const family = new Set([first.id, ...relatedOf(first.id).map((r) => r.id)]);
    if (matches.every((s) => family.has(s.id))) return link(state, first.id, 'phone', phone);
    const candidates = candidatesFor(matches);
    saveState({ ...state, awaiting: 'pick', candidates });
    return reply(state.chat_id, T(lang, 'pick'), { pick: candidates.map((c) => c.label) });
  }

  function byPick(state, text) {
    const hit = (state.candidates || []).find((c) => c.label === text);
    const student = hit && one(`SELECT id, parent_phone FROM students WHERE id = :id AND ${ACTIVE}`, { id: hit.id });
    if (!student) return reply(state.chat_id, T(state.lang, 'pick'), { pick: (state.candidates || []).map((c) => c.label) });
    return link(state, student.id, 'phone', normalizePhone(student.parent_phone));
  }

  function guard() {
    try { return JSON.parse(setting('parent_bot_guard')) || {}; } catch { return {}; }
  }

  // Counts a wrong number; true when this one tipped the whole club into a 1-hour pause.
  function recordMiss(now) {
    const g = guard();
    const misses = (g.misses || []).filter((t) => t > now.getTime() - HOUR_MS);
    misses.push(now.getTime());
    const pause = misses.length > GLOBAL_LIMIT;
    setSetting('parent_bot_guard', JSON.stringify({ misses, pausedUntil: pause ? now.getTime() + HOUR_MS : g.pausedUntil || null }));
    return pause;
  }

  function byContract(state, text, now) {
    const lang = state.lang;
    const club = () => contactClub(state.chat_id, lang);
    if ((state.locked_until && Date.parse(state.locked_until) > now.getTime()) || (guard().pausedUntil || 0) > now.getTime()) return club();
    const wanted = text.trim().toLowerCase();
    const hits = wanted ? activeStudents().filter((s) => String(s.contract_no || '').trim().toLowerCase() === wanted) : [];
    // Wrong, ambiguous (two students share the number) and «already linked elsewhere» all take this same path,
    // so the answer, the awaiting state and the lock timing never reveal which one it was.
    const taken = hits.length === 1 && one(`SELECT 1 AS x FROM parent_chats WHERE student_id = :id AND linked_by = 'contract'`, { id: hits[0].id });
    if (hits.length !== 1 || taken) {
      const wrong = state.wrong + 1;
      const lock = wrong >= WRONG_LIMIT;
      saveState({ ...state, wrong: lock ? 0 : wrong, locked_until: lock ? new Date(now.getTime() + LOCK_MS).toISOString() : state.locked_until });
      // Counting the try bounds these alerts to 5 per chat per lock period.
      if (taken) alertStaff(`⚠ Ծնողների բոտ․ ${hits[0].first_name} ${hits[0].last_name}-ի պայմանագրի համարով փորձ՝ արդեն կապված է մեկ այլ զրույց։`);
      if (recordMiss(now)) alertStaff('⚠ Ծնողների բոտ․ պայմանագրի համարների շատ սխալ փորձեր։ Պայմանագրով կապումը դադարեցված է 1 ժամով։');
      return club();
    }
    const s = hits[0];
    return link(state, s.id, 'contract', null);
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
    // Contact, the contract button, a number, /start: this chat keeps its child.
    return [reply(chatId, T(state.lang, 'alreadyLinked'), 'main')];
  }

  function unlinkedChat(state, message, now) {
    const chatId = state.chat_id;
    const text = String(message.text || '').trim();
    if (message.contact) return [byPhone(state, message.contact, message.from?.id)];
    if (text === BUTTONS.hy.contract || text === BUTTONS.en.contract) {
      saveState({ ...state, awaiting: 'contract', candidates: null });
      return [reply(chatId, T(state.lang, 'askContract'), 'contact')];
    }
    if (state.awaiting === 'pick') return [byPick(state, text)];
    if (state.awaiting === 'contract' && text && !text.startsWith('/')) return [byContract(state, text, now)];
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
      `SELECT c.chat_id, c.student_id, s.first_name, s.last_name, c.linked_by, c.phone, c.created_at
       FROM parent_chats c JOIN students s ON s.id = c.student_id ORDER BY c.created_at DESC, c.chat_id`
    );

  // Staff unlink: the chat is a stranger again and its dialogue state starts over. Returns the student, or null.
  function unlink(chatId) {
    const id = String(chatId);
    const row = one('SELECT c.student_id, s.first_name, s.last_name FROM parent_chats c JOIN students s ON s.id = c.student_id WHERE c.chat_id = :id', { id });
    run('DELETE FROM parent_chats WHERE chat_id = :id', { id });
    run('UPDATE parent_bot_state SET awaiting = NULL, candidates = NULL, wrong = 0 WHERE chat_id = :id', { id });
    return row || null;
  }

  return { handle, links, unlink, studentsOf, debtText, lastPaymentText, queueReminders, lastUpdateId, langOf, skipUpdate };
}

module.exports = { createParentBot };
