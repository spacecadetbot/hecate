import fs from 'node:fs';
import { err, newId, now, iso, parseJson, slugify, truncate } from './util.js';
import { Reply, created, openSSE, readBody } from './http.js';
import { EVENT_TYPES, isTerminal } from './runs.js';
import { TIERS } from './servers.js';
import { MIME_BY_EXT } from './media.js';
import { normalizeSettings, parseFrontmatter } from './agents.js';
import { STARTER_SKILLS, DEFAULT_PROMPT_GUIDE } from './imageprompts.js';
import { makeZip } from './agentfs.js';

const int = (v, d, min, max) => Math.min(max, Math.max(min, Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Math.trunc(Number(v)) : d));
const str = (v, name, max = 200) => {
  if (typeof v !== 'string') throw err(400, 'invalid_request', `${name} must be a string`);
  if (v.length > max) throw err(400, 'invalid_request', `${name} is too long (max ${max})`);
  return v;
};

export function registerRoutes(r, app) {
  const { db, config, auth, settings, registry, media, memory, runs, hermes, limiter, native } = app;

  const chatPub = (c) => ({
    id: c.id, title: c.title, pinned: Boolean(c.pinned), agent_id: c.agent_id, assistant_id: c.assistant_id ?? null, model_prefs: parseJson(c.model_prefs, {}),
    use_memory: Boolean(c.use_memory), system_prompt: c.system_prompt, created_at: iso(c.created_at), updated_at: iso(c.updated_at),
    active_run_id: runs.activeRunForChat(c.id), kind: c.kind ?? 'chat',
  });
  const getChat = (id, user) => {
    const c = db.get('SELECT * FROM chats WHERE id = ?', id);
    if (!c || c.user_id !== user.id) throw err(404, 'not_found', 'Chat not found');
    return c;
  };
  const agentPub = (a) => ({
    id: a.id, name: a.name, description: a.description, persona: a.persona, tier: a.tier, model_id: a.model_id, tools: parseJson(a.tools, []),
    kind: a.kind ?? 'hermes', hermes_profile: a.hermes_profile, has_api_key: Boolean(a.hermes_api_key_enc), enabled: Boolean(a.enabled), created_at: iso(a.created_at), updated_at: iso(a.updated_at),
  });
  const runParams = (b) => {
    if (b.tier !== undefined && !TIERS.includes(b.tier)) throw err(400, 'invalid_request', `tier must be one of ${TIERS.join(', ')}`);
    return { tier: b.tier, model_id: b.model_id, think_harder: Boolean(b.think_harder), search: b.search === undefined ? undefined : Boolean(b.search),
      // Private notes kept on the user's device. Used for this reply only; never stored.
      image: b.image === undefined ? undefined : Boolean(b.image), force_image: Boolean(b.force_image),
      local_notes: b.local_notes ? str(b.local_notes, 'local_notes', 8000) : undefined };
  };

  // ---------- discovery ----------
  r.get('/healthz', () => ({ ok: true }), { auth: 'none' });
  r.get('/v1/capabilities', () => {
    const users = db.get('SELECT COUNT(*) AS c FROM users').c;
    return {
      name: config.name, version: config.version, api_version: config.apiVersion,
      features: ['chats', 'sse_streaming', 'resumable_runs', 'think_harder', 'attachments', 'memory', 'agents', 'native_agents', 'agent_files', 'model_registry', 'openai_passthrough', ...(app.search.available ? ['web_search'] : []), ...(app.images.available ? ['image_generation'] : [])],
      auth: { apple: Boolean(config.appleBundleId), dev: config.devLogin, invite_required: users > 0 && !settings.get('open_signup'), needs_owner: users === 0 },
      tiers: TIERS, events: EVENT_TYPES,
      limits: { max_upload_bytes: config.maxUploadBytes, context_chars: config.contextChars },
      media: { ffmpeg: config.ffmpeg, pdf_text: config.pdftotext, transcription: Boolean(settings.get('stt_url')), embeddings: Boolean(registry.embeddingTarget()) },
      agents: { hermes_attached: hermes.isConfigured() },
    };
  }, { auth: 'none' });

  // ---------- auth ----------
  const ipKey = (c) => `auth:${c.req.socket.remoteAddress}`;
  r.post('/v1/auth/apple', async (c) => {
    limiter.check(ipKey(c), 30, 60_000);
    const b = c.body;
    const claims = await auth.verifyAppleIdentityToken(b.identity_token, b.nonce);
    const user = auth.loginOrRegister({ sub: claims.sub, email: claims.email, fullName: b.full_name ? truncate(String(b.full_name), 100) : null, inviteCode: b.invite_code });
    return auth.openSession(user, b.device_name);
  }, { auth: 'none' });
  r.post('/v1/auth/dev', (c) => {
    if (!config.devLogin) throw err(404, 'not_found', 'Developer login is disabled');
    limiter.check(ipKey(c), 30, 60_000);
    const name = str(c.body.name ?? 'dev', 'name', 60);
    const user = auth.loginOrRegister({ sub: `dev:${name}`, email: null, fullName: name, inviteCode: c.body.invite_code });
    return auth.openSession(user, c.body.device_name ?? 'dev');
  }, { auth: 'none' });
  r.post('/v1/auth/refresh', (c) => { limiter.check(ipKey(c), 60, 60_000); return auth.refresh(c.body.refresh_token); }, { auth: 'none' });
  r.post('/v1/auth/logout', (c) => { auth.revokeSession(c.sessionId, c.user.id); });

  // ---------- me ----------
  r.get('/v1/me', (c) => auth.publicUser(c.user));
  r.patch('/v1/me', (c) => {
    if ('display_name' in c.body) db.run('UPDATE users SET display_name = ? WHERE id = ?', str(c.body.display_name, 'display_name', 100), c.user.id);
    // The person's own standing rules (their "soul.md"): added to the prompt of every normal chat.
    if ('rules' in c.body) db.run('UPDATE users SET rules = ? WHERE id = ?', c.body.rules === null ? '' : str(c.body.rules, 'rules', 8000, { allowEmpty: true }), c.user.id);
    if ('show_disclaimer' in c.body) {
      if (typeof c.body.show_disclaimer !== 'boolean') throw err(400, 'invalid_request', 'show_disclaimer must be true or false');
      db.run('UPDATE users SET show_disclaimer = ? WHERE id = ?', c.body.show_disclaimer ? 1 : 0, c.user.id);
    }
    return auth.publicUser(db.get('SELECT * FROM users WHERE id = ?', c.user.id));
  });
  r.delete('/v1/me', (c) => {
    runs.cancelUser(c.user.id);
    for (const a of db.all('SELECT * FROM attachments WHERE user_id = ?', c.user.id)) media.removeFiles(a);
    db.tx(() => {
      db.run('DELETE FROM run_events WHERE run_id IN (SELECT id FROM runs WHERE user_id = ?)', c.user.id);
      db.run('DELETE FROM runs WHERE user_id = ?', c.user.id);
      db.run('DELETE FROM users WHERE id = ?', c.user.id);
    });
  });
  r.get('/v1/me/sessions', (c) => ({
    sessions: db.all('SELECT * FROM auth_sessions WHERE user_id = ? AND revoked = 0 AND expires_at > ? ORDER BY last_used_at DESC', c.user.id, now())
      .map((s) => ({ id: s.id, device_name: s.device_name, created_at: iso(s.created_at), last_used_at: iso(s.last_used_at), current: s.id === c.sessionId })),
  }));
  r.delete('/v1/me/sessions/:id', (c) => { auth.revokeSession(c.params.id, c.user.id); });

  // ---------- chats ----------
  r.get('/v1/chats', (c) => {
    const limit = int(c.query.limit, 50, 1, 200); const offset = int(c.query.offset, 0, 0, 1e9);
    const q = c.query.q ? `%${String(c.query.q).replace(/[\\%_]/g, '\\$&')}%` : null;
    const rows = db.all(
      `SELECT * FROM chats WHERE user_id = ? AND (? IS NULL OR agent_id = ?) AND (? IS NULL OR title LIKE ? ESCAPE '\\')
       AND ((? IS NULL AND assistant_id IS NULL) OR assistant_id = ?) AND kind = ?
       ORDER BY pinned DESC, updated_at DESC LIMIT ? OFFSET ?`, c.user.id, c.query.agent_id ?? null, c.query.agent_id ?? null, q, q, c.query.assistant_id ?? null, c.query.assistant_id ?? null, c.query.kind === 'imagegen' ? 'imagegen' : 'chat', limit + 1, offset);
    return { chats: rows.slice(0, limit).map(chatPub), has_more: rows.length > limit };
  });
  r.post('/v1/chats', (c) => {
    const b = c.body;
    if (b.agent_id) {
      const a = db.get('SELECT * FROM agents WHERE id = ? AND user_id = ?', b.agent_id, c.user.id);
      if (!a) throw err(404, 'not_found', 'Agent not found');
    }
    if (b.assistant_id) {
      if (b.agent_id) throw err(400, 'invalid_request', 'A chat is either with an agent or with an assistant');
      if (!db.get('SELECT id FROM assistants WHERE id = ? AND user_id = ?', b.assistant_id, c.user.id)) throw err(404, 'not_found', 'Assistant not found');
    }
    const kind = b.kind === 'imagegen' ? 'imagegen' : 'chat';
    if (kind === 'imagegen' && (b.agent_id || b.assistant_id)) throw err(400, 'invalid_request', 'An image chat has no agent or assistant');
    const id = newId('cht');
    db.run('INSERT INTO chats(id, user_id, kind, title, agent_id, assistant_id, model_prefs, use_memory, system_prompt, hermes_session_id, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      id, c.user.id, kind, b.title ? str(b.title, 'title') : 'New chat', b.agent_id ?? null, b.assistant_id ?? null, JSON.stringify(b.model_prefs ?? {}),
      b.use_memory === false ? 0 : 1, b.system_prompt ? str(b.system_prompt, 'system_prompt', 20000) : null, b.agent_id ? `hecate-${id}` : null, now(), now());
    return created(chatPub(db.get('SELECT * FROM chats WHERE id = ?', id)));
  });
  // Image Gen: the person's own writing rules for the picture-only chat (empty = built-in FLUX.2 guide).
  r.get('/v1/imagegen/rules', (c) => ({ rules: String(db.get('SELECT imagegen_rules AS r FROM users WHERE id = ?', c.user.id)?.r ?? ''), default_rules: DEFAULT_PROMPT_GUIDE }));
  r.put('/v1/imagegen/rules', (c) => {
    const rules = c.body.rules === null || c.body.rules === undefined ? '' : str(c.body.rules, 'rules', 20000, { allowEmpty: true });
    db.run('UPDATE users SET imagegen_rules = ? WHERE id = ?', rules, c.user.id);
    return { rules, default_rules: DEFAULT_PROMPT_GUIDE };
  });
  r.post('/v1/imagegen/enhance', async (c) => runs.enhanceImagePrompt(c.user, { text: c.body.text, tier: c.body.tier && TIERS.includes(c.body.tier) ? c.body.tier : undefined }));
  r.get('/v1/chats/:id', (c) => chatPub(getChat(c.params.id, c.user)));
  r.patch('/v1/chats/:id', (c) => {
    const chat = getChat(c.params.id, c.user); const b = c.body;
    const prefs = b.model_prefs ?? parseJson(chat.model_prefs, {});
    if (prefs.tier !== undefined && !TIERS.includes(prefs.tier)) throw err(400, 'invalid_request', `tier must be one of ${TIERS.join(', ')}`);
    db.run('UPDATE chats SET title=?, pinned=?, model_prefs=?, use_memory=?, system_prompt=? WHERE id=?',
      'title' in b ? str(b.title, 'title') : chat.title, 'pinned' in b ? Boolean(b.pinned) : chat.pinned, JSON.stringify(prefs),
      'use_memory' in b ? Boolean(b.use_memory) : chat.use_memory, 'system_prompt' in b ? (b.system_prompt ? str(b.system_prompt, 'system_prompt', 20000) : null) : chat.system_prompt, chat.id);
    return chatPub(db.get('SELECT * FROM chats WHERE id = ?', chat.id));
  });
  const deleteChat = (chat) => {
    runs.cancelChat(chat.id);
    for (const a of db.all('SELECT a.* FROM attachments a JOIN messages m ON m.id = a.message_id WHERE m.chat_id = ?', chat.id)) media.removeFiles(a);
    db.tx(() => {
      db.run('DELETE FROM attachments WHERE message_id IN (SELECT id FROM messages WHERE chat_id = ?)', chat.id);
      db.run('DELETE FROM run_events WHERE run_id IN (SELECT id FROM runs WHERE chat_id = ?)', chat.id);
      db.run('DELETE FROM runs WHERE chat_id = ?', chat.id);
      db.run('DELETE FROM chats WHERE id = ?', chat.id);
    });
  };
  r.delete('/v1/chats/:id', (c) => { deleteChat(getChat(c.params.id, c.user)); });
  r.get('/v1/chats/:id/messages', (c) => {
    const chat = getChat(c.params.id, c.user);
    const limit = int(c.query.limit, 50, 1, 200);
    const before = c.query.before_seq ? Number(c.query.before_seq) : Number.MAX_SAFE_INTEGER;
    const rows = db.all('SELECT * FROM messages WHERE chat_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?', chat.id, before, limit + 1);
    const page = rows.slice(0, limit).reverse();
    const msgs = runs.publicMessages(page);
    return { messages: msgs.map((m, i) => ({ ...m, seq: page[i].seq })), has_more: rows.length > limit, next_before_seq: page.length ? page[0].seq : null };
  });

  // ---------- sending & streaming ----------
  function pipeRun(c, runId, after, sse, preface) {
    let sub = null; let closed = false;
    const finish = () => { if (closed) return; closed = true; sub?.unsubscribe(); sse.end(); };
    const onEvent = (ev) => { sse.send(ev); if (isTerminal(ev.type)) finish(); };
    if (preface) sse.send(preface);
    sub = runs.subscribe(runId, c.user.id, after, onEvent);
    if (closed) return;
    if (!sub.live) return finish();
    c.res.on('close', () => { closed = true; sub.unsubscribe(); });
  }
  const wantsSSE = (c) => String(c.req.headers.accept ?? '').includes('text/event-stream') || c.body?.stream === true;
  r.post('/v1/chats/:id/messages', (c) => {
    limiter.check(`send:${c.user.id}`, 60, 60_000);
    const chat = getChat(c.params.id, c.user); const b = c.body;
    const ids = b.attachment_ids ?? [];
    if (!Array.isArray(ids) || ids.length > 20) throw err(400, 'invalid_request', 'attachment_ids must be an array of at most 20 ids');
    const result = runs.sendMessage({ user: c.user, chat, text: b.text === undefined ? '' : str(b.text, 'text', 200000), attachmentIds: ids,
      clientId: b.client_message_id ? str(b.client_message_id, 'client_message_id', 100) : null, params: runParams(b) });
    if (!wantsSSE(c)) return new Reply(202, result);
    const sse = openSSE(c.res);
    if (!result.run) return sse.end();
    pipeRun(c, result.run.id, 0, sse, { seq: 0, type: 'message.created', data: result });
  });
  r.post('/v1/chats/:id/regenerate', (c) => {
    limiter.check(`send:${c.user.id}`, 60, 60_000);
    const chat = getChat(c.params.id, c.user);
    const result = runs.regenerate({ user: c.user, chat, params: runParams(c.body), editText: c.body?.edit_text === undefined ? null : str(c.body.edit_text, 'edit_text', 200000) });
    if (!wantsSSE(c)) return new Reply(202, result);
    pipeRun(c, result.run.id, 0, openSSE(c.res), { seq: 0, type: 'message.created', data: result });
  });
  r.get('/v1/runs/:id', (c) => runs.publicRun(runs.getRun(c.params.id, c.user.id)));
  // Waits (up to ~30 s) for the work that follows a reply, such as learning new memories, and reports what changed.
  r.get('/v1/runs/:id/after', async (c) => {
    runs.getRun(c.params.id, c.user.id);
    const p = runs.post.get(c.params.id);
    if (!p) return { done: true };
    const wait = Math.min(Math.max(Number(c.query.wait) || 25000, 0), 30000);
    const r2 = await Promise.race([p, new Promise((res) => setTimeout(() => res(null), wait).unref())]);
    return r2 === null ? { done: false } : { done: true, ...r2 };
  });
  r.get('/v1/runs/:id/events', (c) => {
    const after = int(c.query.after ?? c.req.headers['last-event-id'], 0, 0, 1e12);
    runs.getRun(c.params.id, c.user.id);
    pipeRun(c, c.params.id, after, openSSE(c.res));
  });
  r.post('/v1/runs/:id/cancel', (c) => { runs.cancel(c.params.id, c.user.id); return runs.publicRun(runs.getRun(c.params.id, c.user.id)); });
  r.post('/v1/runs/:id/approval', async (c) => {
    if (!c.body.request_id || !c.body.choice) throw err(400, 'invalid_request', 'request_id and choice are required');
    await runs.approve(c.params.id, c.user, c.body);
    return { ok: true };
  });

  r.get('/v1/search', (c) => {
    const q = String(c.query.q ?? '').trim();
    if (q.length < 2) throw err(400, 'invalid_request', 'q must be at least 2 characters');
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    const chats = db.all("SELECT * FROM chats WHERE user_id = ? AND title LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT 20", c.user.id, like).map(chatPub);
    const messages = db.all(`SELECT m.id, m.chat_id, m.role, m.text, c.title FROM messages m JOIN chats c ON c.id = m.chat_id
      WHERE m.user_id = ? AND m.status != 'streaming' AND m.text LIKE ? ESCAPE '\\' ORDER BY m.seq DESC LIMIT 30`, c.user.id, like).map((m) => {
      const i = Math.max(0, m.text.toLowerCase().indexOf(q.toLowerCase()));
      return { message_id: m.id, chat_id: m.chat_id, chat_title: m.title, role: m.role, snippet: m.text.slice(Math.max(0, i - 60), i + q.length + 60) };
    });
    return { chats, messages };
  });

  // ---------- attachments ----------
  r.post('/v1/attachments', async (c) => {
    limiter.check(`upload:${c.user.id}`, 120, 60_000);
    const filename = c.query.filename ?? c.req.headers['x-filename'] ?? 'upload';
    const a = await media.save(c.req, c.user, { filename: decodeURIComponent(String(filename)), mime: c.req.headers['content-type'] });
    return created(media.publicAttachment(a));
  }, { raw: true });
  // Everything you have attached to chats, newest first (the Gallery, and "files in this chat").
  // ?chat_id=  only that chat   ?type=media|photo|video|file   ?before=<ISO time> for the next page   ?limit= (default 60)
  r.get('/v1/attachments', (c) => {
    const limit = int(c.query.limit, 60, 1, 200);
    const where = ['a.user_id = ?', 'a.message_id IS NOT NULL']; const args = [c.user.id];
    if (c.query.chat_id) { where.push('m.chat_id = ?'); args.push(String(c.query.chat_id)); }
    const type = String(c.query.type ?? '');
    if (type === 'photo') where.push("a.kind = 'image'");
    else if (type === 'video') where.push("a.kind = 'video'");
    else if (type === 'media') where.push("a.kind IN ('image', 'video')");
    else if (type === 'file') where.push("a.kind NOT IN ('image', 'video')");
    if (c.query.before) { const t = Date.parse(String(c.query.before)); if (!Number.isNaN(t)) { where.push('a.created_at < ?'); args.push(t); } }
    const rows = db.all(`SELECT a.*, m.chat_id AS chat_id, ch.title AS chat_title
      FROM attachments a JOIN messages m ON m.id = a.message_id JOIN chats ch ON ch.id = m.chat_id
      WHERE ${where.join(' AND ')} ORDER BY a.created_at DESC LIMIT ?`, ...args, limit + 1);
    return {
      attachments: rows.slice(0, limit).map((a) => ({ ...media.publicAttachment(a), chat_id: a.chat_id, chat_title: a.chat_title || null })),
      has_more: rows.length > limit,
    };
  });
  r.get('/v1/attachments/:id', (c) => media.publicAttachment(media.get(c.params.id, c.user.id)));
  r.put('/v1/attachments/:id/extracted', (c) => {
    const a = media.get(c.params.id, c.user.id);
    db.run('UPDATE attachments SET extracted_text = ? WHERE id = ?', str(c.body.text, 'text', 2_000_000), a.id);
    return media.publicAttachment(media.get(a.id, c.user.id));
  });
  r.delete('/v1/attachments/:id', (c) => {
    const a = media.get(c.params.id, c.user.id);
    media.removeFiles(a);
    db.run('DELETE FROM attachments WHERE id = ?', a.id);
  });
  const serveFile = (c, file, mime, filename, { extra = {}, download = false } = {}) => {
    if (!file || !fs.existsSync(file)) throw err(404, 'not_found', 'File is no longer on disk');
    const size = fs.statSync(file).size;
    let start = 0; let end = size - 1; let status = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(c.req.headers.range ?? '');
    const headers = { 'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(filename)}`, 'Cache-Control': 'private, max-age=3600', ...extra };
    if (m && (m[1] || m[2])) {
      if (m[1] === '') start = Math.max(0, size - Number(m[2])); else { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); }
      if (start > end || start >= size) { c.res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return c.res.end(); }
      status = 206; headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    }
    headers['Content-Length'] = end - start + 1;
    c.res.writeHead(status, headers);
    fs.createReadStream(file, { start, end }).pipe(c.res);
  };
  r.get('/v1/attachments/:id/content', (c) => { const a = media.get(c.params.id, c.user.id); serveFile(c, a.path, a.mime, a.filename); });
  r.get('/v1/attachments/:id/thumbnail', (c) => { const a = media.get(c.params.id, c.user.id); serveFile(c, a.thumb_path, 'image/jpeg', 'thumbnail.jpg'); });

  // ---------- models ----------
  r.get('/v1/models', () => ({
    models: registry.listPublicModels().map((m) => ({ id: m.id, name: m.display_name, tier: m.tier, capabilities: m.capabilities, status: m.status, server_name: m.server_name, loaded: m.loaded, context_length: m.context_length, max_context_length: m.max_context_length })),
    tiers: TIERS,
    picks: { fast: settings.get('model_fast') || null, smart: settings.get('model_smart') || null },
  }));

  // ---------- agents ----------
  r.get('/v1/agents', (c) => ({ agents: db.all('SELECT * FROM agents WHERE user_id = ? ORDER BY name', c.user.id).map(agentPub) }));
  r.post('/v1/agents', (c) => {
    const b = c.body;
    const name = str(b.name ?? '', 'name', 80).trim();
    if (!name) throw err(400, 'invalid_request', 'name is required');
    if (b.tier !== undefined && b.tier !== null && !TIERS.includes(b.tier)) throw err(400, 'invalid_request', `tier must be one of ${TIERS.join(', ')}`);
    const id = newId('agt');
    // New agents are Hecate's own (a folder on the gateway). Hermes-backed agents are only made when asked for.
    const kind = b.kind === 'hermes' || b.hermes_profile || b.hermes_api_key ? 'hermes' : 'native';
    db.run('INSERT INTO agents(id, user_id, name, description, persona, tier, model_id, tools, hermes_profile, hermes_api_key_enc, enabled, kind, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id, c.user.id, name, b.description ? str(b.description, 'description', 2000) : null, b.persona ?? null, b.tier ?? null, b.model_id ?? null, JSON.stringify(b.tools ?? []),
      kind === 'hermes' ? (b.hermes_profile ? str(b.hermes_profile, 'hermes_profile', 80) : `${c.user.id.slice(-6)}--${slugify(name)}`) : null,
      kind === 'hermes' ? app.secrets.seal(b.hermes_api_key) : null, 1, kind, now(), now());
    if (kind === 'native') native.create(db.get('SELECT * FROM agents WHERE id = ?', id));
    return created(agentPub(db.get('SELECT * FROM agents WHERE id = ?', id)));
  });
  const getAgent = (id, user) => {
    const a = db.get('SELECT * FROM agents WHERE id = ?', id);
    if (!a || a.user_id !== user.id) throw err(404, 'not_found', 'Agent not found');
    return a;
  };
  r.get('/v1/agents/:id', (c) => agentPub(getAgent(c.params.id, c.user)));
  r.patch('/v1/agents/:id', (c) => {
    const a = getAgent(c.params.id, c.user); const b = c.body;
    if (b.tier && !TIERS.includes(b.tier)) throw err(400, 'invalid_request', `tier must be one of ${TIERS.join(', ')}`);
    db.run('UPDATE agents SET name=?, description=?, persona=?, tier=?, model_id=?, tools=?, hermes_profile=?, hermes_api_key_enc=?, enabled=?, updated_at=? WHERE id=?',
      'name' in b ? str(b.name, 'name', 80) : a.name, 'description' in b ? b.description : a.description, 'persona' in b ? b.persona : a.persona,
      'tier' in b ? b.tier : a.tier, 'model_id' in b ? b.model_id : a.model_id, 'tools' in b ? JSON.stringify(b.tools) : a.tools,
      'hermes_profile' in b ? str(b.hermes_profile, 'hermes_profile', 80) : a.hermes_profile,
      'hermes_api_key' in b ? app.secrets.seal(b.hermes_api_key) : a.hermes_api_key_enc, 'enabled' in b ? Boolean(b.enabled) : a.enabled, now(), a.id);
    return agentPub(db.get('SELECT * FROM agents WHERE id = ?', a.id));
  });
  r.delete('/v1/agents/:id', (c) => {
    const a = getAgent(c.params.id, c.user);
    if (a.kind === 'native') {
      for (const chat of db.all('SELECT * FROM chats WHERE agent_id = ?', a.id)) deleteChat(chat);
      native.fs.destroy(a.id);
    }
    db.run('DELETE FROM agents WHERE id = ?', a.id);
  });
  r.get('/v1/agents/:id/status', async (c) => { const a = getAgent(c.params.id, c.user); return a.kind === 'native' ? { ok: true, kind: 'native' } : hermes.status(a); });

  // ---------- native agents: settings, skills, and the agent's folder (the file manager) ----------
  const nativeAgent = (c) => {
    const a = getAgent(c.params.id, c.user);
    if (a.kind !== 'native') throw err(400, 'not_native', 'This agent is not a Hecate agent, so it has no folder');
    native.fs.ensure(a.id);
    return a;
  };
  const wantPath = (c, required = true) => {
    const p = c.query.path ?? '';
    if (required && !native.fs.clean(p)) throw err(400, 'invalid_request', 'path is required');
    return p;
  };
  r.get('/v1/agents/:id/settings', (c) => native.settings(nativeAgent(c).id));
  r.put('/v1/agents/:id/settings', (c) => { const a = nativeAgent(c); native.saveSettings(a.id, c.body); return native.settings(a.id); });
  r.get('/v1/agents/:id/skills', (c) => ({ skills: native.skills(nativeAgent(c).id) }));
  r.get('/v1/agents/:id/files', (c) => {
    const a = nativeAgent(c); const p = native.fs.clean(c.query.path ?? '');
    const here = p ? native.fs.stat(a.id, p) : { name: '', path: '', type: 'dir' };
    if (here.type !== 'dir') return { path: p, type: 'file', entry: here, entries: [] };
    return { path: p, type: 'dir', entries: native.fs.list(a.id, p) };
  });
  r.get('/v1/agents/:id/file', (c) => {
    const a = nativeAgent(c); const p = wantPath(c);
    const e = native.fs.stat(a.id, p);
    if (e.type !== 'file') throw err(400, 'not_a_file', 'That is a folder, not a file');
    const ext = e.name.split('.').pop().toLowerCase();
    const mime = MIME_BY_EXT[ext] ?? (/^(md|markdown|txt|log|csv|json|ya?ml|toml|py|js|ts|swift|sh|html?|css)$/.test(ext) ? 'text/plain' : 'application/octet-stream');
    serveFile(c, native.fs.resolve(a.id, p).abs, /^text\/|json|xml/.test(mime) ? `${mime}; charset=utf-8` : mime, e.name, { extra: { 'X-Hecate-Version': e.version, 'Cache-Control': 'no-store' }, download: c.query.download === '1' });
  });
  r.put('/v1/agents/:id/file', async (c) => {
    const a = nativeAgent(c); const p = wantPath(c);
    const buf = native.checkWrite(p, await readBody(c.req, 100_000_000));
    const entry = native.fs.write(a.id, p, buf, { ifVersion: c.req.headers['if-match'] || null });
    return entry;
  }, { raw: true });
  r.delete('/v1/agents/:id/file', (c) => { const a = nativeAgent(c); native.fs.remove(a.id, wantPath(c)); });
  r.post('/v1/agents/:id/files/mkdir', (c) => { const a = nativeAgent(c); return created(native.fs.mkdir(a.id, str(c.body.path ?? '', 'path', 1000))); });
  r.post('/v1/agents/:id/files/move', (c) => { const a = nativeAgent(c); return native.fs.move(a.id, str(c.body.from ?? '', 'from', 1000), str(c.body.to ?? '', 'to', 1000)); });
  r.get('/v1/agents/:id/files/zip', (c) => {
    const a = nativeAgent(c); const p = native.fs.clean(c.query.path ?? '');
    const files = p && native.fs.stat(a.id, p).type === 'file' ? [native.fs.stat(a.id, p)] : native.fs.walk(a.id, p);
    if (files.reduce((n, f) => n + f.size, 0) > 500_000_000) throw err(413, 'too_large', 'That folder is too large to download as one zip. Download parts of it.');
    const strip = p && files.length === 1 && files[0].path === p ? p.split('/').slice(0, -1).join('/') : p;
    const zip = makeZip(files.map((f) => ({ name: strip ? f.path.slice(strip.length + 1) : f.path, data: native.fs.read(a.id, f.path, { maxBytes: 500_000_000 }).buffer })));
    const name = `${(p.split('/').pop() || a.name).replace(/[^\w.-]+/g, '_')}.zip`;
    c.res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': zip.length, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` });
    c.res.end(zip);
  });

  // ---------- assistants (characters: a persona, an appearance, and a private memory) ----------
  const avatarFile = (id) => `${config.dataDir}/avatars/${id}`;
  const assistantPub = (a) => ({ id: a.id, name: a.name, rules: a.rules, persona: a.persona, appearance: a.appearance, read_main_memory: Boolean(a.read_main_memory), memory_every: a.memory_every ?? 8, image_skill_id: a.image_skill_id ?? null, has_avatar: Boolean(a.avatar_mime), avatar_version: a.avatar_updated_at ?? null, created_at: iso(a.created_at), updated_at: iso(a.updated_at) });
  const getAssistant = (id, user) => {
    const a = db.get('SELECT * FROM assistants WHERE id = ?', id);
    if (!a || a.user_id !== user.id) throw err(404, 'not_found', 'Assistant not found');
    return a;
  };
  r.get('/v1/assistants', (c) => ({ assistants: db.all('SELECT * FROM assistants WHERE user_id = ? ORDER BY name COLLATE NOCASE', c.user.id).map(assistantPub) }));
  r.post('/v1/assistants', (c) => {
    const b = c.body;
    const name = str(b.name ?? '', 'name', 80).trim();
    if (!name) throw err(400, 'invalid_request', 'name is required');
    const id = newId('ast');
    db.run('INSERT INTO assistants(id, user_id, name, rules, persona, appearance, read_main_memory, memory_every, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      id, c.user.id, name, str(b.rules ?? '', 'rules', 30000), str(b.persona ?? '', 'persona', 30000), str(b.appearance ?? '', 'appearance', 4000), b.read_main_memory === false ? 0 : 1, int(b.memory_every, 8, 0, 50), now(), now());
    return created(assistantPub(db.get('SELECT * FROM assistants WHERE id = ?', id)));
  });
  r.get('/v1/assistants/:id', (c) => assistantPub(getAssistant(c.params.id, c.user)));
  r.patch('/v1/assistants/:id', (c) => {
    const a = getAssistant(c.params.id, c.user); const b = c.body;
    const name = 'name' in b ? str(b.name, 'name', 80).trim() : a.name;
    if (!name) throw err(400, 'invalid_request', 'name is required');
    db.run('UPDATE assistants SET name=?, rules=?, persona=?, appearance=?, read_main_memory=?, memory_every=?, updated_at=? WHERE id=?', name,
      'rules' in b ? str(b.rules ?? '', 'rules', 30000) : a.rules,
      'persona' in b ? str(b.persona ?? '', 'persona', 30000) : a.persona, 'appearance' in b ? str(b.appearance ?? '', 'appearance', 4000) : a.appearance,
      'read_main_memory' in b ? Boolean(b.read_main_memory) : a.read_main_memory,
      'memory_every' in b ? int(b.memory_every, 8, 0, 50) : a.memory_every, now(), a.id);
    if ('image_skill_id' in b) {
      const sid = b.image_skill_id || null;
      if (sid && !db.get('SELECT id FROM image_skills WHERE id = ? AND assistant_id = ?', sid, a.id)) throw err(400, 'invalid_request', 'That skill does not belong to this assistant');
      db.run('UPDATE assistants SET image_skill_id = ? WHERE id = ?', sid, a.id);
    }
    return assistantPub(db.get('SELECT * FROM assistants WHERE id = ?', a.id));
  });
  // ---------- photo-style skills of an assistant: markdown the picture-prompt writer follows ----------
  const skillPub = (s, full = false) => ({ id: s.id, name: s.name, description: s.description, enabled: Boolean(s.enabled), replaces_guide: Boolean(s.replaces_guide), size: s.body.length, ...(full ? { body: s.body } : {}), updated_at: iso(s.updated_at) });
  const getSkill = (c) => {
    const a = getAssistant(c.params.id, c.user);
    const s = db.get('SELECT * FROM image_skills WHERE id = ? AND assistant_id = ?', c.params.sid, a.id);
    if (!s) throw err(404, 'not_found', 'No such skill');
    return s;
  };
  const addSkill = (a, user, { name, description, body, replaces_guide }) => {
    if (db.get('SELECT COUNT(*) AS n FROM image_skills WHERE assistant_id = ?', a.id).n >= 30) throw err(400, 'too_many', 'An assistant can have up to 30 skills');
    const nm = str(name ?? '', 'name', 80).trim();
    if (!nm) throw err(400, 'invalid_request', 'name is required');
    const id = newId('skl');
    db.run('INSERT INTO image_skills(id, user_id, assistant_id, name, description, body, enabled, replaces_guide, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      id, user.id, a.id, nm, str(description ?? '', 'description', 600), str(body ?? '', 'body', 20000), 1, replaces_guide ? 1 : 0, now(), now());
    return db.get('SELECT * FROM image_skills WHERE id = ?', id);
  };
  r.get('/v1/assistants/:id/skills', (c) => ({ skills: db.all('SELECT * FROM image_skills WHERE assistant_id = ? ORDER BY name COLLATE NOCASE', getAssistant(c.params.id, c.user).id).map((s) => skillPub(s)) }));
  r.post('/v1/assistants/:id/skills/starter', (c) => {
    const a = getAssistant(c.params.id, c.user);
    const have = new Set(db.all('SELECT name FROM image_skills WHERE assistant_id = ?', a.id).map((s) => s.name));
    for (const s of STARTER_SKILLS) if (!have.has(s.name)) addSkill(a, c.user, s);
    return { skills: db.all('SELECT * FROM image_skills WHERE assistant_id = ? ORDER BY name COLLATE NOCASE', a.id).map((s) => skillPub(s)) };
  });
  r.post('/v1/assistants/:id/skills', (c) => {
    const a = getAssistant(c.params.id, c.user); const b = c.body;
    let { name, description, body, replaces_guide } = b;
    // An uploaded markdown file: optional front matter (name, description) at the top, the rest is the skill.
    if (typeof b.markdown === 'string') {
      const m = parseFrontmatter(b.markdown);
      body = m.body.trim() || b.markdown;
      name = name || m.meta.name || String(b.filename ?? '').replace(/\.(md|markdown|txt)$/i, '') || (/^#\s+(.+)$/m.exec(body)?.[1] ?? '');
      description = description ?? m.meta.description ?? '';
      if (replaces_guide === undefined) replaces_guide = /^(true|yes|1)$/i.test(String(m.meta.replaces_guide ?? ''));
    }
    return created(skillPub(addSkill(a, c.user, { name, description, body, replaces_guide }), true));
  });
  r.get('/v1/assistants/:id/skills/:sid', (c) => skillPub(getSkill(c), true));
  r.patch('/v1/assistants/:id/skills/:sid', (c) => {
    const s = getSkill(c); const b = c.body;
    const nm = 'name' in b ? str(b.name, 'name', 80).trim() : s.name;
    if (!nm) throw err(400, 'invalid_request', 'name is required');
    db.run('UPDATE image_skills SET name=?, description=?, body=?, enabled=?, replaces_guide=?, updated_at=? WHERE id=?', nm,
      'description' in b ? str(b.description ?? '', 'description', 600) : s.description,
      'body' in b ? str(b.body ?? '', 'body', 20000) : s.body, 'enabled' in b ? Boolean(b.enabled) : s.enabled, 'replaces_guide' in b ? (b.replaces_guide ? 1 : 0) : s.replaces_guide, now(), s.id);
    return skillPub(db.get('SELECT * FROM image_skills WHERE id = ?', s.id), true);
  });
  r.delete('/v1/assistants/:id/skills/:sid', (c) => {
    const s = getSkill(c);
    db.tx(() => {
      db.run('UPDATE assistants SET image_skill_id = NULL WHERE id = ? AND image_skill_id = ?', s.assistant_id, s.id);
      db.run('DELETE FROM image_skills WHERE id = ?', s.id);
    });
  });
  r.delete('/v1/assistants/:id', (c) => {
    const a = getAssistant(c.params.id, c.user);
    for (const chat of db.all('SELECT * FROM chats WHERE assistant_id = ?', a.id)) deleteChat(chat);
    fs.rmSync(avatarFile(a.id), { force: true });
    db.tx(() => {
      db.run('DELETE FROM memories WHERE assistant_id = ?', a.id);
      db.run('DELETE FROM assistants WHERE id = ?', a.id);
    });
  });
  // The "Memory" button under a message: the person says this one is worth remembering.
  r.post('/v1/messages/:id/memory', async (c) => {
    const m = db.get('SELECT * FROM messages WHERE id = ?', c.params.id);
    if (!m || m.user_id !== c.user.id) throw err(404, 'not_found', 'Message not found');
    const chat = getChat(m.chat_id, c.user);
    if (chat.agent_id) throw err(400, 'invalid_request', 'Agents keep their own notes in their folder');
    if (!['user', 'assistant'].includes(m.role) || m.status !== 'complete' || !m.text.trim()) throw err(400, 'invalid_request', 'Only a finished message with text can be remembered');
    const asst = chat.assistant_id ? db.get('SELECT id, name FROM assistants WHERE id = ?', chat.assistant_id) : null;
    // Prefer the model that has been answering in this chat, so LM Studio does not have to swap models.
    const last = db.get('SELECT model_id FROM runs WHERE chat_id = ? AND model_id IS NOT NULL ORDER BY created_at DESC LIMIT 1', chat.id);
    const cand = registry.pick({ tier: 'fast', modelId: last?.model_id ?? undefined })[0] ?? null;
    const context = db.all("SELECT role, text FROM messages WHERE chat_id = ? AND seq <= ? AND role IN ('user','assistant') AND status = 'complete' ORDER BY seq DESC LIMIT 8", chat.id, m.seq).reverse()
      .map((x) => `${x.role === 'user' ? 'User' : (asst?.name ?? 'Assistant')}: ${truncate(x.text, 700)}`).join('\n');
    const saved = await memory.rememberMessage({ userId: c.user.id, chatId: chat.id, assistantId: asst?.id ?? null, assistantName: asst?.name ?? null, role: m.role, text: m.text, context, cand });
    return { memories: saved, scope: asst ? 'assistant' : 'main' };
  });
  r.put('/v1/assistants/:id/avatar', async (c) => {
    const a = getAssistant(c.params.id, c.user);
    const mime = String(c.req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (!['image/jpeg', 'image/png', 'image/webp', 'image/heic'].includes(mime)) throw err(400, 'invalid_request', 'The picture must be a JPEG, PNG, WebP or HEIC image');
    const buf = await readBody(c.req, 8_000_000);
    if (!buf.length) throw err(400, 'invalid_request', 'The picture is empty');
    fs.mkdirSync(`${config.dataDir}/avatars`, { recursive: true });
    fs.writeFileSync(avatarFile(a.id), buf);
    db.run('UPDATE assistants SET avatar_mime = ?, avatar_updated_at = ?, updated_at = ? WHERE id = ?', mime, now(), now(), a.id);
    return assistantPub(db.get('SELECT * FROM assistants WHERE id = ?', a.id));
  }, { raw: true });
  r.get('/v1/assistants/:id/avatar', (c) => { const a = getAssistant(c.params.id, c.user); if (!a.avatar_mime) throw err(404, 'not_found', 'No picture'); serveFile(c, avatarFile(a.id), a.avatar_mime, 'avatar'); });
  r.delete('/v1/assistants/:id/avatar', (c) => {
    const a = getAssistant(c.params.id, c.user);
    fs.rmSync(avatarFile(a.id), { force: true });
    db.run('UPDATE assistants SET avatar_mime = NULL, avatar_updated_at = NULL, updated_at = ? WHERE id = ?', now(), a.id);
  });
  r.get('/v1/assistants/:id/memories', (c) => { const a = getAssistant(c.params.id, c.user); return { memories: memory.list(c.user.id, { q: c.query.q, assistantId: a.id, limit: int(c.query.limit, 100, 1, 500), offset: int(c.query.offset, 0, 0, 1e9) }) }; });
  r.post('/v1/assistants/:id/memories', async (c) => {
    const a = getAssistant(c.params.id, c.user);
    const m = await memory.add(c.user.id, { text: str(c.body.text ?? '', 'text', 2000), source: 'manual', assistantId: a.id });
    if (!m) throw err(400, 'invalid_request', 'text is required');
    return created(m);
  });
  r.delete('/v1/assistants/:id/memories', (c) => {
    const a = getAssistant(c.params.id, c.user);
    if (c.query.confirm !== 'true') throw err(400, 'confirmation_required', 'Pass ?confirm=true to delete all of this assistant\'s memories');
    return { deleted: memory.clear(c.user.id, a.id) };
  });

  // ---------- memory ----------
  r.get('/v1/memories', (c) => ({ memories: memory.list(c.user.id, { q: c.query.q, limit: int(c.query.limit, 100, 1, 500), offset: int(c.query.offset, 0, 0, 1e9) }) }));
  r.post('/v1/memories', async (c) => {
    const m = await memory.add(c.user.id, { text: str(c.body.text ?? '', 'text', 2000), source: 'manual' });
    if (!m) throw err(400, 'invalid_request', 'text is required');
    return created(m);
  });
  r.patch('/v1/memories/:id', async (c) => {
    const m = await memory.update(c.user.id, c.params.id, str(c.body.text ?? '', 'text', 2000));
    if (!m) throw err(404, 'not_found', 'Memory not found');
    return m;
  });
  r.delete('/v1/memories/:id', (c) => { if (!memory.remove(c.user.id, c.params.id)) throw err(404, 'not_found', 'Memory not found'); });
  r.delete('/v1/memories', (c) => {
    if (c.query.confirm !== 'true') throw err(400, 'confirmation_required', 'Pass ?confirm=true to delete all memories');
    return { deleted: memory.clear(c.user.id) };
  });
}
