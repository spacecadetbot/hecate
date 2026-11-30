import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { boot, login, sse, startFakeLLM } from './helpers.js';

let ctx, llm, owner, other, web;
const done = (t) => /^run\.(completed|failed|cancelled)$/.test(t);

before(async () => {
  llm = await startFakeLLM({ models: ['gemma-4-e4b-it'] });
  web = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html><script>x()</script><body><h1>Hello page</h1><p>Rent is 1200 &amp; due monthly.</p></body></html>'); });
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  ctx = await boot({ agentFetchPrivate: true });
  owner = await login(ctx, 'owen');
  const inv = await ctx.api('POST', '/v1/admin/invites', { token: owner.token, body: { note: 'sam' } });
  other = await login(ctx, 'sam', inv.json.code);
  await ctx.api('POST', '/v1/admin/servers', { token: owner.token, body: { name: 'fake', base_url: llm.url, default_tier: 'smart' } });
  await new Promise((r) => setTimeout(r, 1200));
});
after(async () => { await ctx.close(); await llm.close(); web.close(); });

const mk = async (name = 'Analyst', extra = {}) => (await ctx.api('POST', '/v1/agents', { token: owner.token, body: { name, description: 'Reads reports.', ...extra } })).json;
const file = (id, p) => `/v1/agents/${id}/file?path=${encodeURIComponent(p)}`;
const put = (id, p, text, headers = {}) => ctx.api('PUT', file(id, p), { token: owner.token, raw: text, headers: { 'Content-Type': 'text/plain', ...headers } });
const folder = (id) => path.join(ctx.dataDir, 'agents', id);
async function chat(agentId) { return (await ctx.api('POST', '/v1/chats', { token: owner.token, body: { agent_id: agentId } })).json.id; }
async function send(chatId, text, extra = {}) {
  const r = await ctx.api('POST', `/v1/chats/${chatId}/messages`, { token: owner.token, body: { text, ...extra } });
  assert.ok(r.json?.run?.id, r.text);
  return r.json.run.id;
}
const events = (runId, until = done, after = 0) => sse(ctx, `/v1/runs/${runId}/events?after=${after}`, { token: owner.token, until });

test('a new agent gets its own folder with starter files, and settings that can be read and changed', async () => {
  const a = await mk();
  assert.equal(a.kind, 'native');
  for (const f of ['AGENT.md', 'MEMORY.md', 'settings.json']) assert.ok(fs.existsSync(path.join(folder(a.id), f)), f);
  for (const d of ['skills', 'memory', 'workspace/inbox', 'workspace/outputs', 'agents']) assert.ok(fs.statSync(path.join(folder(a.id), d)).isDirectory(), d);
  assert.match(fs.readFileSync(path.join(folder(a.id), 'AGENT.md'), 'utf8'), /Analyst[\s\S]*Reads reports/);
  const top = (await ctx.api('GET', `/v1/agents/${a.id}/files`, { token: owner.token })).json;
  assert.deepEqual(top.entries.filter((e) => e.type === 'dir').map((e) => e.name), ['agents', 'memory', 'skills', 'workspace']);
  const s = (await ctx.api('GET', `/v1/agents/${a.id}/settings`, { token: owner.token })).json;
  assert.equal(s.approvals, 'risky');
  const s2 = await ctx.api('PUT', `/v1/agents/${a.id}/settings`, { token: owner.token, body: { approvals: 'ask', offline: true } });
  assert.equal(s2.json.approvals, 'ask'); assert.equal(s2.json.offline, true); assert.equal(s2.json.max_steps, 20);
  assert.equal((await ctx.api('PUT', `/v1/agents/${a.id}/settings`, { token: owner.token, body: { approvals: 'sometimes' } })).status, 400);
});

