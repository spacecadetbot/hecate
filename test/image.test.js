import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { stripToolJunk } from '../src/images.js';
import { boot, login, sse, types, startFakeLLM, startFakeDrawThings, startFakeComfy } from './helpers.js';

let ctx, llm, dt, comfy, owner;

before(async () => {
  dt = await startFakeDrawThings();
  comfy = await startFakeComfy();
  llm = await startFakeLLM({ models: ['gemma-4-e4b-it'] });
  ctx = await boot();
  owner = await login(ctx, 'owen');
  await ctx.api('POST', '/v1/admin/servers', { token: owner.token, body: { name: 'fake', base_url: llm.url, default_tier: 'fast' } });
  await new Promise((r) => setTimeout(r, 1200));
});
after(async () => { await ctx.close(); await llm.close(); await dt.close(); await comfy.close(); });

test('image generation starts off and needs an address that answers', async () => {
  const st = await ctx.api('GET', '/v1/admin/image', { token: owner.token });
  assert.equal(st.json.enabled, false);
  assert.equal((await ctx.api('PUT', '/v1/admin/image', { token: owner.token, body: { enabled: true } })).status, 400);
  const bad = await ctx.api('PUT', '/v1/admin/image', { token: owner.token, body: { url: 'http://127.0.0.1:1' } });
  assert.equal(bad.status, 502);
  assert.equal(bad.json.error.code, 'image_unreachable');
  const ok = await ctx.api('PUT', '/v1/admin/image', { token: owner.token, body: { url: dt.url + '/', enabled: true, width: 768, height: 512, steps: 8, negative_prompt: 'blurry', style: 'bright, well lit', prompt_writer: false } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.url, dt.url);
  assert.equal(ok.json.width, 768);
  assert.ok((await ctx.api('GET', '/v1/capabilities')).json.features.includes('image_generation'));
  assert.equal((await ctx.api('PUT', '/v1/admin/image', { token: owner.token, body: { width: 10 } })).status, 400);
});

test('the model can draw: the picture is saved on the reply', async () => {
  const c = (await ctx.api('POST', '/v1/chats', { token: owner.token, body: {} })).json.id;
  const r = await sse(ctx, `/v1/chats/${c}/messages`, { token: owner.token, method: 'POST', body: { text: 'DRAWME a car', stream: true } });
  const t = types(r.events);
  assert.ok(t.includes('tool.started') && t.includes('tool.completed'), `events: ${t.join(',')}`);
  assert.equal(r.events.at(-1).type, 'run.completed');
  const sent = dt.state.requests.at(-1);
  assert.equal(sent.prompt, 'a red lexus at night, neon, bright, well lit');
  assert.equal(sent.width, 768); assert.equal(sent.height, 512); assert.equal(sent.steps, 8); assert.equal(sent.negative_prompt, 'blurry');
  const msgs = (await ctx.api('GET', `/v1/chats/${c}/messages`, { token: owner.token })).json.messages;
  assert.equal(msgs[1].text, 'Here you go.');
  assert.equal(msgs[1].attachments.length, 1);
  const a = msgs[1].attachments[0];
  assert.equal(a.kind, 'image'); assert.equal(a.mime, 'image/png');
  const file = await ctx.api('GET', `/v1/attachments/${a.id}/content`, { token: owner.token });
  assert.equal(file.status, 200);
  const list = await ctx.api('GET', '/v1/attachments?type=photo', { token: owner.token });
  assert.ok(list.json.attachments.some((x) => x.id === a.id));
  // the model remembers what it drew on the next turn
  await sse(ctx, `/v1/chats/${c}/messages`, { token: owner.token, method: 'POST', body: { text: 'thanks', stream: true } });
  const last = llm.state.requests.filter((b) => !String(b.messages[0]?.content).startsWith('Write a title') && b.messages.some((m) => typeof m.content === 'string' && m.content.includes('thanks'))).at(-1);
  assert.match(last.messages[0].content, /already drawn earlier[\s\S]*red lexus/);
});

test('a failed drawing is explained, and image can be turned off for one message', async () => {
  const c = (await ctx.api('POST', '/v1/chats', { token: owner.token, body: {} })).json.id;
  dt.state.fail = true;
  const r = await sse(ctx, `/v1/chats/${c}/messages`, { token: owner.token, method: 'POST', body: { text: 'DRAWME again', stream: true } });
  assert.ok(types(r.events).includes('tool.failed'));
  assert.equal(r.events.at(-1).type, 'run.completed');
  const msgs = (await ctx.api('GET', `/v1/chats/${c}/messages`, { token: owner.token })).json.messages;
  assert.equal(msgs[1].text, 'Sorry, the picture failed.');
  assert.equal(msgs[1].attachments.length, 0);
  dt.state.fail = false;
  const n = dt.state.requests.length;
  const off = await sse(ctx, `/v1/chats/${c}/messages`, { token: owner.token, method: 'POST', body: { text: 'DRAWME no', stream: true, image: false } });
  assert.ok(!types(off.events).includes('tool.started'));
  assert.equal(dt.state.requests.length, n);
});

const WORKFLOW = {
  3: { class_type: 'KSampler', inputs: { seed: 5, steps: 20, positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0], model: ['4', 0] } },
  4: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'flux.safetensors' } },
  5: { class_type: 'EmptyLatentImage', inputs: { width: 832, height: 1216, batch_size: 1 } },
  6: { class_type: 'CLIPTextEncode', inputs: { text: 'placeholder text', clip: ['4', 1] } },
  7: { class_type: 'CLIPTextEncode', inputs: { text: 'ugly', clip: ['4', 1] } },
  9: { class_type: 'SaveImage', inputs: { filename_prefix: 'hecate', images: ['8', 0] } },
};

