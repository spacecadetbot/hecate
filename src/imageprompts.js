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

export const STARTER_SKILLS = [
  {
    name: 'Front camera selfie',
    description: 'A selfie taken with the front camera at arm\'s length. The phone itself is NOT in the picture. Use for "send me a selfie" or a quick pic of her face and upper body.',
    body: `# Front camera selfie

The picture is taken by the person holding the phone out at arm's length, looking at the screen. The phone is not visible.

Camera and framing
- The camera sits about an arm's length away, a little above eye level, tilted slightly down. Say the framing: face and shoulders, or head to mid-chest.
- Front cameras are wide: slight stretching of the nose and forehead, a bigger-looking head, hands near the lens look large. Mention a wide-angle phone look.
- The holding arm is not in frame, or only the edge of a shoulder shows. Never mention the phone, a hand holding it, or the screen.
- Looking straight into the lens, or slightly at the screen below it. Head tilted a little. A half-smile, a smirk, mid-laugh, or a relaxed neutral look.
- Casual, a little off-centre crop. The horizon of the room can be slightly tilted.

Light and quality
- Phone-camera look: soft detail, mild grain indoors, highlights a touch blown out, slightly warm skin tones.
- Name the real light source: a window to one side, a ceiling light overhead, a car's dome light, a screen glow in a dark room, or direct flash at night.

Background
- Show part of a real, lived-in place behind them: an unmade bed, a kitchen with dishes, a car seat and seatbelt, a hallway with coats on hooks, a bookshelf. Include 3 or 4 small specific objects.

Skin and hair
- Visible skin texture, a few flyaway hairs, no retouching look.`,
  },
  {
    name: 'Mirror selfie',
    description: 'A mirror selfie with the rear camera: the phone IS visible in her hand in the reflection. Use for outfit pics, "show me what you are wearing", full-length or three-quarter shots.',
    body: `# Mirror selfie (rear camera)

She stands in front of a mirror and photographs her reflection. The phone is visible in her hand.

Camera and framing
- Full-length or three-quarter, shot from about chest height. The phone is held in front of her chest or just under her face, partly covering her torso or half her face. The back of the phone and its camera lenses face the viewer.
- The other hand does something natural: on the hip, tucked in a pocket, pulling at the hem of a shirt, or touching her hair.
- She is looking at the phone screen or at the lens in the mirror. Her weight is on one leg and her hip is shifted. A relaxed, confident or playful look.
- Rear cameras are sharper and truer in colour than front cameras, with a deeper focus. A touch of phone processing is fine.

The mirror
- Show that it is a mirror: a visible frame, the edge of a wardrobe door, a few fingerprints or water spots, a light reflection or flash hotspot on the glass.
- The reflected room is the background: an unmade bed, clothes on a chair, a hamper, shoes by the door, a shelf with clutter, a bathroom counter with products.
- Any writing in the room appears reversed.

Light
- Bedroom or bathroom light, a window behind the camera, or a flash that leaves a bright spot on the mirror and slightly flattens the face. Name which.

Outfit
- Describe the whole outfit clearly, from top to shoes, because the full body is visible.`,
  },
  {
    name: 'Selfie in bed',
    description: 'A relaxed, casual selfie lying in bed or on the couch, front camera, phone not visible. Use for lazy, cozy, sleepy, flirty or good-morning/good-night pics.',
    body: `# Selfie in bed

A relaxed front-camera selfie while lying down. The phone is not visible.

Camera and framing
- She is lying on her side or back, the phone held above or beside her face, so the camera looks down at her from close range. The arm that holds it is foreshortened or out of frame.
- Tight framing: face and one shoulder, or head to chest. One cheek may press into the pillow. A slightly tilted frame.
- A sleepy half-smile, a small laugh, or a soft look into the lens.

Bed and room
- Creased pillows, rumpled sheets or a heavy duvet, and the texture of the fabric. Hair messy against the pillow, minimal or smudged makeup.
- Within reach in the background: a nightstand with a water glass, a charger cable, a paperback, a lamp, or a pet's paw. Include a few.

Light
- Morning: soft window light with a bright, slightly blown-out edge. Evening: a warm lamp and a dim room with the phone's own light on her face. Name which.

Quality
- Phone-camera grain in low light, a little soft, true skin texture, nothing glossy.`,
  },
];

