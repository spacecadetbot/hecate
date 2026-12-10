// The "prompt writer": a short, separate request that turns what the chat model wants drawn into a good prompt for the image model.
// It sees only the request, the character's look, the last few messages and the chosen photo-style skills, so quality does not
// depend on (or slow down with) a long chat.
import { truncate } from './util.js';

export const DEFAULT_PROMPT_GUIDE = `You write prompts for FLUX.2 [klein], an image model that understands natural language. A weak prompt gives a flat, generic, obviously-AI picture; a strong prompt reads like a photographer's description of one real moment.

Write ONE flowing paragraph of vivid prose, 90 to 170 words. No lists, no comma-separated tags, no weights, no quotation marks, no "Prompt:" label.

Order matters, because the model pays most attention to what comes first:
1. The subject: who or what, their look, and what their face is doing.
2. What they are doing and how they are posed.
3. What they wear.
4. The setting, with 3 to 5 specific, believable, slightly untidy details (a half-drunk coffee, a phone charger cable, a jacket over a chair, a poster with peeling tape).
5. The light: where it comes from, its direction, softness and colour (window light from the left, warm lamp, harsh flash, overcast daylight).
6. The camera: the device or lens, the framing, how much is in focus, and how the picture is cropped.
7. Small real-life details: skin texture, flyaway hair, creases in fabric, slight grain.

Make it feel real:
- Pick specific over generic. "A cluttered desk with a cold mug and a tangled earbud cable" beats "a cozy room". Avoid empty backgrounds, plain walls and generic blur unless asked.
- Real people are a little asymmetric: visible skin texture and pores, an off-centre pose, hair that is not perfect, expressions caught mid-moment rather than posed smiles.
- Candid beats staged. Weight on one leg, a head tilt, someone mid-laugh, eyes on the lens or just past it. Avoid stiff, centred, front-on poses.
- Keep hands simple: holding an object, in a pocket, in hair, or out of frame.
- Describe what IS there. Never write "no", "without" or "not": there is no negative prompt, and naming something puts it in the picture.
- Never use filler such as masterpiece, 8k, ultra-detailed, stunning, flawless, perfect, beautiful or trending.
- Unless a dark or moody scene was asked for, the picture is well lit.

Keep every detail the person asked for. If a character's fixed look is given, repeat it exactly. If earlier pictures are listed, keep the same person, outfit and place unless the person asked for a change. Reply with only the finished prompt.`;

const clean = (text) => String(text ?? '')
  .replace(/^```[a-z]*\n?|```$/gim, '')
  .replace(/^\s*(final\s+)?prompt\s*:\s*/i, '')
  .replace(/^["'“”\s]+|["'“”\s]+$/g, '')
  .replace(/\s*\n+\s*/g, ' ')
  .trim();

/** Makes sure every comma-separated part of the always-add text is in the prompt; missing parts are appended. */
export function ensureStyle(prompt, style) {
  const parts = String(style ?? '').split(',').map((p) => p.trim()).filter(Boolean);
  const low = prompt.toLowerCase();
  const missing = parts.filter((p) => !low.includes(p.toLowerCase()));
  return missing.length ? `${prompt.replace(/[\s,.]+$/, '')}, ${missing.join(', ')}` : prompt;
}

/**
 * Writes the final image prompt: ONE request on a chat model. The system prompt is the active image prompt skill and nothing
 * else (so a model maker's own skill, like MOSS-Image's, is followed exactly). The request carries the conversation, what was
 * just asked, and the character's look; the model works out what the picture shows and writes the prompt in full detail.
 * `ask(messages, { maxTokens, temperature })` runs the request. Returns the prompt, or null if the model gave nothing usable.
 */
export async function writeImagePrompt({ ask, skill, request, conversation = [], assistantName = '', appearance = '', drawn = '', fromChatModel = false }) {
  const who = assistantName || 'Assistant';
  const system = `IMAGE PROMPT WRITER\n\n${truncate(skill, 40000)}\n\n---\nYou are called by an app, not a person. Follow the instructions above completely, then reply with ONLY the final image prompt as plain text: no preface, no explanation, no alternatives, no markdown, no questions.`;
  const lines = conversation.map((m) => `${m.role === 'user' ? 'User' : who}: ${truncate(m.text, 900)}`);
  const user = [
    lines.length ? `Conversation so far, oldest first:\n${lines.join('\n')}` : '',
    fromChatModel ? `The chat model asked for this picture:\n${truncate(request, 2000)}` : `The user's latest message (they want to see a picture):\n${truncate(request, 2000)}`,
    appearance.trim() ? `${who}'s appearance. When the picture shows ${who} (a selfie, "what are you doing", "show me you", ${who} in a place or outfit), describe ${who} with these details exactly and do not contradict them. When the picture is of something else, ignore this:\n${truncate(appearance.replace(/\s+/g, ' '), 2000)}` : '',
    drawn || '',
    `Task: work out exactly what the picture should show from the conversation (what ${who} just said she is doing, where she is, what she wears, the mood). Where the conversation is silent, invent concrete, specific details instead of staying generic: outfit, exact place, time of day, light, pose, expression, small objects. Then write the final prompt, following the instructions at the top in full and with all the detail they ask for.`,
  ].filter(Boolean).join('\n\n');
  let out;
  try { out = await ask([{ role: 'system', content: system }, { role: 'user', content: user }], { maxTokens: 1800, temperature: 0.7 }); }
  catch (e) { if (e?.cancelled || e?.name === 'AbortError') throw e; return null; }
  const prompt = clean(out.replace(/<think>[\s\S]*?<\/think>/gi, ''));
  if (prompt.length < 40 || prompt.length > 8000) return null;
  return prompt;
}