test('ComfyUI: a workflow is checked, saved, and used with the prompt filled in', async () => {
  const put = (body) => ctx.api('PUT', '/v1/admin/image', { token: owner.token, body });
  assert.equal((await put({ provider: 'nope' })).status, 400);
  const sw = await put({ provider: 'comfyui' });
  assert.equal(sw.json.provider, 'comfyui');
  assert.equal(sw.json.enabled, false, 'switching starts from off');
  assert.equal((await put({ enabled: true })).status, 400);
  const bad = await put({ workflow: JSON.stringify({ nodes: [], links: [] }) });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error.message, /API Format/);
  assert.equal((await put({ workflow: '{not json' })).status, 400);
  assert.equal((await put({ workflow: JSON.stringify({ 1: { class_type: 'Foo', inputs: {} } }) })).status, 400);
  const ok = await put({ workflow: JSON.stringify(WORKFLOW), url: comfy.url, enabled: true });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.workflow_set, true);
  assert.equal(ok.json.workflow_info.prompt_node, '6');
  assert.equal(ok.json.workflow_info.negative_node, '7');
  const c = (await ctx.api('POST', '/v1/chats', { token: owner.token, body: {} })).json.id;
  const r = await sse(ctx, `/v1/chats/${c}/messages`, { token: owner.token, method: 'POST', body: { text: 'DRAWME comfy', stream: true } });
  assert.equal(r.events.at(-1).type, 'run.completed');
  const sent = comfy.state.posted.at(-1);
  assert.match(sent['6'].inputs.text, /^a red lexus at night, neon/);
  assert.equal(sent['7'].inputs.text, 'blurry', 'the negative prompt from settings replaces the workflow one');
  assert.notEqual(sent['3'].inputs.seed, 5, 'a fresh seed each time');
  assert.equal(sent['5'].inputs.width, 832, 'the workflow decides the size');
  const msgs = (await ctx.api('GET', `/v1/chats/${c}/messages`, { token: owner.token })).json.messages;
  assert.equal(msgs[1].attachments.length, 1);
  assert.equal(msgs[1].attachments[0].mime, 'image/png');
});

test('ComfyUI: placeholders win, and a rejected workflow is explained', async () => {
  const wf = JSON.parse(JSON.stringify(WORKFLOW));
  wf['6'].inputs.text = 'masterpiece, {{prompt}}, sharp';
  const ok = await ctx.api('PUT', '/v1/admin/image', { token: owner.token, body: { workflow: JSON.stringify(wf), negative_prompt: '' } });
  assert.equal(ok.json.workflow_info.uses_placeholder, true);
  const c = (await ctx.api('POST', '/v1/chats', { token: owner.token, body: {} })).json.id;
  await sse(ctx, `/v1/chats/${c}/messages`, { token: owner.token, method: 'POST', body: { text: 'DRAWME again', stream: true } });
  assert.match(comfy.state.posted.at(-1)['6'].inputs.text, /^masterpiece, a red lexus at night, neon.*, sharp$/);
  comfy.state.fail = true;
  const r = await sse(ctx, `/v1/chats/${c}/messages`, { token: owner.token, method: 'POST', body: { text: 'DRAWME bad', stream: true } });
  assert.ok(types(r.events).includes('tool.failed'));
  const failed = r.events.find((e) => e.type === 'tool.failed');
  assert.match(failed.data.preview, /ckpt_name/);
  comfy.state.fail = false;
});