const clean = (text) => String(text ?? '')
  .replace(/^```[a-z]*\n?|```$/gim, '')
  .replace(/^\s*(final\s+)?prompt\s*:\s*/i, '')
  .replace(/^["'“”\s]+|["'“”\s]+$/g, '')
  .replace(/\s*\n+\s*/g, ' ')
  .trim();

/**
 * Writes the final image prompt. `ask(messages, { maxTokens, temperature })` runs one short request on the chat model.
 * Returns { prompt, skills: [names used] } or null if it could not (the caller then uses the original text).
 */
/** Makes sure every comma-separated part of the always-add text is in the prompt; missing parts are appended. */
export function ensureStyle(prompt, style) {
  const parts = String(style ?? '').split(',').map((p) => p.trim()).filter(Boolean);
  const low = prompt.toLowerCase();
  const missing = parts.filter((p) => !low.includes(p.toLowerCase()));
  return missing.length ? `${prompt.replace(/[\s,.]+$/, '')}, ${missing.join(', ')}` : prompt;
}

export async function writeImagePrompt({ ask, guide, skills = [], forcedSkillId = null, intent, appearance = '', recent = [], drawn = '', required = '' }) {
  const usable = skills.filter((s) => s.enabled && String(s.body ?? '').trim());
  let chosen = [];
  if (forcedSkillId) {
    const s = usable.find((x) => x.id === forcedSkillId);
    if (s) chosen = [s];
  }
  if (!chosen.length && !forcedSkillId && usable.length) {
    const menu = usable.map((s, i) => `${i + 1}. ${s.name}: ${truncate(s.description || '', 300)}`).join('\n');
    try {
      const out = await ask([
        { role: 'system', content: 'You pick which photo-style skills apply to a picture request. Reply ONLY with JSON like {"skills": [1]} listing 0 to 2 skill numbers. Use [] when none clearly fit.' },
        { role: 'user', content: `Skills:\n${menu}\n\nRecent conversation:\n${recent.map((m) => `${m.role}: ${truncate(m.text, 300)}`).join('\n') || '(none)'}\n\nPicture wanted: ${truncate(intent, 600)}` },
      ], { maxTokens: 60, temperature: 0 });
      const s = out.indexOf('{'); const e = out.lastIndexOf('}');
      const nums = s !== -1 && e > s ? JSON.parse(out.slice(s, e + 1)).skills : [];
      chosen = (Array.isArray(nums) ? nums : []).map((n) => usable[Number(n) - 1]).filter(Boolean).slice(0, 2);
    } catch (e) { if (e?.cancelled || e?.name === 'AbortError') throw e; /* no skill: the guide alone still helps */ }
  }
  // A skill marked "replaces the guide" (for example a model maker's own prompting skill) is the whole instruction set:
  // the built-in FLUX.2 guide is left out so the two never disagree.
  const base = chosen.find((s) => s.replaces_guide);
  const extra = chosen.filter((s) => s !== base);
  const system = base
    ? `IMAGE PROMPT WRITER\n\n${truncate(base.body, 20000)}${extra.length ? `\n\nEXTRA STYLE NOTES:\n\n${extra.map((s) => truncate(s.body, 6000)).join('\n\n---\n\n')}` : ''}\n\nYou are called by an app, not a person: reply with ONLY the final image prompt as plain text. No preface, no explanation, no alternatives, no markdown.`
    : `IMAGE PROMPT WRITER\n\n${guide}${chosen.length ? `\n\nPHOTO STYLE SKILLS. Follow these closely for this picture:\n\n${chosen.map((s) => truncate(s.body, 6000)).join('\n\n---\n\n')}` : ''}`;
  const user = [
    recent.length ? `Recent conversation (for context only; do not continue it):\n${recent.map((m) => `${m.role}: ${truncate(m.text, 500)}`).join('\n')}` : '',
    `What the picture should show:\n${truncate(intent, 2000)}`,
    appearance.trim() ? `The person in the picture looks like this. Keep these fixed details exactly:\n${truncate(appearance.replace(/\s+/g, ' '), 1500)}` : '',
    required.trim() ? `Always include these requirements in the prompt, worked in naturally (keep their key words):\n${truncate(required.trim(), 1000)}` : '',
    drawn ? `${drawn}` : '',
    'Write the image prompt now.',
  ].filter(Boolean).join('\n\n');
  let out;
  try { out = await ask([{ role: 'system', content: system }, { role: 'user', content: user }], { maxTokens: 1100, temperature: 0.7 }); }
  catch (e) { if (e?.cancelled || e?.name === 'AbortError') throw e; return null; }
  const prompt = clean(out);
  if (prompt.length < 40 || prompt.length > 4000) return null;
  return { prompt, skills: chosen.map((s) => s.name) };
}
