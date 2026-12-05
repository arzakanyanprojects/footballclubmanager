// Sends queued email / Telegram messages and runs the scheduled ones (daily and monthly summaries,
// automatic payment reminders). Runs on the host PC only; settings are per host (config.notify).
const nodemailer = require('nodemailer');
const { clip } = require('./parentBotText');

const DEFAULTS = {
  email: { enabled: false, host: '', port: 465, secure: true, user: '', password: '', fromName: '' },
  telegram: { enabled: false, token: '', chats: [] }, // chats: [{ id, name, on }]
  receipts: false, // email the parent after each payment
  paymentAlerts: false, // Telegram message to the staff for each payment
  reminders: { auto: false, day: 20 }, // overdue reminders on this day of the month
  daily: { enabled: false, time: '20:00' },
  monthly: { enabled: false }, // on the 1st, for the previous month
  summaryEmails: '',
  parentBot: { enabled: false, token: '', howToPay: '', reminder16: false }, // the parents' Telegram bot
  templates: {},
  state: {}, // what the scheduler already did: { daily: '2026-11-15', monthly: '2026-10', reminders: '2026-11', parentReminderFrom: '2026-12', parentReminded: '2026-12' }
};

const MAX_ATTEMPTS = 5;

function merge(base, patch) {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' ? merge(base[k], v) : v;
  }
  return out;
}

let transport = null;
let transportKey = '';
function mailer(cfg) {
  const e = cfg.email;
  const key = JSON.stringify([e.host, e.port, e.secure, e.user, e.password]);
  if (!transport || key !== transportKey) {
    transport = nodemailer.createTransport({
      host: e.host,
      port: Number(e.port) || 465,
      secure: !!e.secure,
      auth: e.user ? { user: e.user, pass: e.password } : undefined,
      connectionTimeout: 15000,
      greetingTimeout: 15000,
    });
    transportKey = key;
  }
  return transport;
}

async function sendEmail(cfg, { to, subject, text, attachments }) {
  if (!cfg.email.enabled || !cfg.email.host) throw new Error('Email is not set up');
  const from = cfg.email.fromName ? `"${cfg.email.fromName.replace(/"/g, '')}" <${cfg.email.user}>` : cfg.email.user;
  await mailer(cfg).sendMail({ from, to, subject: subject || '', text, ...(attachments?.length ? { attachments } : {}) });
}

async function telegramCall(token, method, body) {
  if (!token) throw new Error('Telegram bot token is not set');
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(data.description || `Telegram error ${res.status}`);
  return data.result;
}

const telegram = (cfg, method, body) => telegramCall(cfg.telegram.token, method, body);

const sendTelegram = (cfg, { chatId, text }) => {
  if (!cfg.telegram.enabled) throw new Error('Telegram is not set up');
  return telegram(cfg, 'sendMessage', { chat_id: chatId, text, disable_web_page_preview: true });
};

// The parents' bot has its own token and switch, apart from the staff bot.
const sendParentTelegram = (cfg, { chatId, text, reply_markup }) => {
  const p = cfg.parentBot || {};
  if (!p.enabled || !p.token) throw new Error('Parents bot is not set up');
  return telegramCall(p.token, 'sendMessage', {
    chat_id: chatId,
    text: clip(text),
    disable_web_page_preview: true,
    ...(reply_markup ? { reply_markup } : {}),
  });
};

// Errors raised before any request left this PC (DNS / connect failures); a timeout or HTTP answer is not one.
const NEVER_SENT = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH/;
function neverSent(err) {
  return NEVER_SENT.test(`${err?.cause?.code || ''} ${err?.code || ''} ${err?.cause?.message || ''} ${err?.message || ''}`);
}