test('a clear request for a picture is drawn by the gateway, without relying on the model calling a tool', async () => {
  const c = (await ctx.api('POST', '/v1/chats', { token: owner.token, body: {} })).json.id;
  const r = await sse(ctx, `/v1/chats/${c}/messages`, { token: owner.token, method: 'POST', body: { text: 'send me a pic of a mountain at sunrise', stream: true } });
  assert.ok(types(r.events).includes('tool.completed'), types(r.events).join(','));
  let msgs = (await ctx.api('GET', `/v1/chats/${c}/messages`, { token: owner.token })).json.messages;
  assert.equal(msgs[1].attachments.length, 1);
  assert.ok(msgs[1].text.length > 0);
  // a how-to question is just answered
  await sse(ctx, `/v1/chats/${c}/messages`, { token: owner.token, method: 'POST', body: { text: 'how do I take a picture of the moon', stream: true } });
  msgs = (await ctx.api('GET', `/v1/chats/${c}/messages`, { token: owner.token })).json.messages;
  assert.equal(msgs[3].attachments.length, 0);
});

test('earlier pictures are not written into the history as text notes', async () => {
  const c = (await ctx.api('POST', '/v1/chats', { token: owner.token, body: {} })).json.id;
  await sse(ctx, `/v1/chats/${c}/messages`, { token: owner.token, method: 'POST', body: { text: 'DRAWME a car', stream: true } });
  await sse(ctx, `/v1/chats/${c}/messages`, { token: owner.token, method: 'POST', body: { text: 'nice, thanks', stream: true } });
  const last = llm.state.requests.filter((b) => JSON.stringify(b.messages.at(-1)).includes('nice, thanks')).at(-1);
  const flat = last.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
  assert.doesNotMatch(flat, /\[You drew/);
  assert.match(last.messages[0].content, /already drawn earlier[\s\S]*red lexus/);
});

test('tool-call leftovers are removed from replies', () => {
  const leaked = 'Here\'s the photo of me!\n```json\n{"action": "generate_image", "action_input": {"prompt": "a woman"}}\n```\n{"prompt": "blonde woman, 5 foot"}\nimage_001.png\nHope you like it.';
  assert.equal(stripToolJunk(leaked), "Here's the photo of me!\nHope you like it.");
  assert.equal(stripToolJunk('Just a normal reply.'), 'Just a normal reply.');
});

test('the prompt writer rewrites the idea using the guide, the assistant\'s look and its photo skills', async () => {
  const a = (await ctx.api('POST', '/v1/assistants', { token: owner.token, body: { name: 'Mia', persona: 'Chatty.', appearance: '5 foot tall, blonde hair' } })).json;
  // starter skills, upload of a markdown file, edit, and a missing name
  const starter = await ctx.api('POST', `/v1/assistants/${a.id}/skills/starter`, { token: owner.token });
  assert.equal(starter.json.skills.length, 3);
  assert.equal((await ctx.api('POST', `/v1/assistants/${a.id}/skills/starter`, { token: owner.token })).json.skills.length, 3);
  const up = await ctx.api('POST', `/v1/assistants/${a.id}/skills`, { token: owner.token, body: { filename: 'gym-photo.md', markdown: '---\ndescription: Gym mirror pics\n---\n# Gym\nBright gym lights.' } });
  assert.equal(up.status, 201);
  assert.equal(up.json.name, 'gym-photo');
  assert.equal(up.json.description, 'Gym mirror pics');
  assert.match(up.json.body, /Bright gym lights/);
  assert.equal((await ctx.api('POST', `/v1/assistants/${a.id}/skills`, { token: owner.token, body: { body: 'x' } })).status, 400);
  assert.equal((await ctx.api('PATCH', `/v1/assistants/${a.id}/skills/${up.json.id}`, { token: owner.token, body: { description: 'Gym pics' } })).json.description, 'Gym pics');

  await ctx.api('PUT', '/v1/admin/image', { token: owner.token, body: { provider: 'drawthings' } });
  await ctx.api('PUT', '/v1/admin/image', { token: owner.token, body: { url: dt.url, enabled: true, prompt_writer: true } });
  const chat = (await ctx.api('POST', '/v1/chats', { token: owner.token, body: { assistant_id: a.id } })).json;
  await sse(ctx, `/v1/chats/${chat.id}/messages`, { token: owner.token, method: 'POST', body: { text: 'DRAWSELF please', stream: true } });
  const sent = dt.state.requests.at(-1);
  assert.match(sent.prompt, /^A candid photo of a person standing in a cluttered kitchen/);
  assert.match(llm.state.writerSeen.system, /FLUX\.2/);
  assert.match(llm.state.writerSeen.system, /Front camera selfie|Mirror selfie|Selfie in bed|Gym/);
  assert.match(llm.state.writerSeen.user, /5 foot tall, blonde hair/);
  assert.match(llm.state.writerSeen.user, /black suit/);
  // the always-add text from settings is shown to the writer and is guaranteed to be in what is drawn
  assert.match(llm.state.writerSeen.user, /bright, well lit/);
  assert.match(sent.prompt, /bright/);
  assert.match(sent.prompt, /well lit/);

  // pick one skill for this assistant: the writer then gets exactly that one
  const mirror = starter.json.skills.find((s) => s.name === 'Mirror selfie');
  assert.equal((await ctx.api('PATCH', `/v1/assistants/${a.id}`, { token: owner.token, body: { image_skill_id: mirror.id } })).json.image_skill_id, mirror.id);
  await sse(ctx, `/v1/chats/${chat.id}/messages`, { token: owner.token, method: 'POST', body: { text: 'DRAWSELF again', stream: true } });
  assert.match(llm.state.writerSeen.system, /Mirror selfie \(rear camera\)/);
  assert.doesNotMatch(llm.state.writerSeen.system, /Selfie in bed/);
  assert.equal((await ctx.api('PATCH', `/v1/assistants/${a.id}`, { token: owner.token, body: { image_skill_id: 'skl_nope' } })).status, 400);
  // deleting the chosen skill clears the choice; nobody else can read the skills
  assert.equal((await ctx.api('DELETE', `/v1/assistants/${a.id}/skills/${mirror.id}`, { token: owner.token })).status, 204);
  assert.equal((await ctx.api('GET', `/v1/assistants/${a.id}`, { token: owner.token })).json.image_skill_id, null);
  const inv = await ctx.api('POST', '/v1/admin/invites', { token: owner.token, body: { note: 'sam' } });
  const other = await login(ctx, 'someone', inv.json.code);
  assert.equal((await ctx.api('GET', `/v1/assistants/${a.id}/skills`, { token: other.token })).status, 404);

  // the guide can be changed, and an unchanged copy of the default is stored as "built in"
  const st = (await ctx.api('GET', '/v1/admin/image', { token: owner.token })).json;
  assert.match(st.default_prompt_guide, /FLUX\.2/);
  await ctx.api('PUT', '/v1/admin/image', { token: owner.token, body: { prompt_guide: 'Write in French.' } });
  await sse(ctx, `/v1/chats/${chat.id}/messages`, { token: owner.token, method: 'POST', body: { text: 'DRAWME a car', stream: true } });
  assert.match(llm.state.writerSeen.system, /Write in French\./);
  assert.equal((await ctx.api('PUT', '/v1/admin/image', { token: owner.token, body: { prompt_guide: st.default_prompt_guide } })).json.prompt_guide, '');
});

test('if the prompt writer fails, the original idea is drawn', async () => {
  await ctx.api('PUT', '/v1/admin/image', { token: owner.token, body: { prompt_writer: true } });
  const chat = (await ctx.api('POST', '/v1/chats', { token: owner.token, body: {} })).json;
  llm.state.writerFail = true;
  await sse(ctx, `/v1/chats/${chat.id}/messages`, { token: owner.token, method: 'POST', body: { text: 'DRAWME a car', stream: true } });
  llm.state.writerFail = false;
  assert.match(dt.state.requests.at(-1).prompt, /a red lexus at night/);
});

test('Image Gen draws exactly what is typed; Enhance only rewrites the text with the rules', async () => {
  await ctx.api('PUT', '/v1/admin/image', { token: owner.token, body: { style: 'bright, well lit', negative_prompt: 'blurry' } });
  const rules = await ctx.api('GET', '/v1/imagegen/rules', { token: owner.token });
  assert.equal(rules.json.rules, '');
  assert.match(rules.json.default_rules, /FLUX\.2/);
  assert.equal((await ctx.api('PUT', '/v1/imagegen/rules', { token: owner.token, body: { rules: 'Always paint in watercolor.' } })).json.rules, 'Always paint in watercolor.');

  // Enhance: one model call with the rules, nothing drawn
  const before = dt.state.requests.length;
  assert.equal((await ctx.api('POST', '/v1/imagegen/enhance', { token: owner.token, body: { text: '  ' } })).status, 400);
  const en = await ctx.api('POST', '/v1/imagegen/enhance', { token: owner.token, body: { text: 'a corgi on a beach', tier: 'fast' } });
  assert.equal(en.status, 200);
  assert.match(en.json.prompt, /^A candid photo of a person/);
  assert.match(llm.state.writerSeen.system, /Always paint in watercolor\./);
  assert.equal(llm.state.writerSeen.user, 'a corgi on a beach');
  assert.equal(dt.state.requests.length, before);

  // Sending in an Image Gen chat draws the text as written, with no model call and without the settings extras
  const chat = (await ctx.api('POST', '/v1/chats', { token: owner.token, body: { kind: 'imagegen' } })).json;
  assert.equal(chat.kind, 'imagegen');
  assert.equal((await ctx.api('POST', '/v1/chats', { token: owner.token, body: { kind: 'imagegen', assistant_id: 'ast_x' } })).status, 404);
  llm.state.writerSeen = null;
  const ev = await sse(ctx, `/v1/chats/${chat.id}/messages`, { token: owner.token, method: 'POST', body: { text: 'exactly this prompt', stream: true } });
  assert.ok(types(ev.events).includes('run.completed'));
  assert.equal(dt.state.requests.length, before + 1);
  const sent = dt.state.requests.at(-1);
  assert.equal(sent.prompt, 'exactly this prompt');
  assert.equal(sent.negative_prompt, '');
  assert.equal(llm.state.writerSeen, null);
  const msgs = (await ctx.api('GET', `/v1/chats/${chat.id}/messages`, { token: owner.token })).json.messages;
  const reply = msgs.at(-1);
  assert.equal(reply.text, '');
  assert.equal(reply.attachments.length, 1);
  assert.deepEqual(reply.usage.images, ['exactly this prompt']);

  // they stay out of the normal chat list
  const normal = (await ctx.api('GET', '/v1/chats', { token: owner.token })).json.chats;
  assert.ok(!normal.some((c) => c.id === chat.id));
  const only = (await ctx.api('GET', '/v1/chats?kind=imagegen', { token: owner.token })).json.chats;
  assert.deepEqual(only.map((c) => c.id), [chat.id]);
  await ctx.api('PUT', '/v1/imagegen/rules', { token: owner.token, body: { rules: '' } });
});

test('a skill can replace the built-in guide, and a short "let me see" after she describes where she is draws a picture', async () => {
  await ctx.api('PUT', '/v1/admin/image', { token: owner.token, body: { provider: 'drawthings', url: dt.url, enabled: true, prompt_writer: true, style: '' } });
  const a = (await ctx.api('POST', '/v1/assistants', { token: owner.token, body: { name: 'Zoe', persona: 'Chatty.', appearance: '25 year old woman, red hair' } })).json;
  const md = '---\nname: MOSS prompt skill\ndescription: Prompts for MOSS-Image\nreplaces_guide: true\n---\n# MOSS rules\nWrite one cohesive caption. State an age.';
  const up = await ctx.api('POST', `/v1/assistants/${a.id}/skills`, { token: owner.token, body: { markdown: md, filename: 'moss.md' } });
  assert.equal(up.status, 201);
  assert.equal(up.json.replaces_guide, true);
  assert.equal((await ctx.api('PATCH', `/v1/assistants/${a.id}`, { token: owner.token, body: { image_skill_id: up.json.id } })).json.image_skill_id, up.json.id);
  const chat = (await ctx.api('POST', '/v1/chats', { token: owner.token, body: { assistant_id: a.id } })).json;
  const before = dt.state.requests.length;
  await sse(ctx, `/v1/chats/${chat.id}/messages`, { token: owner.token, method: 'POST', body: { text: 'im just hanging out in the park right now!', stream: true } });
  assert.equal(dt.state.requests.length, before);
  await sse(ctx, `/v1/chats/${chat.id}/messages`, { token: owner.token, method: 'POST', body: { text: 'omg let me see!', stream: true } });
  assert.equal(dt.state.requests.length, before + 1);
  assert.match(llm.state.writerSeen.system, /MOSS rules/);
  assert.doesNotMatch(llm.state.writerSeen.system, /FLUX\.2/);
  assert.match(llm.state.writerSeen.system, /ONLY the final image prompt/);
  // flipping the flag off puts the built-in guide back in front of the skill
  assert.equal((await ctx.api('PATCH', `/v1/assistants/${a.id}/skills/${up.json.id}`, { token: owner.token, body: { replaces_guide: false } })).json.replaces_guide, false);
  await sse(ctx, `/v1/chats/${chat.id}/messages`, { token: owner.token, method: 'POST', body: { text: 'pic pls', stream: true } });
  assert.match(llm.state.writerSeen.system, /FLUX\.2/);
  assert.match(llm.state.writerSeen.system, /MOSS rules/);
});
