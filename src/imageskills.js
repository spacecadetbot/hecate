// The image prompt skills: markdown instructions for the model that writes the picture prompt (for example MOSS-Image's own
// prompting skill, or the built-in FLUX.2 guide). One of them is active; changing it is how the whole setup switches image models.
import { err, newId, now, iso } from './util.js';
import { DEFAULT_PROMPT_GUIDE } from './imageprompts.js';

export const BUILTIN_ID = 'builtin:flux2';
const BUILTIN = { id: BUILTIN_ID, name: 'FLUX.2 (built in)', body: DEFAULT_PROMPT_GUIDE, builtin: true };

export class ImageSkills {
  constructor({ db, settings }) { this.db = db; this.settings = settings; }
  #pub(s, full) { return { id: s.id, name: s.name, builtin: Boolean(s.builtin), size: s.body.length, ...(full ? { body: s.body } : {}), ...(s.updated_at ? { updated_at: iso(s.updated_at) } : {}) }; }
  list() {
    return [this.#pub(BUILTIN, false), ...this.db.all('SELECT * FROM image_prompt_skills ORDER BY name COLLATE NOCASE').map((s) => this.#pub(s, false))];
  }
  find(id) {
    if (id === BUILTIN_ID) return BUILTIN;
    return this.db.get('SELECT * FROM image_prompt_skills WHERE id = ?', id) ?? null;
  }
  get(id, full = true) {
    const s = this.find(id);
    if (!s) throw err(404, 'not_found', 'No such skill');
    return this.#pub(s, full);
  }
  /** The skill the picture writer follows right now. Falls back to the built-in one if the chosen one is gone. */
  get active() { return this.find(String(this.settings.get('image_active_skill') || BUILTIN_ID)) ?? BUILTIN; }
  setActive(id) {
    if (!this.find(id)) throw err(400, 'invalid_request', 'That skill does not exist');
    this.settings.set('image_active_skill', id);
  }
  add({ name, body }) {
    const nm = String(name ?? '').trim().slice(0, 80);
    if (!nm) throw err(400, 'invalid_request', 'name is required');
    const text = String(body ?? '');
    if (text.length > 60000) throw err(400, 'invalid_request', 'A skill can be up to 60,000 characters');
    if (this.db.get('SELECT COUNT(*) AS n FROM image_prompt_skills').n >= 40) throw err(400, 'too_many', 'Up to 40 skills');
    const id = newId('ips');
    this.db.run('INSERT INTO image_prompt_skills(id, name, body, created_at, updated_at) VALUES(?,?,?,?,?)', id, nm, text, now(), now());
    return this.get(id);
  }
  update(id, b) {
    const s = this.find(id);
    if (!s) throw err(404, 'not_found', 'No such skill');
    if (s.builtin) throw err(400, 'invalid_request', 'The built-in skill cannot be changed. Make a copy instead.');
    const nm = 'name' in b ? String(b.name ?? '').trim().slice(0, 80) : s.name;
    if (!nm) throw err(400, 'invalid_request', 'name is required');
    const text = 'body' in b ? String(b.body ?? '') : s.body;
    if (text.length > 60000) throw err(400, 'invalid_request', 'A skill can be up to 60,000 characters');
    this.db.run('UPDATE image_prompt_skills SET name = ?, body = ?, updated_at = ? WHERE id = ?', nm, text, now(), id);
    return this.get(id);
  }
  remove(id) {
    const s = this.find(id);
    if (!s) throw err(404, 'not_found', 'No such skill');
    if (s.builtin) throw err(400, 'invalid_request', 'The built-in skill cannot be deleted');
    this.db.run('DELETE FROM image_prompt_skills WHERE id = ?', id);
    if (this.settings.get('image_active_skill') === id) this.settings.set('image_active_skill', BUILTIN_ID);
  }
}
