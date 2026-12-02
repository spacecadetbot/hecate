import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { boot, login, sse, startFakeLLM, startFakeDrawThings } from './helpers.js';

let ctx, llm, dt, owner, other;

before(async () => {
  dt = await startFakeDrawThings();
  llm = await startFakeLLM({ models: ['gemma-4-e4b-it'] });
  ctx = await boot();
  owner = await login(ctx, 'owen');
  const inv = await ctx.api('POST', '/v1/admin/invites', { token: owner.token, body: { note: 'sam' } });
  other = await login(ctx, 'sam', inv.json.code);
  await ctx.api('POST', '/v1/admin/servers', { token: owner.token, body: { name: 'fake', base_url: llm.url, default_tier: 'fast' } });
  await ctx.api('PUT', '/v1/admin/image', { token: owner.token, body: { url: dt.url, enabled: true } });
  await new Promise((r) => setTimeout(r, 1200));
});
after(async () => { await ctx.close(); await llm.close(); await dt.close(); });

const sys = (body) => body.messages[0].content;

test('assistants: create, list, edit, and stay private to their owner', async () => {
  const made = await ctx.api('POST', '/v1/assistants', { token: owner.token, body: { name: 'Bailey', persona: 'You are warm and dry-witted.', appearance: '5 foot tall, blonde hair, green eyes' } });
  assert.equal(made.status, 201);
  assert.equal((await ctx.api('POST', '/v1/assistants', { token: owner.token, body: { name: ' ' } })).status, 400);
  const id = made.json.id;
  assert.equal((await ctx.api('GET', '/v1/assistants', { token: owner.token })).json.assistants.length, 1);
  assert.equal((await ctx.api('GET', `/v1/assistants/${id}`, { token: other.token })).status, 404);
  const edited = await ctx.api('PATCH', `/v1/assistants/${id}`, { token: owner.token, body: { persona: 'You are warm, dry-witted and curious.' } });
  assert.equal(edited.json.name, 'Bailey');
  assert.match(edited.json.persona, /curious/);
  assert.equal((await ctx.api('POST', '/v1/chats', { token: other.token, body: { assistant_id: id } })).status, 404);
});

test('an assistant chat uses its persona and only its own memory', async () => {
  await ctx.api('POST', '/v1/memories', { token: owner.token, body: { text: 'Owen drinks tea' } });
  const a = (await ctx.api('POST', '/v1/assistants', { token: owner.token, body: { name: 'Nova', rules: 'Never swear. Keep replies under 3 sentences.', persona: 'You are a space pilot.', appearance: 'silver hair', read_main_memory: false } })).json;
  assert.equal(a.read_main_memory, false);
  await ctx.api('POST', `/v1/assistants/${a.id}/memories`, { token: owner.token, body: { text: 'Owen flew with Nova once' } });
  const chat = (await ctx.api('POST', '/v1/chats', { token: owner.token, body: { assistant_id: a.id } })).json;
  assert.equal(chat.assistant_id, a.id);
  await sse(ctx, `/v1/chats/${chat.id}/messages`, { token: owner.token, method: 'POST', body: { text: 'hello there', stream: true } });
  const req = llm.state.requests.filter((b) => sys(b).includes('You are Nova')).at(-1);
  assert.ok(req, 'persona reached the model');
  assert.match(sys(req), /space pilot/);
  assert.match(sys(req), /Your rules[\s\S]*Never swear/);
  assert.ok(sys(req).indexOf('Never swear') < sys(req).indexOf('space pilot'), 'rules come before personality');
  assert.match(sys(req), /silver hair/);
  assert.match(sys(req), /Owen flew with Nova once/);
  assert.doesNotMatch(sys(req), /Owen drinks tea/);
  // a plain chat never sees the assistant's memory
  const plain = (await ctx.api('POST', '/v1/chats', { token: owner.token, body: {} })).json;
  await sse(ctx, `/v1/chats/${plain.id}/messages`, { token: owner.token, method: 'POST', body: { text: 'plain hello', stream: true } });
  const pr = llm.state.requests.filter((b) => !sys(b).includes('You are Nova') && JSON.stringify(b.messages).includes('plain hello')).at(-1);
  assert.match(sys(pr), /Owen drinks tea/);
  assert.doesNotMatch(sys(pr), /flew with Nova/);
  // lists are separate
  assert.equal((await ctx.api('GET', '/v1/memories', { token: owner.token })).json.memories.some((m) => /Nova/.test(m.text)), false);
  assert.equal((await ctx.api('GET', `/v1/assistants/${a.id}/memories`, { token: owner.token })).json.memories.length, 1);
  // assistant chats stay out of the normal list
  const normal = (await ctx.api('GET', '/v1/chats', { token: owner.token })).json.chats;
  assert.ok(!normal.some((x) => x.id === chat.id));
  const mine = (await ctx.api('GET', `/v1/chats?assistant_id=${a.id}`, { token: owner.token })).json.chats;
  assert.deepEqual(mine.map((x) => x.id), [chat.id]);
});

