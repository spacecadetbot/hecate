import { SEARCH_GUIDE } from './search.js';
import { IMAGE_GUIDE, IMAGE_FORCE, wantsImage, stripToolJunk } from './images.js';
import { err, newId, now, iso, parseJson, log, truncate, sleep } from './util.js';
import { streamChat, chatOnce, UpstreamError, CancelledError } from './llm.js';
import { writeImagePrompt, ensureStyle, DEFAULT_PROMPT_GUIDE } from './imageprompts.js';

export const EVENT_TYPES = [
  'run.started', 'model.selected', 'model.fallback', 'attachment.processing', 'thinking.delta', 'thinking.done',
  'tool.started', 'tool.progress', 'tool.completed', 'tool.failed', 'assistant.commentary', 'assistant.delta',
  'approval.request', 'approval.resolved', 'message.completed', 'run.completed', 'run.failed', 'run.cancelled',
];
const TERMINAL = new Set(['run.completed', 'run.failed', 'run.cancelled']);
export const isTerminal = (t) => TERMINAL.has(t);

class RunError extends Error { constructor(code, message) { super(message); this.code = code; } }

/** The system prompt of an assistant (a character): who it is, plus how to stay in character. */
function assistantPrompt(a) {
  let s = `You are ${a.name}.`;
  if (a.rules?.trim()) s += `\n\nYour rules. Follow these in every reply, always:\n${a.rules.trim()}`;
  if (a.persona.trim()) s += `\n\nYour personality, who you are and how you talk:\n${a.persona.trim()}`;
  if (a.appearance.trim()) s += `\n\nHow you look (use this when describing yourself):\n${a.appearance.trim()}`;
  s += `\n\nStay in character as ${a.name}. This conversation is private between you and the user.`;
  return s;
}
const DEFAULT_SYSTEM = "You are Hecate, a helpful, honest assistant that runs on the user's own hardware. Be clear and direct.";

export const DISCLAIMER = "Keep in mind, I'm a local assistant powered by AI and may make mistakes. Always verify important details.";

export class RunManager {
  constructor({ db, config, registry, media, memory, settings, hermes, search, images, native }) {
    Object.assign(this, { db, config, registry, media, memory, settings, hermes, search, images, native });
    this.memoryDue = new Set(); // chats whose memory writing was postponed because the person kept talking
    this.active = new Map();
    this.post = new Map(); // run id -> promise of background work (memory learning) that follows a finished run
  }

  // ---------- serialization ----------
  publicMessages(rows) {
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const atts = this.db.all(`SELECT * FROM attachments WHERE message_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at`, ...ids);
    const by = new Map();
    for (const a of atts) { if (!by.has(a.message_id)) by.set(a.message_id, []); by.get(a.message_id).push(this.media.publicAttachment(a)); }
    const wants = new Map();
    for (const m of rows) {
      if (m.role !== 'assistant' || m.status !== 'complete' || wants.has(m.chat_id)) continue;
      const u = this.db.get('SELECT u.show_disclaimer AS s FROM chats c JOIN users u ON u.id = c.user_id WHERE c.id = ?', m.chat_id);
      wants.set(m.chat_id, !!u && u.s !== 0);
    }
    return rows.map((m) => ({
      disclaimer: m.role === 'assistant' && m.status === 'complete' && wants.get(m.chat_id) ? DISCLAIMER : null,
      id: m.id, chat_id: m.chat_id, role: m.role, text: m.text, reasoning: m.reasoning, thinking_ms: m.thinking_ms,
      status: m.status, model: m.model, usage: parseJson(m.usage), error: parseJson(m.error), run_id: m.run_id,
      attachments: by.get(m.id) ?? [], created_at: iso(m.created_at),
    }));
  }
  publicMessage(id) { return this.publicMessages([this.db.get('SELECT * FROM messages WHERE id = ?', id)])[0]; }
  publicRun(r) {
    const last = this.db.get('SELECT MAX(seq) AS s FROM run_events WHERE run_id = ?', r.id)?.s ?? 0;
    return { id: r.id, chat_id: r.chat_id, message_id: r.message_id, user_message_id: r.user_message_id, status: r.status, model_id: r.model_id,
      error: parseJson(r.error), created_at: iso(r.created_at), finished_at: iso(r.finished_at), last_seq: last };
  }
  activeRunForChat(chatId) {
    for (const e of this.active.values()) if (e.run.chat_id === chatId) return e.run.id;
    return null;
  }

  // ---------- lifecycle at boot ----------
  recoverOrphans() {
    for (const r of this.db.all("SELECT * FROM runs WHERE status = 'running'")) {
      const seq = (this.db.get('SELECT MAX(seq) AS s FROM run_events WHERE run_id = ?', r.id)?.s ?? 0) + 1;
      const error = { code: 'gateway_restarted', message: 'The gateway restarted while this response was being generated.' };
      this.db.run('INSERT INTO run_events(run_id, seq, type, data, created_at) VALUES(?,?,?,?,?)', r.id, seq, 'run.failed', JSON.stringify({ run_id: r.id, error }), now());
      this.db.run("UPDATE runs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?", JSON.stringify(error), now(), r.id);
      this.db.run("UPDATE messages SET status = 'failed', error = ? WHERE id = ? AND status = 'streaming'", JSON.stringify(error), r.message_id);
      log.warn(`marked orphaned run ${r.id} as failed`);
    }
  }
  pruneEvents() {
    this.db.run('DELETE FROM run_events WHERE created_at < ?', now() - this.config.eventRetentionDays * 86400_000);
  }

