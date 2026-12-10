// Image generation through Draw Things (https://drawthings.ai). Draw Things runs on the user's Mac with its API server turned on
// (Settings > Advanced > API Server, protocol HTTP, port 7860) and answers Stable-Diffusion-web-UI style requests.
// The model gets a generate_image tool; finished pictures are saved as attachments of the reply.
import crypto from 'node:crypto';
import { err, log } from './util.js';
import { ensureStyle } from './imageprompts.js';
import { ImageSkills } from './imageskills.js';

export const IMAGE_GUIDE = `

You can draw pictures with the generate_image tool, and you decide when to. Call it whenever the user wants to see something: "show me", "send me a pic", "let me see", "I need to see", "what does it look like", "can I see you in that", "draw", "make me an image of", and similar, including when they only imply it ("I wish I could see that"). Do not wait for a perfect request, and do not ask permission first.

Always make the picture by calling the tool. Never write an image prompt in your reply, never describe the picture instead of drawing it, and never answer "I can't send images".

Build the prompt from the whole conversation, not just the last message. If the user says "I need to see you wearing that" or "show me it", work out what "that" or "it" is from what was just discussed (a black suit, a place, a car) and put those specifics in the prompt. If you are playing a character, include that character's fixed details (appearance, hair, height, clothing already mentioned) so the picture matches. Write one detailed, concrete English description: the subject, what they wear and do, the setting, the lighting, and the camera or art style. Unless the user asks for a dark, night or moody scene, describe a bright, well-lit picture (soft natural daylight or good studio lighting) and avoid words like dark, dim, moody, low-key or cinematic shadows.

The picture appears in the chat on its own after the tool runs, so afterwards reply with at most a short sentence in your normal voice. If the tool reports a failure, tell the user plainly what went wrong.`;

/** True when a message clearly asks to be shown a picture ("send me a pic", "let me see you in that"). Used to make the model call the tool. */
export function wantsImage(text, { assistant = false } = {}) {
  const t = String(text ?? '').toLowerCase();
  if (!t.trim() || t.length > 600) return false;
  // With an assistant, short reactions like "omg let me see!" or "pic?" answer something she just said: the picture is of
  // what she described, which the prompt step works out from the conversation.
  if (assistant && t.length <= 80 && !/\bhow\b|\bwhat is\b|\bexplain\b|\bwhy\b/.test(t)) {
    if (/\b(let me see|lemme see|lemme look|can i see|could i see|i wanna see|i want to see|i need to see|show me|send it|send one|send me one|see it|see that|see you)\b/.test(t)) return true;
    if (/^\W*(omg\W+|yes\W+|ok\W+|ooh\W+)?(a )?(pic|pics|photo|photos|selfie|picture)\b[\s\w!?.,]*$/.test(t) && t.split(/\s+/).length <= 5) return true;
  }
  if (/\bhow (do|to|can|should|would|does)\b|\bwhat is\b|\bexplain\b/.test(t)) return false;
  const noun = /\b(pic|pics|picture|pictures|photo|photos|selfie|selfies|image|images|snap|portrait)\b/;
  const ask = /\b(send|show|give|take|make|generate|draw|create|let me see|can i see|could i see|i need to see|i want to see|i'd like to see|lemme see)\b/;
  if (noun.test(t) && ask.test(t)) return true;
  return /\b(let me see|can i see|could i see|i need to see|i want to see|i'd like to see|lemme see|show me)\b.*\b(you|yourself|your|wearing|what you)\b/.test(t);
}

/** Removes tool-call leftovers a model sometimes writes into a reply (JSON blocks, "action_input", file names, prompts). */
export function stripToolJunk(text) {
  let t = String(text ?? '');
  t = t.replace(/```[\s\S]*?```/g, ' ');
  for (let n = 0; n < 4; n++) t = t.replace(/\{[^{}]*\}/g, ' ');
  t = t.split('\n').filter((l) => !/action_input|"?prompt"?\s*:|generate_image|includes_self|\b[\w-]+\.(png|jpe?g|webp|img|gif)\b|\[You drew/i.test(l)).join('\n');
  return t.split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).join('\n').replace(/\n{2,}/g, '\n').trim();
}

export const IMAGE_FORCE = `\n\nThe user chose "Generate image" for this message: call generate_image now with a good prompt based on their request.`;

const sniff = (buf) => {
  if (buf[0] === 0x89 && buf[1] === 0x50) return { ext: 'png', mime: 'image/png' };
  if (buf[0] === 0xff && buf[1] === 0xd8) return { ext: 'jpg', mime: 'image/jpeg' };
  if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return { ext: 'webp', mime: 'image/webp' };
  return null;
};

const isLink = (v) => Array.isArray(v) && v.length === 2 && (typeof v[0] === 'string' || typeof v[0] === 'number') && typeof v[1] === 'number';
const sleep = (ms, signal) => new Promise((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); rej(signal.reason ?? new Error('aborted')); }, { once: true });
});