test('what an assistant learns goes into its own memory', async () => {
  const a = (await ctx.api('POST', '/v1/assistants', { token: owner.token, body: { name: 'Bailey2', persona: 'Friendly.' } })).json;
  const chat = (await ctx.api('POST', '/v1/chats', { token: owner.token, body: { assistant_id: a.id } })).json;
  await sse(ctx, `/v1/chats/${chat.id}/messages`, { token: owner.token, method: 'POST', body: { text: 'remember I have a dog named Rex', stream: true } });
  await new Promise((r) => setTimeout(r, 600));
  const own = (await ctx.api('GET', `/v1/assistants/${a.id}/memories`, { token: owner.token })).json.memories;
  assert.ok(own.some((m) => /Rex/.test(m.text)), JSON.stringify(own));
  const shared = (await ctx.api('GET', '/v1/memories?limit=500', { token: owner.token })).json.memories;
  assert.ok(!shared.some((m) => /Rex/.test(m.text)));
});

test('a picture of the assistant uses its appearance; other pictures do not', async () => {
  await ctx.api('PUT', '/v1/admin/image', { token: owner.token, body: { prompt_writer: false } });
  const a = (await ctx.api('POST', '/v1/assistants', { token: owner.token, body: { name: 'Mia', persona: 'Chatty.', appearance: '5 foot tall, blonde hair' } })).json;
  const chat = (await ctx.api('POST', '/v1/chats', { token: owner.token, body: { assistant_id: a.id } })).json;
  await sse(ctx, `/v1/chats/${chat.id}/messages`, { token: owner.token, method: 'POST', body: { text: 'DRAWSELF please', stream: true } });
  const sent = dt.state.requests.at(-1);
  assert.match(sent.prompt, /^5 foot tall, blonde hair\. wearing a black suit/);
  const tools = llm.state.requests.filter((b) => b.tools && sys(b).includes('You are Mia')).at(-1).tools;
  assert.ok(tools[0].function.parameters.properties.includes_self);
  await sse(ctx, `/v1/chats/${chat.id}/messages`, { token: owner.token, method: 'POST', body: { text: 'DRAWME a car', stream: true } });
  assert.doesNotMatch(dt.state.requests.at(-1).prompt, /blonde/);
});

test('deleting an assistant removes its chats and memory', async () => {
  const a = (await ctx.api('POST', '/v1/assistants', { token: owner.token, body: { name: 'Temp' } })).json;
  const chat = (await ctx.api('POST', '/v1/chats', { token: owner.token, body: { assistant_id: a.id } })).json;
  await ctx.api('POST', `/v1/assistants/${a.id}/memories`, { token: owner.token, body: { text: 'temp fact' } });
  assert.equal((await ctx.api('DELETE', `/v1/assistants/${a.id}/memories`, { token: owner.token })).status, 400);
  assert.equal((await ctx.api('DELETE', `/v1/assistants/${a.id}`, { token: owner.token })).status, 204);
  assert.equal((await ctx.api('GET', `/v1/chats/${chat.id}`, { token: owner.token })).status, 404);
  assert.equal((await ctx.api('GET', `/v1/assistants/${a.id}`, { token: owner.token })).status, 404);
});