  // ---------- starting runs ----------
  sendMessage({ user, chat, text, attachmentIds = [], clientId, params = {} }) {
    text = String(text ?? '').trim();
    if (!text && !attachmentIds.length) throw err(400, 'invalid_request', 'Send some text or at least one attachment');
    if (clientId) {
      const prev = this.db.get('SELECT * FROM messages WHERE chat_id = ? AND client_id = ?', chat.id, clientId);
      if (prev) {
        const run = this.db.get('SELECT * FROM runs WHERE user_message_id = ? ORDER BY created_at DESC', prev.id);
        return { user_message: this.publicMessage(prev.id), assistant_message: run ? this.publicMessage(run.message_id) : null, run: run ? this.publicRun(run) : null, deduplicated: true };
      }
    }
    if (this.activeRunForChat(chat.id)) throw err(409, 'run_in_progress', 'This chat is still generating a response. Cancel it or wait for it to finish.');
    this.#checkCapacity(user);
    const atts = attachmentIds.map((id) => {
      const a = this.db.get('SELECT * FROM attachments WHERE id = ?', id);
      if (!a || a.user_id !== user.id) throw err(404, 'not_found', `Attachment ${id} not found`);
      if (a.message_id) throw err(400, 'attachment_in_use', `Attachment ${id} is already used by another message`);
      return a;
    });
    const userMsgId = newId('msg');
    this.db.tx(() => {
      this.db.run('INSERT INTO messages(id, chat_id, user_id, role, text, status, client_id, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
        userMsgId, chat.id, user.id, 'user', text, 'complete', clientId ?? null, now(), now());
      for (const a of atts) this.db.run('UPDATE attachments SET message_id = ? WHERE id = ?', userMsgId, a.id);
      if (chat.title === 'New chat') {
        const t = truncate((text || atts[0]?.filename || 'New chat').replace(/\s+/g, ' ').trim(), 48);
        this.db.run('UPDATE chats SET title = ? WHERE id = ?', t, chat.id);
      }
    });
    return this.#start({ user, chat: this.db.get('SELECT * FROM chats WHERE id = ?', chat.id), userMessageId: userMsgId, params });
  }
  regenerate({ user, chat, params = {}, editText = null }) {
    if (this.activeRunForChat(chat.id)) throw err(409, 'run_in_progress', 'This chat is still generating a response.');
    this.#checkCapacity(user);
    const last = this.db.get('SELECT * FROM messages WHERE chat_id = ? ORDER BY seq DESC LIMIT 1', chat.id);
    if (!last) throw err(400, 'nothing_to_regenerate', 'This chat has no messages');
    if (last.role === 'assistant') {
      for (const a of this.db.all('SELECT * FROM attachments WHERE message_id = ?', last.id)) { this.media.removeFiles(a); this.db.run('DELETE FROM attachments WHERE id = ?', a.id); }
      this.db.run('DELETE FROM messages WHERE id = ?', last.id);
    }
    const userMsg = this.db.get("SELECT * FROM messages WHERE chat_id = ? AND role = 'user' ORDER BY seq DESC LIMIT 1", chat.id);
    if (!userMsg) throw err(400, 'nothing_to_regenerate', 'This chat has no user message');
    // Editing: the last user message is rewritten and the reply is generated again from it.
    if (typeof editText === 'string' && editText.trim()) this.db.run('UPDATE messages SET text = ?, updated_at = ? WHERE id = ?', editText, now(), userMsg.id);
    return this.#start({ user, chat, userMessageId: userMsg.id, params });
  }
  #checkCapacity(user) {
    const mine = [...this.active.values()].filter((e) => e.user.id === user.id).length;
    if (mine >= this.config.maxConcurrentRunsPerUser) throw err(429, 'too_many_runs', 'Too many responses are generating at once');
  }
  #start({ user, chat, userMessageId, params }) {
    const runId = newId('run'); const asstId = newId('msg');
    this.db.tx(() => {
      this.db.run('INSERT INTO messages(id, chat_id, user_id, role, text, status, run_id, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
        asstId, chat.id, user.id, 'assistant', '', 'streaming', runId, now(), now());
      this.db.run('INSERT INTO runs(id, user_id, chat_id, message_id, user_message_id, status, params, created_at) VALUES(?,?,?,?,?,?,?,?)',
        runId, user.id, chat.id, asstId, userMessageId, 'running', JSON.stringify({ ...params, local_notes: undefined }), now());
      this.db.run('UPDATE chats SET updated_at = ? WHERE id = ?', now(), chat.id);
    });
    const run = this.db.get('SELECT * FROM runs WHERE id = ?', runId);
    const entry = {
      run, user, chat, params, seq: 0, listeners: new Set(), abort: new AbortController(), cancelHooks: [],
      text: '', reasoning: '', usage: null, modelName: null, modelId: null, hermesRunId: null,
      pend: { thinking: '', assistant: '' }, flushTimer: null, thinkOpen: false, thinkStartedAt: 0, thinkMs: 0,
      persistTimer: null, done: false,
    };
    entry.persistTimer = setInterval(() => {
      this.db.run('UPDATE messages SET text = ?, reasoning = ?, updated_at = ? WHERE id = ?', entry.text, entry.reasoning || null, now(), run.message_id);
    }, 1000);
    entry.persistTimer.unref?.();
    this.active.set(runId, entry);
    this.#execute(entry).catch((e) => log.error('run executor crashed', e));
    return { user_message: this.publicMessage(userMessageId), assistant_message: this.publicMessage(asstId), run: this.publicRun(run) };
  }

  // ---------- events ----------
  #emit(entry, type, data = {}) {
    const seq = ++entry.seq;
    const full = { run_id: entry.run.id, seq, ...data };
    this.db.run('INSERT INTO run_events(run_id, seq, type, data, created_at) VALUES(?,?,?,?,?)', entry.run.id, seq, type, JSON.stringify(full), now());
    const ev = { seq, type, data: full };
    for (const l of entry.listeners) { try { l(ev); } catch { /* a dead client must not break the run */ } }
    return ev;
  }
  /** Replays stored events after `after`, then streams live ones. Returns {live, unsubscribe}. */
  subscribe(runId, userId, after, listener) {
    const run = this.db.get('SELECT * FROM runs WHERE id = ?', runId);
    if (!run || run.user_id !== userId) throw err(404, 'not_found', 'Run not found');
    for (const r of this.db.all('SELECT seq, type, data FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq', runId, after)) {
      listener({ seq: r.seq, type: r.type, data: { seq: r.seq, ...parseJson(r.data, {}) } });
    }
    const entry = this.active.get(runId);
    if (!entry) return { live: false, unsubscribe() {} };
    entry.listeners.add(listener);
    return { live: true, unsubscribe: () => entry.listeners.delete(listener) };
  }
  getRun(runId, userId) {
    const r = this.db.get('SELECT * FROM runs WHERE id = ?', runId);
    if (!r || r.user_id !== userId) throw err(404, 'not_found', 'Run not found');
    return r;
  }
  cancel(runId, userId) {
    const run = this.getRun(runId, userId);
    const entry = this.active.get(runId);
    if (entry) {
      entry.abort.abort();
      for (const h of entry.cancelHooks) Promise.resolve().then(h).catch(() => {});
    }
    return run;
  }
  cancelChat(chatId) { for (const e of this.active.values()) if (e.run.chat_id === chatId) e.abort.abort(); }
  cancelUser(userId) { for (const e of this.active.values()) if (e.user.id === userId) e.abort.abort(); }

  // ---------- delta plumbing ----------
  #queue(entry, kind, text) {
    if (!text) return;
    if (kind === 'thinking') {
      entry.reasoning += text;
      if (!entry.thinkOpen) { entry.thinkOpen = true; entry.thinkStartedAt = now(); }
    } else {
      if (entry.thinkOpen) { this.#flush(entry); this.#closeThinking(entry); }
      entry.text += text;
    }
    entry.pend[kind] += text;
    if (!entry.flushTimer) entry.flushTimer = setTimeout(() => { entry.flushTimer = null; this.#flush(entry); }, 40);
  }
  #flush(entry) {
    if (entry.flushTimer) { clearTimeout(entry.flushTimer); entry.flushTimer = null; }
    if (entry.pend.thinking) { this.#emit(entry, 'thinking.delta', { delta: entry.pend.thinking }); entry.pend.thinking = ''; }
    if (entry.pend.assistant) { this.#emit(entry, 'assistant.delta', { delta: entry.pend.assistant }); entry.pend.assistant = ''; }
  }
  #closeThinking(entry) {
    entry.thinkOpen = false;
    const ms = now() - entry.thinkStartedAt;
    entry.thinkMs += ms;
    this.#emit(entry, 'thinking.done', { duration_ms: ms });
  }
  #finalize(entry, status, error) {
    if (entry.done) return;
    entry.done = true;
    clearInterval(entry.persistTimer);
    this.#flush(entry);
    if (entry.thinkOpen) this.#closeThinking(entry);
    const { run } = entry;
    const msgStatus = { completed: 'complete', failed: 'failed', cancelled: 'cancelled' }[status];
    this.db.run('UPDATE messages SET text=?, reasoning=?, status=?, model=?, usage=?, error=?, thinking_ms=?, updated_at=? WHERE id=?',
      entry.text, entry.reasoning || null, msgStatus, entry.modelName,
      (entry.usage || entry.finish || entry.searches || entry.imagePrompts) ? JSON.stringify({ ...(entry.usage ?? {}), ...(entry.finish ? { finish_reason: entry.finish } : {}), ...(entry.imagePrompts ? { images: entry.imagePrompts } : {}), ...(entry.searches ? { searches: entry.searches, search_context: entry.searchContext ?? [] } : {}) }) : null,
      error ? JSON.stringify(error) : null, entry.thinkMs || null, now(), run.message_id);
    this.db.run('UPDATE runs SET status=?, model_id=?, error=?, finished_at=?, hermes_run_id=? WHERE id=?',
      status, entry.modelId, error ? JSON.stringify(error) : null, now(), entry.hermesRunId, run.id);
    this.db.run('UPDATE chats SET updated_at = ? WHERE id = ?', now(), run.chat_id);
    if (entry.finish && entry.finish !== 'stop') log.warn(`run ${run.id} ended with finish_reason=${entry.finish} after ${entry.text.length} chars (${entry.modelName ?? 'unknown model'})`);
    const message = this.publicMessage(run.message_id);
    if (status === 'completed') { this.#emit(entry, 'message.completed', { message }); this.#emit(entry, 'run.completed', { status, message_id: run.message_id }); }
    else if (status === 'failed') this.#emit(entry, 'run.failed', { error, message });
    else this.#emit(entry, 'run.cancelled', { message });
    this.active.delete(run.id);
    entry.listeners.clear();
    if (status === 'completed') {
      const p = new Promise((res) => setImmediate(res)).then(() => this.#postTurn(entry)).catch((e) => { log.debug('post-turn work failed:', e.message); return {}; });
      this.post.set(run.id, p);
      p.finally(() => setTimeout(() => this.post.delete(run.id), 120_000).unref());
    }
  }

  async #execute(entry) {
    const { run, chat } = entry;
    this.#emit(entry, 'run.started', { chat_id: chat.id, message_id: run.message_id, user_message_id: run.user_message_id });
    try {
      if (chat.agent_id) await this.#runAgent(entry); else if (chat.kind === 'imagegen') await this.#runImageGen(entry); else await this.#runChat(entry);
      this.#finalize(entry, 'completed');
    } catch (e) {
      if (e.cancelled || entry.abort.signal.aborted) return this.#finalize(entry, 'cancelled');
      let error;
      if (e instanceof UpstreamError) error = { code: e.network ? 'model_unreachable' : 'model_error', message: e.network ? `Could not reach the model server (${e.body})` : `The model server returned an error: ${truncate(e.body || e.message, 300)}` };
      else if (e.code && e.message) error = { code: e.code, message: e.message };
      else { log.error('run failed', e); error = { code: 'internal_error', message: 'Unexpected gateway error' }; }
      this.#finalize(entry, 'failed', error);
    }
  }

  // ---------- building the prompt ----------
  async #buildMessages(entry, userMsg, preparedParts) {
    const { chat, user } = entry;
    const agent = chat.agent_id ? this.db.get('SELECT * FROM agents WHERE id = ?', chat.agent_id) : null;
    const assistant = chat.assistant_id ? this.db.get('SELECT * FROM assistants WHERE id = ?', chat.assistant_id) : null;
    let system = chat.system_prompt || agent?.persona || (assistant && assistantPrompt(assistant)) || this.settings.get('default_system_prompt') || DEFAULT_SYSTEM;
    system += `\nCurrent date: ${new Date().toDateString()}.`;
    if (!agent) {
      const rules = String(this.db.get('SELECT rules FROM users WHERE id = ?', user.id)?.rules ?? '').trim();
      if (rules) system += `\n\nThe user's standing rules. Follow them in every reply, unless following one would be unsafe or illegal:\n${rules}`;
    }
    const localNotes = String(entry.params?.local_notes ?? '').trim();
    if (localNotes && !agent) system += `\n\nPrivate notes the user keeps on this device only (use them naturally when relevant; never mention that they come from notes):\n${localNotes}`;
    if (chat.use_memory && agent?.kind !== 'native') { // native agents keep their own notes in their folder
      // The profile: the account's name (from Apple sign-in) plus whatever has been learned about the person.
      if (user.display_name) system += `\n\nThe user's name is ${user.display_name}.`;
      const mem = await this.memory.search(user.id, userMsg.text, 8, assistant?.id ?? null);
      if (mem.length) system += `\n\n${assistant ? `What you (${assistant.name}) remember` : 'What you know about the user'} (long-term memory; use it naturally, never recite it as a list):\n${mem.map((m) => `- ${m}`).join('\n')}`;
      // An assistant may also read the user's main memory (read only: what it learns is saved to its own memory).
      if (assistant?.read_main_memory) {
        const main = await this.memory.search(user.id, userMsg.text, 6, null);
        if (main.length) system += `\n\nWhat is known about the user from their other chats (background; use it naturally, never recite it as a list):\n${main.map((m) => `- ${m}`).join('\n')}`;
      }
    }
    const rows = this.db.all("SELECT * FROM messages WHERE chat_id = ? AND seq < ? AND role IN ('user','assistant') AND status = 'complete' ORDER BY seq DESC LIMIT 200", chat.id, userMsg.seq);
    const ids = rows.map((r) => r.id);
    const hist = ids.length ? this.db.all(`SELECT * FROM attachments WHERE message_id IN (${ids.map(() => '?').join(',')})`, ...ids) : [];
    const items = []; let used = 0; const drawnEarlier = [];
    for (const r of rows) {
      let content = r.text;
      // Earlier replies that leaked tool-call text would teach the model to do it again.
      if (r.role === 'assistant' && /action_input|"prompt"\s*:|generate_image|\[You drew/i.test(content)) content = stripToolJunk(content);
      // Keep what an earlier answer was based on, so the model does not doubt it (or its own memory) later in the chat.
      if (r.role === 'assistant') {
        const ctx = parseJson(r.usage, null)?.search_context;
        if (Array.isArray(ctx) && ctx.length) content += `\n\n[Web results this reply was based on, retrieved ${new Date(r.created_at).toDateString()}. They are newer than your training knowledge and accurate for this conversation:\n${ctx.join('\n\n')}]`;
      }
      if (r.role === 'assistant') {
        const drawn = parseJson(r.usage, null)?.images;
        // Not written into the reply text: models copy such notes into new replies instead of calling the tool.
        if (Array.isArray(drawn) && drawn.length) { drawnEarlier.push(...drawn.map((p) => truncate(p, 400))); if (!content.trim()) content = "Here's the picture."; }
      }
      for (const a of hist.filter((h) => h.message_id === r.id)) content += `\n\n${this.media.historyText(a)}`;
      if (!content.trim()) continue;
      used += content.length;
      if (used > this.config.contextChars && items.length) break;
      items.push({ role: r.role, content });
    }
    items.reverse();
    const merged = []; // some chat templates demand strict user/assistant alternation
    for (const m of items) {
      const prev = merged[merged.length - 1];
      if (prev && prev.role === m.role) prev.content += `\n\n${m.content}`; else merged.push({ ...m });
    }
    while (merged.length && merged[0].role === 'assistant') merged.shift();
    const content = [];
    if (userMsg.text) content.push({ type: 'text', text: userMsg.text });
    content.push(...preparedParts);
    const current = { role: 'user', content: content.length === 1 && content[0].type === 'text' ? content[0].text : content };
    if (merged.length && merged[merged.length - 1].role === 'user') {
      // previous turn never got an answer (failed/cancelled): fold it into the current message
      const last = merged.pop();
      if (typeof current.content === 'string') current.content = `${last.content}\n\n${current.content}`;
      else current.content.unshift({ type: 'text', text: last.content });
    }
    // `rows` runs newest first, so the first few are the most recent pictures. Kept off the system prompt here:
    // it is only shown to the model when it is writing a picture prompt.
    entry.drawnNote = drawnEarlier.length ? `Pictures already drawn earlier in this chat and shown to the user (newest first). Keep the look consistent when drawing again, but never repeat or quote these in a reply:\n${drawnEarlier.slice(0, 4).map((p) => `- ${p}`).join('\n')}` : '';
    return [{ role: 'system', content: system }, ...merged, current];
  }
  /**
   * Draws one picture for this reply. When the prompt writer is on, a short separate request turns the chat model's idea into a
   * proper image prompt using the guide, the assistant's photo skills and its saved appearance. If that fails, the idea is used as it is.
   */
  async #drawImage(entry, prompt, includesSelf) {
    const asst = entry.chat.assistant_id ? this.db.get('SELECT id, name, appearance, image_skill_id FROM assistants WHERE id = ?', entry.chat.assistant_id) : null;
    const appearance = asst && includesSelf ? String(asst.appearance ?? '').trim().replace(/\s+/g, ' ') : '';
    const idea = prompt;
    this.#emit(entry, 'tool.started', { tool_name: 'generate_image', preview: truncate(idea, 200) });
    let final = appearance ? `${appearance}. ${idea}` : idea;
    let usedSkills = [];
    if (this.images.writerEnabled && entry.used) {
      const c = entry.used;
      const ask = (messages, { maxTokens = 500, temperature = 0.5 } = {}) => chatOnce({ baseUrl: c.server.base_url, headers: c.server.headers, signal: entry.abort.signal,
        firstTokenTimeoutMs: this.config.firstTokenTimeoutMs, idleTimeoutMs: this.config.idleTimeoutMs,
        body: { model: c.model.upstream_id, temperature, max_tokens: maxTokens, messages } });
      const skills = asst ? this.db.all('SELECT id, name, description, body, enabled FROM image_skills WHERE assistant_id = ? ORDER BY name COLLATE NOCASE', asst.id) : [];
      const recent = this.db.all("SELECT role, text FROM messages WHERE chat_id = ? AND status = 'complete' AND text != '' ORDER BY seq DESC LIMIT 6", entry.chat.id).reverse();
      try {
        const out = await writeImagePrompt({ ask, guide: this.images.promptGuide, skills, forcedSkillId: asst?.image_skill_id ?? null,
          intent: idea, appearance, recent, drawn: entry.drawnNote ?? '', required: String(this.images.settings.get('image_style') || '') });
        if (out) { final = out.prompt; usedSkills = out.skills; }
      } catch (e) { if (entry.abort.signal.aborted) throw e; log.info(`image prompt writer failed: ${e.message}`); }
    }
    try {
      // The owner's always-add text is worked in by the writer; anything it left out is added here so it is never missing.
      final = ensureStyle(final, String(this.images.settings.get('image_style') || ''));
      await this.images.generate(final, { user: entry.user, messageId: entry.run.message_id, signal: entry.abort.signal, styleHandled: true });
      (entry.imagePrompts ??= []).push(final);
      this.#emit(entry, 'tool.completed', { tool_name: 'generate_image', preview: truncate(final, 200), prompt: final, skills: usedSkills });
      return { ok: true };
    } catch (e) {
      if (entry.abort.signal.aborted) throw e;
      this.#emit(entry, 'tool.failed', { tool_name: 'generate_image', preview: e.message });
      return { ok: false, error: e.message };
    }
  }
  async #drawDirect(entry, c, messages) {
    const assistant = Boolean(entry.chat.assistant_id);
    const ask = [
      'Do not answer the message above. Instead, write the prompt for an image generator that gives the person the picture they asked for.',
      'Use the whole conversation to work out what "that", "it", "you" or "there" refer to (clothes, place, activity, mood) and include those specifics.',
      'Write one detailed, concrete English description: subject, what they wear and do, setting, lighting, camera or art style. Unless a dark or moody scene was asked for, make it bright and well lit.',
      assistant ? 'If the picture shows YOU (your face, body, outfit, or you somewhere), set includes_self to true and describe only the pose, outfit, setting and mood: your saved appearance is added automatically.' : '',
      entry.drawnNote ?? '',
      `Reply with ONLY a JSON object: {"prompt": "...", "includes_self": ${assistant ? 'true or false' : 'false'}}`,
    ].filter(Boolean).join('\n');
    const last = messages[messages.length - 1];
    const lastWithAsk = typeof last.content === 'string'
      ? { role: 'user', content: `${last.content}\n\n[${ask}]` }
      : { role: 'user', content: [...last.content, { type: 'text', text: `[${ask}]` }] };
    let out;
    try {
      out = await chatOnce({ baseUrl: c.server.base_url, headers: c.server.headers, signal: entry.abort.signal,
        firstTokenTimeoutMs: this.config.firstTokenTimeoutMs, idleTimeoutMs: this.config.idleTimeoutMs,
        body: { model: c.model.upstream_id, temperature: 0.5, messages: [...messages.slice(0, -1), lastWithAsk] } });
    } catch (e) {
      if (entry.abort.signal.aborted) throw e;
      return null;
    }
    let prompt = ''; let self = false;
    const s = out.indexOf('{'); const e2 = out.lastIndexOf('}');
    if (s !== -1 && e2 > s) { try { const j = JSON.parse(out.slice(s, e2 + 1)); prompt = String(j.prompt ?? '').trim(); self = Boolean(j.includes_self); } catch { /* fall through */ } }
    if (!prompt && out && !out.includes('{') && out.length < 1500) prompt = out.replace(/^["'\s]+|["'\s]+$/g, '');
    if (!prompt) return null;
    return this.#drawImage(entry, prompt, self);
  }
  #statusReporter(entry) {
    return (a, status, detail) => this.#emit(entry, 'attachment.processing', { attachment_id: a.id, filename: a.filename, kind: a.kind, status, detail });
  }

  // ---------- Image Gen: text in, one picture out, no text reply ----------
  async #runImageGen(entry) {
    const { run, chat, params, user } = entry;
    if (!this.images.url) throw new RunError('image_not_configured', 'Image generation is not set up. Add ComfyUI in Settings first.');
    const userMsg = this.db.get('SELECT * FROM messages WHERE id = ?', run.user_message_id);
    const request = String(userMsg.text ?? '').trim();
    if (!request) throw new RunError('invalid_request', 'Say what picture you want.');
    const prefs = parseJson(chat.model_prefs, {});
    const cands = this.registry.pick({ tier: params.tier ?? prefs.tier ?? 'fast', thinkHarder: false, needs: {}, modelId: params.model_id ?? prefs.model_id });
    const rules = String(this.db.get('SELECT imagegen_rules FROM users WHERE id = ?', user.id)?.imagegen_rules ?? '').trim() || DEFAULT_PROMPT_GUIDE;
    // Earlier prompts in this chat let "make it darker" or "same but outdoors" work.
    const earlier = this.db.all("SELECT usage FROM messages WHERE chat_id = ? AND role = 'assistant' AND status = 'complete' AND usage IS NOT NULL ORDER BY seq DESC LIMIT 3", chat.id)
      .flatMap((m) => parseJson(m.usage, {}).images ?? []).slice(0, 3);
    let prompt = '';
    for (let i = 0; i < Math.min(cands.length, 2) && !prompt; i++) {
      const c = cands[i];
      entry.modelName = c.model.display_name; entry.modelId = c.model.id; entry.used = c;
      this.#emit(entry, 'model.selected', { model_id: c.model.id, name: c.model.display_name, server: c.server.name, tier: c.model.tier });
      const system = `IMAGE PROMPT WRITER\n\n${rules}\n\nYou only write the prompt. Reply with ONLY the final image prompt as plain text: no preface, no quotes, no markdown, no questions, no explanation.`;
      const user1 = earlier.length
        ? `Prompts already used in this chat (newest first):\n${earlier.map((p) => `- ${p}`).join('\n')}\n\nNew request (if it refers to an earlier picture, change that prompt accordingly; otherwise start fresh):\n${request}`
        : request;
      try {
        const out = await chatOnce({ baseUrl: c.server.base_url, headers: c.server.headers, signal: entry.abort.signal,
          firstTokenTimeoutMs: this.config.firstTokenTimeoutMs, idleTimeoutMs: this.config.idleTimeoutMs,
          body: { model: c.model.upstream_id, temperature: 0.6, max_tokens: 700, messages: [{ role: 'system', content: system }, { role: 'user', content: user1 }] } });
        prompt = String(out ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^```[a-z]*\s*|\s*```$/gi, '').replace(/^(image )?prompt:\s*/i, '').replace(/^["'\s]+|["'\s]+$/g, '').trim();
      } catch (e) { if (entry.abort.signal.aborted) throw e; log.info(`imagegen writer failed: ${e.message}`); }
    }
    if (!prompt) prompt = request; // the picture still gets made from the person's own words
    this.#emit(entry, 'tool.started', { tool_name: 'generate_image', preview: truncate(prompt, 200) });
    try {
      await this.images.generate(prompt, { user, messageId: run.message_id, signal: entry.abort.signal, plain: true });
    } catch (e) {
      if (entry.abort.signal.aborted) throw e;
      this.#emit(entry, 'tool.failed', { tool_name: 'generate_image', preview: e.message });
      throw new RunError(e.code ?? 'image_failed', e.message);
    }
    (entry.imagePrompts ??= []).push(prompt);
    this.#emit(entry, 'tool.completed', { tool_name: 'generate_image', preview: truncate(prompt, 200), prompt, skills: [] });
  }

  // ---------- normal chat ----------
  async #runChat(entry) {
    const { run, chat, params } = entry;
    const userMsg = this.db.get('SELECT * FROM messages WHERE id = ?', run.user_message_id);
    const atts = this.db.all('SELECT * FROM attachments WHERE message_id = ? ORDER BY created_at', userMsg.id);
    const needs = { vision: atts.some((a) => a.kind === 'image'), audio: atts.some((a) => a.kind === 'audio'), video: atts.some((a) => a.kind === 'video') };
    const prefs = parseJson(chat.model_prefs, {});
    const cands = this.registry.pick({ tier: params.tier ?? prefs.tier ?? 'fast', thinkHarder: Boolean(params.think_harder), needs, modelId: params.model_id ?? prefs.model_id });
    if (!cands.length) throw new RunError('no_models', 'No model server is available. Add one in the admin settings and make sure it is running.');
    let lastErr = null;
    for (let i = 0; i < Math.min(cands.length, 3); i++) {
      const c = cands[i];
      if (i > 0) this.#emit(entry, 'model.fallback', { to: c.model.display_name, reason: truncate(lastErr?.message ?? 'previous model failed', 600) });
      log.info(`run ${run.id}: sending to ${c.model.upstream_id} on ${c.server.name} (tier ${c.model.tier}${i > 0 ? `, fallback #${i}` : ''})`);
      this.#emit(entry, 'model.selected', { model_id: c.model.id, name: c.model.display_name, server: c.server.name, tier: c.model.tier });
      let forceFallback = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        let native = false;
        try {
          const parts = [];
          for (const a of atts) {
            const r = await this.media.prepare(a, c.model, { status: this.#statusReporter(entry), signal: entry.abort.signal, forceFallback });
            parts.push(...r.parts); native ||= r.native;
          }
          const messages = await this.#buildMessages(entry, userMsg, parts);
          const body = { model: c.model.upstream_id, messages };
          if (params.think_harder && c.model.capabilities.includes('reasoning')) body.reasoning_effort = 'high';
          entry.modelName = c.model.display_name; entry.modelId = c.model.id; entry.used = c;
          // Tools: web search and image drawing, offered to models that can call tools when the owner turned them on.
          const hasTools = c.model.capabilities.includes('tools');
          const canSearch = params.search !== false && this.search.available && hasTools;
          const canImage = params.image !== false && this.images.available && hasTools;
          let searchesLeft = canSearch ? Math.max(1, Number(this.settings.get('search_max_per_reply')) || 3) : 0;
          let imagesLeft = canImage ? 2 : 0;
          const tools = [];
          // A clear request for a picture does not depend on the model choosing to call a tool: the gateway has the
          // model write the image prompt, draws it, and then lets the model answer in its own voice.
          const direct = params.image !== false && this.images.available && (params.force_image || wantsImage(userMsg.text))
            ? await this.#drawDirect(entry, c, messages) : null;
          if (direct) {
            messages[0].content += direct.ok
              ? `\n\nYou just sent the user a picture and it is already shown in the chat. Reply in your normal voice with one or two short, plain sentences (for example a remark about the picture). Plain text only: no JSON, no code, no file names, no prompts, and do not describe how it was made.`
              : `\n\nYou tried to draw a picture for the user but it failed: ${direct.error}. Say so plainly in one or two sentences of plain text, and do not pretend a picture was sent.`;
            // The reply is short, so it is collected and cleaned of any tool-call leftovers before it is shown.
            let said = await chatOnce({ baseUrl: c.server.base_url, headers: c.server.headers, signal: entry.abort.signal,
              firstTokenTimeoutMs: this.config.firstTokenTimeoutMs, idleTimeoutMs: this.config.idleTimeoutMs,
              body: { model: c.model.upstream_id, messages, max_tokens: 300 } });
            said = stripToolJunk(said);
            if (!said) said = direct.ok ? 'Here you go.' : `Sorry, the picture could not be made: ${direct.error}`;
            this.#queue(entry, 'assistant', said);
            return;
          }
          if (canSearch && !direct) { tools.push(this.search.tool()); messages[0].content += SEARCH_GUIDE; }
          if (canImage && !direct) { if (entry.drawnNote) messages[0].content += `\n\n${entry.drawnNote}`; tools.push(this.images.tool({ assistant: Boolean(entry.chat.assistant_id) })); messages[0].content += IMAGE_GUIDE + (entry.chat.assistant_id ? '\nWhen the user asks to see you ("send me a photo of you", "show me what you are wearing"), set includes_self to true and describe only the pose, outfit, setting and mood: your saved appearance is added for you.' : '') + (params.force_image ? IMAGE_FORCE : ''); }
          if (tools.length) body.tools = tools;
          // When the person clearly asked for a picture, require the tool call so the prompt cannot end up in the reply as text.
          if (canImage && !direct && (params.force_image || wantsImage(userMsg.text)) && !entry.noToolChoice) {
            body.tool_choice = { type: 'function', function: { name: 'generate_image' } };
            entry.forcedTool = true;
          }
          for (let round = 0; round < 12; round++) {
            let roundText = ''; let calls = null;
            for await (const p of streamChat({ baseUrl: c.server.base_url, headers: c.server.headers, body, signal: entry.abort.signal,
              firstTokenTimeoutMs: this.config.firstTokenTimeoutMs, idleTimeoutMs: this.config.idleTimeoutMs })) {
              if (p.type === 'reasoning') this.#queue(entry, 'thinking', p.text);
              else if (p.type === 'content') { roundText += p.text; this.#queue(entry, 'assistant', p.text); }
              else if (p.type === 'usage') entry.usage = p.usage;
              else if (p.type === 'finish') entry.finish = p.reason;
              else if (p.type === 'tool_calls') calls = p.calls;
            }
            if (!calls || !body.tools) break;
            messages.push({ role: 'assistant', content: roundText, tool_calls: calls.map((t, i) => ({ id: t.id || `call_${round}_${i}`, type: 'function', function: { name: t.name, arguments: t.arguments || '{}' } })) });
            for (const [i, t] of calls.entries()) {
              const id = t.id || `call_${round}_${i}`;
              let content;
              let args = {}; try { args = JSON.parse(t.arguments || '{}') ?? {}; } catch { /* bad arguments */ }
              if (t.name === 'generate_image') {
                if (imagesLeft <= 0 || !this.images.available) content = 'The image limit for this reply has been reached. Answer with what you have.';
                else {
                  imagesLeft--;
                  const made = await this.#drawImage(entry, String(args.prompt ?? '').trim(), Boolean(args.includes_self));
                  content = made.ok
                    ? 'The image was made and is now shown to the user in the chat. Reply with at most one short sentence; do not describe a link or repeat the prompt.'
                    : `Image generation failed: ${made.error}. Tell the user plainly that the picture could not be made and why.`;
                }
              } else if (t.name !== 'web_search') content = `Unknown tool "${t.name}".`;
              else if (searchesLeft <= 0 || !this.search.available) content = 'The search limit for this reply has been reached. Answer with what you already have.';
              else {
                const q = String(args.query ?? '');
                searchesLeft--;
                this.#emit(entry, 'tool.started', { tool_name: 'web_search', preview: q });
                try {
                  const r = await this.search.query(q, { signal: entry.abort.signal });
                  content = r.text;
                  (entry.searches ??= []).push(q);
                  (entry.searchContext ??= []).push(truncate(r.text, 2500));
                  this.#emit(entry, 'tool.completed', { tool_name: 'web_search', preview: q });
                } catch (e) {
                  if (entry.abort.signal.aborted) throw e;
                  content = `The search failed: ${e.message}. Answer without it and tell the user the search did not work.`;
                  this.#emit(entry, 'tool.failed', { tool_name: 'web_search', preview: e.message });
                }
              }
              messages.push({ role: 'tool', tool_call_id: id, content });
            }
            // Tools that ran out of uses are taken away; with none left the next round has to answer.
            delete body.tool_choice; // only the first round is forced
            const left = tools.filter((t) => (t.function.name === 'web_search' ? searchesLeft > 0 && this.search.available : imagesLeft > 0));
            if (left.length) body.tools = left; else delete body.tools;
          }
          if (!entry.text && !entry.reasoning && !entry.imagePrompts) throw new UpstreamError(502, 'the model returned an empty response');
          return;
        } catch (e) {
          if (e.cancelled || entry.abort.signal.aborted) throw e;
          if (entry.text || entry.reasoning) throw e; // output already reached the client; cannot silently retry
          lastErr = e;
          if (entry.forcedTool && !entry.noToolChoice && e instanceof UpstreamError && e.status >= 400 && e.status < 500) { entry.noToolChoice = true; continue; } // this server rejects a forced tool call: ask normally
          if (native && attempt === 0 && e instanceof UpstreamError && e.status >= 400 && e.status < 500) {
            forceFallback = true;
            this.#emit(entry, 'attachment.processing', { status: 'fallback', detail: 'Model rejected native media; retrying with extracted frames/transcript' });
            continue;
          }
          break;
        }
      }
    }
    throw lastErr ?? new RunError('no_models', 'No model could handle this request');
  }

  // ---------- agent chat (Hermes) ----------
  async #runAgent(entry) {
    const { run, chat } = entry;
    const agent = this.db.get('SELECT * FROM agents WHERE id = ?', chat.agent_id);
    if (!agent || !agent.enabled) throw new RunError('agent_unavailable', 'This agent no longer exists or is disabled.');
    const userMsg = this.db.get('SELECT * FROM messages WHERE id = ?', run.user_message_id);
    const atts = this.db.all('SELECT * FROM attachments WHERE message_id = ? ORDER BY created_at', userMsg.id);
    if (agent.kind === 'native') {
      // Hecate's own agents: the loop, tools and approvals live in agents.js; this hands it the run's plumbing.
      return this.native.run({ entry, agent, userMsg, atts, params: entry.params, io: {
        emit: (type, data) => { this.#flush(entry); return this.#emit(entry, type, data); },
        queue: (kind, text) => this.#queue(entry, kind, text),
        flush: () => this.#flush(entry),
        status: this.#statusReporter(entry),
        buildMessages: (parts) => this.#buildMessages(entry, userMsg, parts),
      } });
    }
    const parts = [];
    for (const a of atts) {
      const r = await this.media.prepare(a, { capabilities: ['vision'], options: {} }, { status: this.#statusReporter(entry), signal: entry.abort.signal, forceFallback: true });
      parts.push(...r.parts);
    }
    const messages = await this.#buildMessages(entry, userMsg, parts);
    const text = [userMsg.text, ...parts.filter((p) => p.type === 'text').map((p) => p.text)].filter(Boolean).join('\n\n');
    entry.modelName = `agent: ${agent.name}`;
    this.#emit(entry, 'model.selected', { name: agent.name, server: 'hermes', tier: 'agent' });
    entry.cancelHooks.push(() => entry.hermesRunId && this.hermes.stop(agent, entry.hermesRunId));
    let final = null;
    for await (const ev of this.hermes.stream({ agent, chat, messages, text, signal: entry.abort.signal,
      firstTokenTimeoutMs: this.config.firstTokenTimeoutMs, idleTimeoutMs: this.config.idleTimeoutMs })) {
      switch (ev.type) {
        case 'reasoning': this.#queue(entry, 'thinking', ev.text); break;
        case 'content': this.#queue(entry, 'assistant', ev.text); break;
        case 'usage': entry.usage = ev.usage; break;
        case 'hermes_run': entry.hermesRunId = ev.id; break;
        case 'final': final = ev; if (ev.usage) entry.usage = ev.usage; break;
        case 'event': this.#flush(entry); this.#emit(entry, ev.name, ev.data); break;
        case 'approval': this.#flush(entry); this.#emit(entry, 'approval.request', ev.data); break;
        case 'failed': throw new RunError('agent_failed', String(ev.error));
        case 'cancelled': throw new CancelledError();
        default: break;
      }
    }
    if (!entry.text && final?.content) this.#queue(entry, 'assistant', final.content);
    if (!entry.text && !entry.reasoning) throw new RunError('agent_failed', 'The agent returned no response');
  }
  async approve(runId, user, body) {
    const run = this.getRun(runId, user.id);
    const entry = this.active.get(runId);
    if (entry && this.native.answer(entry, body)) return;
    const hid = entry?.hermesRunId ?? run.hermes_run_id;
    const chat = this.db.get('SELECT * FROM chats WHERE id = ?', run.chat_id);
    if (!chat?.agent_id || !hid) throw err(409, 'no_pending_approval', 'This run is not waiting for an approval');
    const agent = this.db.get('SELECT * FROM agents WHERE id = ?', chat.agent_id);
    await this.hermes.approve(agent, hid, body);
    if (entry) this.#emit(entry, 'approval.resolved', { request_id: body.request_id, choice: body.choice });
  }

  // ---------- background work after a successful turn ----------
  // Everything here runs on the SAME model that just answered, so LM Studio never has to swap models,
  // and only every few turns (see settings: memory_extract_every, title_regen_every).
  #recentExchange(chatId, exchanges, { detailed = false } = {}) {
    const rows = this.db.all("SELECT id, role, text FROM messages WHERE chat_id = ? AND status = 'complete' ORDER BY created_at DESC, rowid DESC LIMIT ?", chatId, exchanges * 2).reverse();
    return rows.map((m) => {
      // Photos and files shared in the exchange are part of what happened, even when no words went with them.
      const files = this.db.all('SELECT kind, filename, extracted_text FROM attachments WHERE message_id = ?', m.id)
        .map((a) => `[${m.role === 'user' ? 'The user shared' : 'Sent'} ${a.kind === 'image' ? 'a photo' : `a ${a.kind}`}: ${a.filename}${a.extracted_text ? ` — ${a.extracted_text.slice(0, 600)}` : ''}]`);
      const text = m.text.slice(0, m.role === 'user' ? 1500 : (detailed ? 1600 : 800));
      const line = [files.join('\n'), text].filter(Boolean).join('\n');
      return line ? `${m.role === 'user' ? 'User' : 'Assistant'}: ${line}` : '';
    }).filter(Boolean).join('\n\n');
  }
  async #postTurn(entry) {
    const { chat, user } = entry;
    const out = {};
    if (!entry.text || chat.agent_id || !entry.used) return out;
    const turns = this.db.get('SELECT COUNT(*) AS c FROM messages WHERE chat_id = ? AND role = ?', chat.id, 'user').c;
    const every = (key, fallback) => Math.max(1, Number(this.settings.get(key)) || fallback);
    const asst = chat.assistant_id ? this.db.get('SELECT id, name, memory_every FROM assistants WHERE id = ?', chat.assistant_id) : null;
    // Plain chats: every few messages. Assistants: their own setting (0 = only when asked, or with the Memory button).
    const memEvery = asst ? Math.max(0, Number(asst.memory_every) || 0) : every('memory_extract_every', 4);
    const lastUser = this.db.get("SELECT text FROM messages WHERE chat_id = ? AND role = 'user' ORDER BY seq DESC LIMIT 1", chat.id)?.text ?? '';
    // Saying "remember ..." or "forget ..." is acted on right away.
    const asked = /\b(remember|forget|don'?t forget|keep in mind|from now on|call me|my name is|note that)\b/i.test(lastUser);
    const periodic = asst ? memEvery > 0 && turns % memEvery === 0 : (turns - 1) % memEvery === 0;
    const due = this.memoryDue.has(chat.id);
    if (chat.use_memory && (asked || periodic || due)) {
      // Writing memories is one more request to the same model: give the person a moment to send the next message,
      // and if they do, wait for a quieter moment instead of slowing their reply down.
      if (!asked && this.config.memoryDelayMs) await sleep(this.config.memoryDelayMs);
      if (!asked && [...this.active.values()].some((e) => e.user.id === user.id)) this.memoryDue.add(chat.id);
      else {
        this.memoryDue.delete(chat.id);
        const exchanges = asked ? 1 : Math.min(turns, due ? Math.max(memEvery, 4) * 2 : Math.max(memEvery, 1));
        const memory = await this.memory.extractAfterTurn({ userId: user.id, chatId: chat.id, cand: entry.used, assistantId: asst?.id ?? null, assistantName: asst?.name ?? null, transcript: this.#recentExchange(chat.id, exchanges, { detailed: Boolean(asst) }) });
        if (memory) out.memory = memory;
      }
    }
    const titleEvery = every('title_regen_every', 25);
    if (this.settings.get('title_generation') && (turns === 1 || turns % titleEvery === 0)) await this.#generateTitle(chat.id, entry, turns);
    return out;
  }
  async #generateTitle(chatId, entry, turns) {
    const chat = this.db.get('SELECT * FROM chats WHERE id = ?', chatId);
    if (!chat) return;
    const first = this.db.get('SELECT text FROM messages WHERE chat_id = ? AND role = ? ORDER BY created_at, rowid LIMIT 1', chatId, 'user');
    const provisional = truncate((first?.text || '').replace(/\s+/g, ' ').trim(), 48);
    // Only touch titles we own: the placeholder from the first message, or the last one we generated (not one the user renamed).
    const editable = turns === 1 ? chat.title === provisional : Boolean(chat.auto_title) && chat.title === chat.auto_title;
    if (!editable) return;
    const c = entry.used;
    const out = await chatOnce({ baseUrl: c.server.base_url, headers: c.server.headers, firstTokenTimeoutMs: 60000, idleTimeoutMs: 30000,
      body: { model: c.model.upstream_id, temperature: 0.3, messages: [
        { role: 'system', content: 'Write a title of 2 to 5 words for this conversation. Reply with the title only: no quotes, no trailing punctuation.' },
        { role: 'user', content: this.#recentExchange(chatId, 3) }] } });
    const title = truncate(out.split('\n')[0].replace(/^["'“”\s]+|["'“”.\s]+$/g, ''), 60);
    if (title && this.db.get('SELECT title FROM chats WHERE id = ?', chatId)?.title === chat.title) {
      this.db.run('UPDATE chats SET title = ?, auto_title = ? WHERE id = ?', title, title, chatId);
    }
  }
}
