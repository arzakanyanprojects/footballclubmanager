// Reads the parents' bot messages on the main PC (long polling) and sends the answers.
// Host only. Talks to the Bot API through fetchImpl so tests never touch the network.
const { BUTTONS, clip } = require('./parentBotText');

const POLL_SECONDS = 25;
const POLL_ABORT_MS = 35000; // a bit over Telegram's own long-poll wait
const SEND_ABORT_MS = 15000;
const RETRY_MS = 30000;
const CONFLICT_RETRY_MS = 5 * 60000; // another reader may be a short-lived copy of the app: look again later
const POISON_LIMIT = 3;

// Bot API call with an abort timer; resolves to { status, data } (data may be null) and throws on network errors.
async function callApi(fetchImpl, token, method, body, abortMs, signal) {
  const ctl = new AbortController();
  const onStop = () => ctl.abort();
  signal?.addEventListener('abort', onStop);
  const timer = setTimeout(() => ctl.abort(), abortMs);
  try {
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onStop);
  }
}

// 409 (another reader) and 401 (bad token) arrive as HTTP status or as error_code in the JSON.
const codeOf = (r) => (r.status !== 200 ? r.status : r.data?.error_code) || 200;

function keyboardFor(kb, lang) {
  if (!kb) return undefined;
  const b = BUTTONS[lang] || BUTTONS.hy;
  let rows;
  if (kb === 'link' || kb === 'contact') rows = [[{ text: b.share, request_contact: true }]];
  else if (kb === 'confirm') rows = [[{ text: b.yes }, { text: b.no }]];
  else if (kb === 'main') rows = [[{ text: b.debts }, { text: b.last }], [{ text: b.howToPay }, { text: b.contact }], [{ text: b.lang }]];
  else if (kb.pick) rows = [...kb.pick.map((label) => [{ text: label }]), [{ text: b.none }]];
  else return undefined;
  return { keyboard: rows, resize_keyboard: true };
}

function startParentBot({ getConfig, getService, fetchImpl = fetch, logger, onHandled, retryMs = RETRY_MS, conflictRetryMs = CONFLICT_RETRY_MS }) {
  const ctl = new AbortController();
  let stopped = false;
  let state = 'off';
  let username;
  let error;
  let retryTimer = null;
  let wake = null;

  const sleep = (ms) =>
    new Promise((resolve) => {
      wake = resolve;
      retryTimer = setTimeout(resolve, ms);
    });

  const cfg = () => getConfig()?.parentBot || {};

  async function send(token, reply, lang) {
    const reply_markup = keyboardFor(reply.keyboard, lang);
    try {
      const r = await callApi(
        fetchImpl, token, 'sendMessage',
        { chat_id: reply.chatId, text: clip(reply.text), disable_web_page_preview: true, ...(reply_markup ? { reply_markup } : {}) },
        SEND_ABORT_MS, ctl.signal
      );
      if (codeOf(r) !== 200) logger?.error?.('parentBot', 'sendMessage failed', codeOf(r));
    } catch (err) {
      if (!stopped) logger?.error?.('parentBot', 'sendMessage failed', err);
    }
  }

  // Tries the update up to POISON_LIMIT times in a row; a poisoned one is skipped so it cannot stall the bot.
  function handleOrSkip(pb, update) {
    for (let attempt = 1; attempt <= POISON_LIMIT; attempt++) {
      try {
        return pb.handle(update);
      } catch (err) {
        logger?.error?.('parentBot', `update ${update.update_id} failed (${attempt}/${POISON_LIMIT})`, err);
      }
    }
    logger?.error?.('parentBot', `update ${update.update_id} skipped after ${POISON_LIMIT} failures`);
    pb.skipUpdate(update.update_id);
    return null;
  }

  async function process(token, update) {
    const pb = getService().parentBot;
    const result = handleOrSkip(pb, update);
    if (!result) return;
    try { onHandled?.(); } catch (err) { logger?.error?.('parentBot', 'onHandled failed', err); }
    for (const reply of result.replies) {
      if (stopped) return;
      await send(token, reply, pb.langOf(reply.chatId)); // a failed send is logged, never re-handled
    }
  }

  async function loop() {
    while (!stopped) {
      const { enabled, token } = cfg();
      const service = getService();
      if (!enabled || !token || !service) { state = 'off'; return; }
      try {
        const r = await callApi(
          fetchImpl, token, 'getUpdates',
          { offset: service.parentBot.lastUpdateId() + 1, timeout: POLL_SECONDS, allowed_updates: ['message'] },
          POLL_ABORT_MS, ctl.signal
        );
        if (stopped) return;
        const code = codeOf(r);
        if (code === 409) {
          state = 'conflict';
          error = 'another program reads this bot';
          await sleep(conflictRetryMs); // stop() wakes this wait; badToken below still ends the loop
          continue;
        }
        if (code === 401 || code === 404) { state = 'badToken'; error = 'bad token'; return; }
        if (code !== 200 || !r.data?.ok) throw new Error(`getUpdates ${code}`);
        state = 'running';
        error = undefined;
        for (const update of r.data.result || []) {
          if (stopped) return;
          await process(token, update);
        }
      } catch (err) {
        if (stopped) return;
        // A 35 s abort of an idle poll is also "offline": the next round retries.
        state = 'offline';
        error = String(err.message || err);
        await sleep(retryMs);
      }
    }
  }

  state = 'running';
  loop().catch((err) => {
    state = 'offline';
    error = String(err.message || err);
    logger?.error?.('parentBot', 'poller crashed', err);
  });

  return {
    stop() {
      stopped = true;
      state = 'off';
      ctl.abort();
      clearTimeout(retryTimer);
      wake?.();
    },
    status: () => ({ state, ...(username ? { username } : {}), ...(error ? { error } : {}) }),
  };
}

// getMe for the "Check" button in settings.
async function checkParentBot(fetchImpl, token) {
  let r;
  try {
    r = await callApi(fetchImpl || fetch, token, 'getMe', {}, SEND_ABORT_MS);
  } catch (err) {
    return { ok: false, reason: 'offline', error: String(err.message || err) };
  }
  if (codeOf(r) === 401 || codeOf(r) === 404) return { ok: false, reason: 'badToken' };
  if (codeOf(r) !== 200 || !r.data?.ok) return { ok: false, reason: 'failed', error: `getMe ${codeOf(r)}` };
  return { ok: true, username: r.data.result?.username };
}

module.exports = { startParentBot, checkParentBot, keyboardFor };