test('an assistant can read your main memory but only writes to its own', async () => {
  const a = (await ctx.api('POST', '/v1/assistants', { token: owner.token, body: { name: 'Reader', persona: 'Kind.' } })).json;
  assert.equal(a.read_main_memory, true);
  await ctx.api('POST', '/v1/memories', { token: owner.token, body: { text: 'Owen lives in Wisconsin' } });
  const chat = (await ctx.api('POST', '/v1/chats', { token: owner.token, body: { assistant_id: a.id } })).json;
  await sse(ctx, `/v1/chats/${chat.id}/messages`, { token: owner.token, method: 'POST', body: { text: 'hi reader', stream: true } });
  const req = llm.state.requests.filter((b) => sys(b).includes('You are Reader')).at(-1);
  assert.match(sys(req), /Owen lives in Wisconsin/);
  await ctx.api('POST', `/v1/assistants/${a.id}/memories`, { token: owner.token, body: { text: 'private to Reader' } });
  assert.equal((await ctx.api('GET', '/v1/memories', { token: owner.token })).json.memories.some((m) => /private to Reader/.test(m.text)), false);
  const off = await ctx.api('PATCH', `/v1/assistants/${a.id}`, { token: owner.token, body: { read_main_memory: false } });
  assert.equal(off.json.read_main_memory, false);
});

test('an assistant has a picture that can be set, fetched and removed', async () => {
  const a = (await ctx.api('POST', '/v1/assistants', { token: owner.token, body: { name: 'Pic' } })).json;
  assert.equal(a.has_avatar, false);
  assert.equal((await ctx.api('GET', `/v1/assistants/${a.id}/avatar`, { token: owner.token })).status, 404);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const put = await fetch(ctx.base + `/v1/assistants/${a.id}/avatar`, { method: 'PUT', headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'image/png' }, body: png });
  assert.equal(put.status, 200);
  assert.equal((await put.json()).has_avatar, true);
  const got = await fetch(ctx.base + `/v1/assistants/${a.id}/avatar`, { headers: { Authorization: `Bearer ${owner.token}` } });
  assert.equal(got.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.from(await got.arrayBuffer()).length, png.length);
  const bad = await fetch(ctx.base + `/v1/assistants/${a.id}/avatar`, { method: 'PUT', headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'text/plain' }, body: 'x' });
  assert.equal(bad.status, 400);
  assert.equal((await ctx.api('DELETE', `/v1/assistants/${a.id}/avatar`, { token: owner.token })).status, 204);
  assert.equal((await ctx.api('GET', `/v1/assistants/${a.id}`, { token: owner.token })).json.has_avatar, false);
});

const writerCalls = () => llm.state.requests.filter((b) => sys(b).includes('private long-term memory') && !sys(b).includes('pressed "remember"'));
const say = (chatId, text, extra = {}) => sse(ctx, `/v1/chats/${chatId}/messages`, { token: owner.token, method: 'POST', body: { text, stream: true, ...extra } });
const settle = () => new Promise((r) => setTimeout(r, 400));

test('an assistant writes memories on its own schedule, not after every reply', async () => {
  const a = (await ctx.api('POST', '/v1/assistants', { token: owner.token, body: { name: 'Calm', persona: 'Friendly.', memory_every: 3 } })).json;
  assert.equal(a.memory_every, 3);
  assert.equal((await ctx.api('POST', '/v1/assistants', { token: owner.token, body: { name: 'Default' } })).json.memory_every, 8);
  assert.equal((await ctx.api('PATCH', `/v1/assistants/${a.id}`, { token: owner.token, body: { memory_every: 999 } })).json.memory_every, 50);
  await ctx.api('PATCH', `/v1/assistants/${a.id}`, { token: owner.token, body: { memory_every: 3 } });
  const chat = (await ctx.api('POST', '/v1/chats', { token: owner.token, body: { assistant_id: a.id } })).json;
  const before = writerCalls().length;
  await say(chat.id, 'one'); await say(chat.id, 'two'); await settle();
  assert.equal(writerCalls().length, before, 'nothing written after the first two replies, even though the assistant talks about itself');
  await say(chat.id, 'three'); await settle();
  assert.equal(writerCalls().length, before + 1, 'one recap after three messages');
  // saying "remember" is acted on right away
  await say(chat.id, 'please remember my birthday is in May'); await settle();
  assert.equal(writerCalls().length, before + 2);
});