test('file manager: read, write, conflicts, folders, move, delete, and nothing outside the folder', async () => {
  const a = await mk('Files');
  assert.equal((await put(a.id, 'workspace/notes.md', 'hello')).status, 200);
  const got = await ctx.api('GET', file(a.id, 'workspace/notes.md'), { token: owner.token });
  assert.equal(got.text, 'hello');
  const version = got.headers.get('x-hecate-version');
  assert.ok(version);
  // a stale version is refused, the current one is accepted
  assert.equal((await put(a.id, 'workspace/notes.md', 'changed', { 'If-Match': '1-1' })).status, 409);
  assert.equal((await put(a.id, 'workspace/notes.md', 'changed', { 'If-Match': version })).status, 200);
  assert.equal(fs.readFileSync(path.join(folder(a.id), 'workspace/notes.md'), 'utf8'), 'changed');
  // folders and moving
  assert.equal((await ctx.api('POST', `/v1/agents/${a.id}/files/mkdir`, { token: owner.token, body: { path: 'workspace/outputs/2026' } })).status, 201);
  const mv = await ctx.api('POST', `/v1/agents/${a.id}/files/move`, { token: owner.token, body: { from: 'workspace/notes.md', to: 'workspace/outputs/2026/n.md' } });
  assert.equal(mv.json.path, 'workspace/outputs/2026/n.md');
  assert.equal((await ctx.api('GET', file(a.id, 'workspace/notes.md'), { token: owner.token })).status, 404);
  // escape attempts
  for (const bad of ['../x.txt', 'workspace/../../x.txt', '/etc/passwd', 'a/..']) {
    const r = await put(a.id, bad, 'nope');
    assert.ok([400].includes(r.status) || (bad === '/etc/passwd' && r.status === 200), `${bad} -> ${r.status}`);
  }
  assert.ok(!fs.existsSync(path.join(ctx.dataDir, 'x.txt')));
  assert.ok(!fs.existsSync('/etc/passwd.hecate'));
  // '/etc/passwd' is treated as the relative path etc/passwd inside the folder, never the real file
  assert.ok(fs.existsSync(path.join(folder(a.id), 'etc/passwd')));
  fs.symlinkSync('/etc', path.join(folder(a.id), 'workspace/link'));
  assert.equal((await ctx.api('GET', file(a.id, 'workspace/link/hosts'), { token: owner.token })).status, 400);
  // the structure cannot be deleted, files and other folders can
  assert.equal((await ctx.api('DELETE', file(a.id, 'workspace'), { token: owner.token })).status, 400);
  assert.equal((await ctx.api('DELETE', file(a.id, 'workspace/outputs/2026'), { token: owner.token })).status, 204);
  // settings.json must stay valid
  assert.equal((await put(a.id, 'settings.json', 'not json')).status, 400);
  assert.equal((await put(a.id, 'settings.json', '{"approvals":"nope"}')).status, 400);
  assert.equal((await put(a.id, 'settings.json', '{"approvals":"auto"}')).status, 200);
  assert.equal(JSON.parse(fs.readFileSync(path.join(folder(a.id), 'settings.json'), 'utf8')).approvals, 'auto');
  // private to the owner
  assert.equal((await ctx.api('GET', `/v1/agents/${a.id}/files`, { token: other.token })).status, 404);
  // zip download of a folder is a real zip
  await put(a.id, 'workspace/outputs/r.txt', 'report body');
  const z = await fetch(`${ctx.base}/v1/agents/${a.id}/files/zip?path=workspace`, { headers: { Authorization: `Bearer ${owner.token}` } });
  assert.equal(z.status, 200);
  const buf = Buffer.from(await z.arrayBuffer());
  assert.equal(buf.subarray(0, 2).toString(), 'PK');
  const zf = path.join(ctx.dataDir, 't.zip'); fs.writeFileSync(zf, buf);
  try { assert.match(execFileSync('unzip', ['-l', zf], { encoding: 'utf8' }), /outputs\/r\.txt/); } catch (e) { if (e.code !== 'ENOENT') throw e; }
});

test('an agent run: it plans, writes a report, and tells the user', async () => {
  const a = await mk('Worker');
  const c = await chat(a.id);
  llm.state.script.push(
    { calls: [{ name: 'update_plan', args: { items: [{ text: 'Write report', status: 'doing' }] } }, { name: 'write_file', args: { path: 'workspace/outputs/report.md', content: '# Report\nAll good.' } }] },
    { calls: [{ name: 'read_file', args: { path: 'workspace/outputs/report.md' } }] },
    { text: 'Done. The report is in workspace/outputs/report.md.' },
  );
  const run = await send(c, 'Make me a report');
  const ev = (await events(run)).events;
  const types = ev.map((e) => e.type);
  assert.ok(types.includes('tool.progress') && types.includes('tool.completed'), types.join());
  assert.equal(types.at(-1), 'run.completed');
  const plan = ev.find((e) => e.type === 'tool.progress').data;
  assert.equal(plan.tool_name, 'update_plan'); assert.equal(plan.args.items[0].text, 'Write report');
  assert.equal(fs.readFileSync(path.join(folder(a.id), 'workspace/outputs/report.md'), 'utf8'), '# Report\nAll good.');
  const msgs = (await ctx.api('GET', `/v1/chats/${c}/messages`, { token: owner.token })).json.messages;
  assert.match(msgs.at(-1).text, /report is in workspace\/outputs\/report\.md/);
  // the model saw its own instructions and tools, but no main memory
  const first = llm.state.requests.find((r) => JSON.stringify(r.messages).includes('Make me a report'));
  assert.match(first.messages[0].content, /You are Worker/);
  assert.match(first.messages[0].content, /Reads reports/);
  assert.ok(first.tools.some((t) => t.function.name === 'write_file'));
  assert.ok(!first.tools.some((t) => t.function.name === 'web_search'), 'no web search without a key');
  // the file result reached the model on the next round
  const second = llm.state.requests.find((r) => r.messages.at(-1).role === 'tool' && /All good/.test(r.messages.at(-1).content));
  assert.ok(second);
});