/** Follows conditioning links from a sampler back to the text box that holds the prompt. */
function findTextNode(wf, ref, depth = 0) {
  const node = wf[String(ref?.[0])];
  if (!node || depth > 10) return null;
  const inputs = node.inputs ?? {};
  if (typeof inputs.text === 'string') return { id: String(ref[0]), keys: ['text'] };
  if (typeof inputs.t5xxl === 'string') return { id: String(ref[0]), keys: ['t5xxl', ...(typeof inputs.clip_l === 'string' ? ['clip_l'] : [])] };
  if (typeof inputs.prompt === 'string' && !('text' in inputs)) return { id: String(ref[0]), keys: ['prompt'] };
  for (const [k, v] of Object.entries(inputs)) {
    if (isLink(v) && /cond|guider|positive|negative/i.test(k)) { const r = findTextNode(wf, v, depth + 1); if (r) return r; }
  }
  return null;
}

/** Looks at a ComfyUI workflow (API format) and works out where the prompt goes. */
export function analyzeWorkflow(wf) {
  if (!wf || typeof wf !== 'object' || Array.isArray(wf)) throw err(400, 'invalid_workflow', 'The workflow must be a JSON object');
  if (Array.isArray(wf.nodes) && Array.isArray(wf.links)) throw err(400, 'invalid_workflow', 'That is the editor format. In ComfyUI use "Save (API Format)" (or Export (API)) and use that file.');
  const ids = Object.keys(wf);
  if (!ids.length || !ids.every((id) => wf[id] && typeof wf[id] === 'object' && typeof wf[id].class_type === 'string')) {
    throw err(400, 'invalid_workflow', 'This does not look like a ComfyUI workflow in API format (every node needs a class_type).');
  }
  const text = JSON.stringify(wf);
  const placeholders = { prompt: text.includes('{{prompt}}'), negative: text.includes('{{negative}}') };
  let positive = null; let negative = null;
  for (const id of ids) {
    const inp = wf[id].inputs ?? {};
    if (isLink(inp.positive)) { positive = findTextNode(wf, inp.positive); if (isLink(inp.negative)) negative = findTextNode(wf, inp.negative); }
    else if (isLink(inp.guider)) { const g = wf[String(inp.guider[0])]; if (g && isLink(g.inputs?.conditioning)) positive = findTextNode(wf, g.inputs.conditioning); }
    if (positive) break;
  }
  if (!placeholders.prompt && !positive) {
    throw err(400, 'invalid_workflow', 'Could not find where the prompt goes. Put {{prompt}} in the text of your positive prompt node and save again.');
  }
  return { nodes: ids.length, positive, negative, placeholders };
}

/** A copy of the workflow with this request's prompt and a fresh random seed. */
function fillWorkflow(wf, prompt, negative) {
  const info = analyzeWorkflow(wf);
  const copy = JSON.parse(JSON.stringify(wf));
  const seed = Math.floor(Math.random() * 2 ** 48);
  for (const id of Object.keys(copy)) {
    const inp = copy[id].inputs ?? {};
    for (const [k, v] of Object.entries(inp)) {
      if (typeof v === 'string' && (v.includes('{{prompt}}') || v.includes('{{negative}}'))) inp[k] = v.split('{{prompt}}').join(prompt).split('{{negative}}').join(negative ?? '');
      else if ((k === 'seed' || k === 'noise_seed') && typeof v === 'number') inp[k] = seed;
    }
  }
  if (!info.placeholders.prompt && info.positive) for (const k of info.positive.keys) copy[info.positive.id].inputs[k] = prompt;
  if (negative && !info.placeholders.negative && info.negative) for (const k of info.negative.keys) copy[info.negative.id].inputs[k] = negative;
  return copy;
}