test('memory frequency 0 means only when asked', async () => {
  const a = (await ctx.api('POST', '/v1/assistants', { token: owner.token, body: { name: 'Quiet', persona: 'Friendly.', memory_every: 0 } })).json;
  const chat = (await ctx.api('POST', '/v1/chats', { token: owner.token, body: { assistant_id: a.id } })).json;
  const before = writerCalls().length;
  for (const t of ['a', 'b', 'c', 'd', 'e']) await say(chat.id, t);
  await settle();
  assert.equal(writerCalls().length, before);
  await say(chat.id, 'forget my old address'); await settle();
  assert.equal(writerCalls().length, before + 1);
});

test('a photo is in what the memory writer sees at the next recap', async () => {
  const a = (await ctx.api('POST', '/v1/assistants', { token: owner.token, body: { name: 'Photo', persona: 'Friendly.', memory_every: 2 } })).json;
  const chat = (await ctx.api('POST', '/v1/chats', { token: owner.token, body: { assistant_id: a.id } })).json;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const up = await ctx.api('POST', '/v1/attachments?filename=lake.png', { token: owner.token, raw: png, headers: { 'Content-Type': 'image/png' } });
  assert.equal(up.status, 201);
  await say(chat.id, 'hi');
  await say(chat.id, 'look at this', { attachment_ids: [up.json.id] });
  await settle();
  const seen = writerCalls().filter((b) => JSON.stringify(b.messages).includes('lake.png'));
  assert.ok(seen.length >= 1, 'the memory writer was told about the photo');
  assert.match(JSON.stringify(seen.at(-1).messages), /The user shared a photo: lake\.png/);
});

test('the Memory button saves one message: into the assistant\'s own memory, or the main memory in a plain chat', async () => {
  const a = (await ctx.api('POST', '/v1/assistants', { token: owner.token, body: { name: 'Jim Fan', persona: 'Friendly.', memory_every: 0 } })).json;
  const chat = (await ctx.api('POST', '/v1/chats', { token: owner.token, body: { assistant_id: a.id } })).json;
  await say(chat.id, 'I have a dog named Jim');
  const msgs = (await ctx.api('GET', `/v1/chats/${chat.id}/messages`, { token: owner.token })).json.messages;
  const mine = msgs.find((m) => m.role === 'user'); const hers = msgs.find((m) => m.role === 'assistant');
  const r1 = await ctx.api('POST', `/v1/messages/${mine.id}/memory`, { token: owner.token });
  assert.equal(r1.status, 200); assert.equal(r1.json.scope, 'assistant');
  assert.equal(r1.json.memories[0].text, 'Owen has a dog named Rex');
  assert.equal((await ctx.api('GET', `/v1/assistants/${a.id}/memories`, { token: owner.token })).json.memories.length, 1);
  // the assistant's own message is remembered in the first person
  const r2 = await ctx.api('POST', `/v1/messages/${hers.id}/memory`, { token: owner.token });
  assert.equal(r2.status, 200);
  const writer = llm.state.requests.filter((b) => sys(b).includes('pressed "remember"')).at(-1);
  assert.match(sys(writer), /first person/);
  assert.match(JSON.stringify(writer.messages), /I have a dog named Jim/);
  // a plain chat goes to the main memory
  const plain = (await ctx.api('POST', '/v1/chats', { token: owner.token, body: {} })).json;
  await say(plain.id, 'I prefer short answers');
  const pm = (await ctx.api('GET', `/v1/chats/${plain.id}/messages`, { token: owner.token })).json.messages.find((m) => m.role === 'user');
  const r3 = await ctx.api('POST', `/v1/messages/${pm.id}/memory`, { token: owner.token });
  assert.equal(r3.json.scope, 'main');
  assert.ok((await ctx.api('GET', '/v1/memories', { token: owner.token })).json.memories.some((m) => m.text === 'Owen likes testing gateways'));
  // when the writer fails, pressing the button still saves the message itself
  llm.state.failAll = true;
  const r4 = await ctx.api('POST', `/v1/messages/${pm.id}/memory`, { token: owner.token });
  llm.state.failAll = false;
  assert.equal(r4.status, 200); assert.equal(r4.json.memories[0].text, 'I prefer short answers');
  // not somebody else's message
  assert.equal((await ctx.api('POST', `/v1/messages/${pm.id}/memory`, { token: other.token })).status, 404);
});