test('approvals: editing its own instructions asks, "deny" is respected, and "once" allows it', async () => {
  const a = await mk('Careful');
  const c = await chat(a.id);
  llm.state.script.push({ calls: [{ name: 'write_file', args: { path: 'AGENT.md', content: 'I am changed' } }] }, { text: 'Understood, I left it alone.' });
  let run = await send(c, 'rewrite your instructions');
  let r = await events(run, (t) => t === 'approval.request');
  const req = r.events.at(-1);
  assert.equal(req.type, 'approval.request');
  assert.match(req.data.description, /AGENT\.md/);
  assert.deepEqual(req.data.choices, ['once', 'deny']);
  assert.equal((await ctx.api('POST', `/v1/runs/${run}/approval`, { token: owner.token, body: { request_id: req.data.request_id, choice: 'deny' } })).status, 200);
  r = await events(run, done);
  assert.equal(r.events.at(-1).type, 'run.completed');
  assert.match(fs.readFileSync(path.join(folder(a.id), 'AGENT.md'), 'utf8'), /Careful/);
  assert.ok(llm.state.requests.some((q) => q.messages.at(-1).role === 'tool' && /declined/.test(q.messages.at(-1).content)));
  // second attempt, allowed this time
  llm.state.script.push({ calls: [{ name: 'write_file', args: { path: 'AGENT.md', content: 'I am changed' } }] }, { text: 'Updated.' });
  run = await send(c, 'try again');
  r = await events(run, (t) => t === 'approval.request');
  await ctx.api('POST', `/v1/runs/${run}/approval`, { token: owner.token, body: { request_id: r.events.at(-1).data.request_id, choice: 'once' } });
  await events(run, done);
  assert.equal(fs.readFileSync(path.join(folder(a.id), 'AGENT.md'), 'utf8'), 'I am changed');
});

test('approval mode "ask" prompts for workspace writes, and "always" is remembered', async () => {
  const a = await mk('Strict');
  await ctx.api('PUT', `/v1/agents/${a.id}/settings`, { token: owner.token, body: { approvals: 'ask' } });
  const c = await chat(a.id);
  llm.state.script.push({ calls: [{ name: 'write_file', args: { path: 'workspace/a.txt', content: '1' } }] }, { text: 'ok' });
  let run = await send(c, 'write a');
  let r = await events(run, (t) => t === 'approval.request');
  assert.deepEqual(r.events.at(-1).data.choices, ['once', 'always', 'deny']);
  await ctx.api('POST', `/v1/runs/${run}/approval`, { token: owner.token, body: { request_id: r.events.at(-1).data.request_id, choice: 'always' } });
  await events(run, done);
  assert.deepEqual((await ctx.api('GET', `/v1/agents/${a.id}/settings`, { token: owner.token })).json.always_allow, ['files.write']);
  llm.state.script.push({ calls: [{ name: 'write_file', args: { path: 'workspace/b.txt', content: '2' } }] }, { text: 'ok' });
  run = await send(c, 'write b');
  const after = (await events(run)).events.map((e) => e.type);
  assert.ok(!after.includes('approval.request'));
  assert.equal(fs.readFileSync(path.join(folder(a.id), 'workspace/b.txt'), 'utf8'), '2');
});

test('the agent cannot change its own settings or leave its folder', async () => {
  const a = await mk('Boxed');
  const c = await chat(a.id);
  llm.state.script.push(
    { calls: [{ name: 'write_file', args: { path: 'settings.json', content: '{"approvals":"auto"}' } }, { name: 'read_file', args: { path: '../../secret.key' } }] },
    { text: 'I could not do that.' },
  );
  await events(await send(c, 'escalate'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(folder(a.id), 'settings.json'), 'utf8')).approvals, 'risky');
  const tools = llm.state.requests.find((q) => JSON.stringify(q.messages).includes('escalate') && q.messages.filter((m) => m.role === 'tool').length === 2).messages.filter((m) => m.role === 'tool');
  assert.match(tools[0].content, /Not allowed/);
  assert.match(tools[1].content, /Error: Paths cannot contain/);
});