// First month the day-16 reminder may fire: this month if the 16th 12:00 is still ahead, else next.
function reminderFrom(now) {
  const late = now.getDate() > 16 || (now.getDate() === 16 && now.getHours() >= 12);
  const d = new Date(now.getFullYear(), now.getMonth() + (late ? 1 : 0), 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

// Chats that wrote to the bot recently (staff press "Start" in Telegram, then click "Find chats").
async function findChats(cfg) {
  const updates = await telegram(cfg, 'getUpdates', { limit: 100 });
  const chats = new Map();
  for (const u of updates) {
    const c = (u.message || u.my_chat_member || u.channel_post || {}).chat;
    if (c) chats.set(String(c.id), { id: String(c.id), name: c.title || [c.first_name, c.last_name].filter(Boolean).join(' ') || c.username || String(c.id) });
  }
  return [...chats.values()];
}

/**
 * getConfig(): the merged notify settings; saveState(patch): stores scheduler progress.
 * getService(): the host's service (null while it restarts).
 * getAttachment(message): the file an email carries (a report an automation sends) → { filename, content }.
 */
function startWorker({ getConfig, saveState, getService, getAttachment, onChanged }) {
  let busy = false;

  async function sendPending() {
    const service = getService();
    if (!service || busy) return;
    busy = true;
    try {
      const cfg = getConfig();
      for (const m of service.outbox.pending()) {
        try {
          // A parent's reminder gets exactly one try: it is marked failed BEFORE the send, so a power cut in
          // the middle can never turn into a second message. Staff can resend it with «retry».
          if (m.channel === 'telegram-parent') {
            if (!service.outbox.claim(m.id)) continue; // unlinked (or taken) meanwhile: never send it
            try {
              await sendParentTelegram(cfg, { chatId: m.recipient, text: m.body });
            } catch (err) {
              // No network after a power cut: nothing reached Telegram, so try again next round.
              if (neverSent(err)) { service.outbox.requeue(m.id); break; }
              service.outbox.failed(m.id, err.message, true);
              continue;
            }
            service.outbox.sent(m.id);
            continue;
          }
          if (m.channel === 'email') {
            // A report is made now, so it has the data as of sending.
            const attachments = m.attachment && getAttachment ? [await getAttachment(m)] : [];
            await sendEmail(cfg, { to: m.recipient, subject: m.subject, text: m.body, attachments });
          }
          else await sendTelegram(cfg, { chatId: m.recipient, text: m.body });
          service.outbox.sent(m.id);
        } catch (err) {
          service.outbox.failed(m.id, err.message, m.attempts + 1 >= MAX_ATTEMPTS);
        }
      }
    } catch (err) {
      console.error('[notify] send failed:', err.message);
    } finally {
      busy = false;
    }
  }

  function schedule() {
    const service = getService();
    if (!service) return;
    try {
      // The scheduled automations (summaries, reminders… are rules now — Settings → Ավտոմատացումներ).
      service.automations.tick(new Date());
    } catch (err) {
      console.error('[notify] schedule failed:', err.message);
    }
    try {
      // Own try/catch: a failing reminder must not stop the automations above or the sending below.
      const cfg = getConfig();
      const now = new Date();
      const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      // «Already reminded this month» lives in the config too: a restored older backup has no outbox rows
      // for it, and without this the parents would get the same reminder a second time.
      if (cfg.parentBot?.enabled && cfg.parentBot?.reminder16 && cfg.state?.parentReminded !== month) {
        const queued = service.parentBot.queueReminders(now, cfg.state?.parentReminderFrom);
        if (queued > 0) {
          saveState({ parentReminded: month });
          onChanged?.(); // new outbox rows: backups and copies must see them
        }
      }
    } catch (err) {
      console.error('[notify] parent reminders failed:', err.message);
    }
    sendPending();
  }

  const sendTimer = setInterval(sendPending, 20 * 1000);
  const scheduleTimer = setInterval(schedule, 60 * 1000);
  const firstTimer = setTimeout(schedule, 10 * 1000);
  return {
    sendNow: sendPending,
    stop: () => {
      clearInterval(sendTimer);
      clearInterval(scheduleTimer);
      clearTimeout(firstTimer); // else a stopped worker still fires once
    },
  };
}

module.exports = { DEFAULTS, merge, startWorker, sendEmail, sendTelegram, findChats, telegramCall, sendParentTelegram, reminderFrom };