export class Images {
  constructor({ settings, media, db }) { this.settings = settings; this.media = media; this.skills = new ImageSkills({ db, settings }); }
  get provider() { return this.settings.get('image_provider') === 'comfyui' ? 'comfyui' : 'drawthings'; }
  get urlKey() { return this.provider === 'comfyui' ? 'image_comfy_url' : 'image_url'; }
  get url() { return String(this.settings.get(this.urlKey) || '').replace(/\/+$/, ''); }
  get writerEnabled() { return this.settings.get('image_prompt_writer') !== false; }
  get writerTier() { const t = this.settings.get('image_writer_tier'); return t === 'fast' || t === 'smart' ? t : 'chat'; }
  get workflowSet() { return Boolean(this.settings.get('image_comfy_workflow')); }
  get available() { return Boolean(this.settings.get('image_enabled') && this.url && (this.provider !== 'comfyui' || this.workflowSet)); }
  status() {
    return {
      provider: this.provider,
      workflow_set: this.workflowSet,
      workflow_info: this.#workflowInfo(),
      enabled: Boolean(this.settings.get('image_enabled')),
      url: this.url,
      width: this.settings.get('image_width'),
      height: this.settings.get('image_height'),
      steps: this.settings.get('image_steps'),
      negative_prompt: this.settings.get('image_negative'),
      style: this.settings.get('image_style'),
      prompt_writer: this.writerEnabled,
      writer_tier: this.writerTier,
      active_skill: this.skills.active.id,
      skills: this.skills.list(),
    };
  }
  #workflowInfo() {
    const raw = this.settings.get('image_comfy_workflow');
    if (!raw) return null;
    try {
      const a = analyzeWorkflow(JSON.parse(raw));
      return { nodes: a.nodes, prompt_node: a.positive?.id ?? null, uses_placeholder: a.placeholders.prompt, negative_node: a.negative?.id ?? null };
    } catch { return null; }
  }
  /** Saves a ComfyUI workflow (API format JSON text) after checking it. */
  setWorkflow(text) {
    let wf;
    try { wf = JSON.parse(String(text)); } catch { throw err(400, 'invalid_workflow', 'That is not valid JSON.'); }
    analyzeWorkflow(wf);
    this.settings.set('image_comfy_workflow', JSON.stringify(wf));
  }
  tool({ assistant = false } = {}) {
    const properties = { prompt: { type: 'string', description: 'A detailed description of the image: subject, setting, lighting, style' } };
    if (assistant) properties.includes_self = { type: 'boolean', description: 'true when the picture shows YOU (your face, body, outfit, or you in a place); false for anything else. Your saved appearance is added automatically when true, so do not repeat it.' };
    return { type: 'function', function: {
      name: 'generate_image',
      description: 'Generate a picture from a text description and show it to the user in the chat.',
      parameters: { type: 'object', properties, required: assistant ? ['prompt', 'includes_self'] : ['prompt'] },
    } };
  }
  /** Checks that something answers at the address (any HTTP answer counts; Draw Things may return 404 for the root page). */
  async test(url = this.url) {
    url = String(url || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(url)) throw err(400, 'invalid_request', 'The address must start with http:// or https://');
    const comfy = this.provider === 'comfyui';
    let res;
    try { res = await fetch(comfy ? `${url}/system_stats` : `${url}/`, { signal: AbortSignal.timeout(6000) }); }
    catch (e) {
      throw err(502, 'image_unreachable', comfy
        ? `Couldn't reach ComfyUI at ${url}. Is it running, and started with --listen so other computers can connect? ${e.cause?.message ?? e.message}`
        : `Couldn't reach Draw Things at ${url}. Is the app open with its API server on (HTTP)? ${e.cause?.message ?? e.message}`);
    }
    if (comfy && !res.ok) throw err(502, 'image_unreachable', `${url} answered, but it does not look like ComfyUI (status ${res.status}).`);
    return url;
  }
  /** Draws one picture and stores it as an attachment of the reply (messageId). */
  async generate(prompt, { user, messageId, signal, styleHandled = false, plain = false }) {
    prompt = String(prompt ?? '').trim().slice(0, 4000);
    if (!prompt) throw err(400, 'invalid_request', 'Empty image prompt');
    if (!this.url) throw err(400, 'image_not_configured', 'Image generation is not set up');
    const style = String(this.settings.get('image_style') || '').trim();
    if (style && !styleHandled && !plain) prompt = ensureStyle(prompt, style);
    const timeout = AbortSignal.timeout(900000);
    const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const buf = this.provider === 'comfyui' ? await this.#comfy(prompt, sig, signal, plain) : await this.#drawThings(prompt, sig, signal, plain);
    const kind = sniff(buf);
    if (!kind) throw err(502, 'image_failed', 'The image server returned something that is not an image');
    const a = this.media.saveBytes(user, buf, { filename: `Generated image ${Date.now().toString(36)}.${kind.ext}`, mime: kind.mime, messageId });
    log.info(`image generated via ${this.provider} (${buf.length} bytes) for ${user.id}`);
    return a;
  }

  async #drawThings(prompt, sig, signal, plain = false) {
    const body = { prompt, negative_prompt: plain ? '' : (this.settings.get('image_negative') || ''), seed: -1,
      width: this.settings.get('image_width'), height: this.settings.get('image_height') };
    const steps = Number(this.settings.get('image_steps'));
    if (steps > 0) body.steps = steps;
    let res;
    try {
      res = await fetch(`${this.url}/sdapi/v1/txt2img`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: sig });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw err(502, 'image_unreachable', `Couldn't reach Draw Things (${e.cause?.message ?? e.message}). Is the app open with its API server on?`);
    }
    if (!res.ok) throw err(502, 'image_failed', `Draw Things answered ${res.status}`);
    const j = await res.json().catch(() => null);
    let b64 = j?.images?.[0];
    if (typeof b64 !== 'string' || !b64) throw err(502, 'image_failed', 'Draw Things returned no image');
    if (b64.startsWith('data:')) b64 = b64.slice(b64.indexOf(',') + 1);
    return Buffer.from(b64, 'base64');
  }

  /** ComfyUI: queue the saved workflow with this prompt, wait for it, download the first picture. */
  async #comfy(prompt, sig, signal, plain = false) {
    let wf;
    try { wf = JSON.parse(this.settings.get('image_comfy_workflow')); } catch { throw err(400, 'image_not_configured', 'No ComfyUI workflow is saved yet'); }
    const filled = fillWorkflow(wf, prompt, plain ? '' : String(this.settings.get('image_negative') || ''));
    const call = async (path, init) => {
      try { return await fetch(`${this.url}${path}`, { ...init, signal: sig }); }
      catch (e) {
        if (signal?.aborted) throw e;
        throw err(502, 'image_unreachable', `Couldn't reach ComfyUI (${e.cause?.message ?? e.message}). Is it running with --listen?`);
      }
    };
    const q = await call('/prompt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: filled, client_id: crypto.randomUUID() }) });
    const qj = await q.json().catch(() => null);
    if (!q.ok || !qj?.prompt_id) {
      const nodeErrs = Object.values(qj?.node_errors ?? {}).flatMap((n) => (n.errors ?? []).map((e) => e.message || e.details)).filter(Boolean);
      throw err(502, 'image_failed', `ComfyUI rejected the workflow: ${[qj?.error?.message, ...nodeErrs].filter(Boolean).slice(0, 3).join('; ') || `status ${q.status}`}`);
    }
    const id = qj.prompt_id;
    for (;;) {
      await sleep(1000, sig);
      const h = await call(`/history/${encodeURIComponent(id)}`);
      if (!h.ok) continue;
      const entry = (await h.json().catch(() => ({})))[id];
      if (!entry) continue;
      if (entry.status?.status_str === 'error') {
        const m = (entry.status.messages ?? []).find((x) => x[0] === 'execution_error')?.[1];
        throw err(502, 'image_failed', `ComfyUI failed: ${m?.exception_message ?? 'the workflow raised an error'}`);
      }
      const imgs = Object.values(entry.outputs ?? {}).flatMap((o) => o.images ?? []);
      const pick = imgs.find((i) => i.type === 'output') ?? imgs[0];
      if (!pick) { if (entry.status?.completed) throw err(502, 'image_failed', 'The workflow finished but produced no image (it needs a Save Image node)'); continue; }
      const v = await call(`/view?${new URLSearchParams({ filename: pick.filename, subfolder: pick.subfolder ?? '', type: pick.type ?? 'output' })}`);
      if (!v.ok) throw err(502, 'image_failed', `ComfyUI would not give the picture (status ${v.status})`);
      return Buffer.from(await v.arrayBuffer());
    }
  }
}