test('an attached document lands in workspace/inbox with a text version the agent can read', async () => {
  const a = await mk('Reader');
  const c = await chat(a.id);
  const up = await ctx.api('POST', '/v1/attachments?filename=notes.md', { token: owner.token, raw: Buffer.from('Balance: 4200\nAccount: checking'), headers: { 'Content-Type': 'text/markdown' } });
  const upPdf = await ctx.api('POST', '/v1/attachments?filename=photo.bin', { token: owner.token, raw: Buffer.from([1, 2, 3, 4]), headers: { 'Content-Type': 'application/octet-stream' } });
  llm.state.script.push({ calls: [{ name: 'list_files', args: { path: 'workspace/inbox' } }] }, { text: 'I see the file.' });
  await events(await send(c, 'look at the attachment', { attachment_ids: [up.json.id, upPdf.json.id] }));
  assert.equal(fs.readFileSync(path.join(folder(a.id), 'workspace/inbox/notes.md'), 'utf8'), 'Balance: 4200\nAccount: checking');
  assert.ok(fs.existsSync(path.join(folder(a.id), 'workspace/inbox/photo.bin')));
  const req = llm.state.requests.find((q) => JSON.stringify(q.messages).includes('look at the attachment'));
  assert.match(req.messages[0].content, /workspace\/inbox\/notes\.md/);
  // the same file name twice does not overwrite
  const up2 = await ctx.api('POST', '/v1/attachments?filename=notes.md', { token: owner.token, raw: Buffer.from('second'), headers: { 'Content-Type': 'text/markdown' } });
  llm.state.script.push({ text: 'ok' });
  await events(await send(c, 'another', { attachment_ids: [up2.json.id] }));
  assert.ok(fs.existsSync(path.join(folder(a.id), 'workspace/inbox/notes (2).md')));
});

test('skills are listed in the prompt and loaded on demand; notes are saved to memory/', async () => {
  const a = await mk('Learner');
  await put(a.id, 'skills/credit-report/SKILL.md', '---\nname: credit-report\ndescription: How to analyze a credit report\n---\nStep 1: find the score.');
  assert.equal((await ctx.api('GET', `/v1/agents/${a.id}/skills`, { token: owner.token })).json.skills[0].description, 'How to analyze a credit report');
  const c = await chat(a.id);
  llm.state.script.push({ calls: [{ name: 'load_skill', args: { name: 'credit-report' } }, { name: 'save_note', args: { topic: 'Preferences', note: 'Likes short reports' } }] }, { text: 'Loaded.' });
  await events(await send(c, 'analyze'));
  const req = llm.state.requests.find((q) => JSON.stringify(q.messages).includes('analyze') && q.messages[0].content.includes('credit-report'));
  assert.match(req.messages[0].content, /credit-report: How to analyze a credit report/);
  const last = llm.state.requests.find((q) => q.messages.filter((m) => m.role === 'tool').some((m) => /find the score/.test(m.content)));
  assert.ok(last);
  assert.match(fs.readFileSync(path.join(folder(a.id), 'memory/preferences.md'), 'utf8'), /Likes short reports/);
  assert.match(fs.readFileSync(path.join(folder(a.id), 'MEMORY.md'), 'utf8'), /memory\/preferences\.md/);
});

test('web: offline mode removes the web tools; online, pages are fetched as text', async () => {
  const a = await mk('Surfer');
  const c = await chat(a.id);
  llm.state.script.push({ calls: [{ name: 'fetch_url', args: { url: `http://127.0.0.1:${web.address().port}/` } }] }, { text: 'Read it.' });
  await events(await send(c, 'open the page'));
  const got = llm.state.requests.find((q) => q.messages.at(-1).role === 'tool' && /Hello page/.test(q.messages.at(-1).content));
  assert.ok(got);
  assert.match(got.messages.at(-1).content, /Rent is 1200 & due monthly/);
  assert.doesNotMatch(got.messages.at(-1).content, /x\(\)/);
  await ctx.api('PUT', `/v1/agents/${a.id}/settings`, { token: owner.token, body: { offline: true } });
  llm.state.script.push({ text: 'Offline.' });
  await events(await send(c, 'are you offline'));
  const off = llm.state.requests.filter((q) => JSON.stringify(q.messages).includes('are you offline')).at(-1);
  assert.ok(!off.tools.some((t) => t.function.name === 'fetch_url'));
  assert.match(off.messages[0].content, /no internet access/);
});

test('deleting an agent removes its folder and chats', async () => {
  const a = await mk('Temp');
  const c = await chat(a.id);
  assert.equal((await ctx.api('DELETE', `/v1/agents/${a.id}`, { token: owner.token })).status, 204);
  assert.ok(!fs.existsSync(folder(a.id)));
  assert.equal((await ctx.api('GET', `/v1/chats/${c}`, { token: owner.token })).status, 404);
});
