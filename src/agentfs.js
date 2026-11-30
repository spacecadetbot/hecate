// Each native agent has a folder on the gateway computer. This is the only code that touches those files:
// every path is checked here so nothing can reach outside the agent's folder.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { err, iso } from './util.js';

// Folders the app and the agent rely on. They can be emptied but not deleted or renamed.
export const STRUCTURE = ['skills', 'memory', 'workspace', 'workspace/inbox', 'workspace/outputs', 'agents'];
const PROTECTED = new Set(STRUCTURE);
export const MAX_EDIT_BYTES = 8 * 1024 * 1024; // what the app may read or write as text in one request

export class AgentFS {
  constructor(config) { this.base = path.join(config.dataDir, 'agents'); }
  root(id) { return path.join(this.base, id); }
  ensure(id) {
    const root = this.root(id);
    fs.mkdirSync(root, { recursive: true });
    for (const d of STRUCTURE) fs.mkdirSync(path.join(root, d), { recursive: true });
    return root;
  }
  destroy(id) { fs.rmSync(this.root(id), { recursive: true, force: true }); }

  /** Turns a user-supplied relative path into a clean one ('' is the folder itself). Throws on anything that could escape. */
  clean(rel) {
    rel = String(rel ?? '').replace(/\\/g, '/');
    if (rel.includes('\0')) throw err(400, 'invalid_path', 'Invalid path');
    const parts = [];
    for (const seg of rel.split('/')) {
      if (seg === '' || seg === '.') continue;
      if (seg === '..') throw err(400, 'invalid_path', 'Paths cannot contain ".."');
      if (seg.length > 200) throw err(400, 'invalid_path', 'A name in the path is too long');
      parts.push(seg);
    }
    return parts.join('/');
  }
  /** Absolute path for a clean relative path; refuses symbolic links anywhere along the way. */
  resolve(id, rel) {
    const clean = this.clean(rel);
    const root = this.root(id);
    let cur = root;
    for (const seg of clean ? clean.split('/') : []) {
      cur = path.join(cur, seg);
      let st = null;
      try { st = fs.lstatSync(cur); } catch { /* does not exist yet */ }
      if (st?.isSymbolicLink()) throw err(400, 'invalid_path', 'Links are not allowed inside an agent folder');
    }
    return { clean, abs: cur, root };
  }
  version(st) { return `${Math.trunc(st.mtimeMs)}-${st.size}`; }
  #entry(abs, rel, st) {
    return { name: path.basename(abs), path: rel, type: st.isDirectory() ? 'dir' : 'file', size: st.isDirectory() ? null : st.size, modified_at: iso(Math.trunc(st.mtimeMs)), ...(st.isDirectory() ? {} : { version: this.version(st) }) };
  }
  stat(id, rel) {
    const { clean, abs } = this.resolve(id, rel);
    let st; try { st = fs.lstatSync(abs); } catch { throw err(404, 'not_found', 'No such file or folder'); }
    return this.#entry(abs, clean, st);
  }
  list(id, rel = '') {
    const { clean, abs } = this.resolve(id, rel);
    let st; try { st = fs.lstatSync(abs); } catch { throw err(404, 'not_found', 'No such folder'); }
    if (!st.isDirectory()) throw err(400, 'not_a_folder', 'That is a file, not a folder');
    const out = [];
    for (const name of fs.readdirSync(abs)) {
      const p = path.join(abs, name);
      let s; try { s = fs.lstatSync(p); } catch { continue; }
      if (s.isSymbolicLink()) continue;
      out.push(this.#entry(p, clean ? `${clean}/${name}` : name, s));
    }
    out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) : a.type === 'dir' ? -1 : 1));
    return out;
  }
  /** Every file under a folder (used for zip downloads and the size total). */
  walk(id, rel = '') {
    const out = [];
    const go = (r) => { for (const e of this.list(id, r)) { if (e.type === 'dir') go(e.path); else out.push(e); } };
    go(this.clean(rel));
    return out;
  }
  read(id, rel, { maxBytes = MAX_EDIT_BYTES } = {}) {
    const { clean, abs } = this.resolve(id, rel);
    let st; try { st = fs.lstatSync(abs); } catch { throw err(404, 'not_found', 'No such file'); }
    if (st.isDirectory()) throw err(400, 'not_a_file', 'That is a folder, not a file');
    if (st.size > maxBytes) throw err(413, 'file_too_large', `This file is larger than ${Math.round(maxBytes / 1048576)} MB`);
    return { path: clean, buffer: fs.readFileSync(abs), version: this.version(st), size: st.size };
  }
  /** Writes a file (creating folders). If ifVersion is given and the file has changed since, nothing is written (409). */
  write(id, rel, buffer, { ifVersion = null } = {}) {
    const { clean, abs } = this.resolve(id, rel);
    if (!clean) throw err(400, 'invalid_path', 'A file name is required');
    let st = null; try { st = fs.lstatSync(abs); } catch { /* new file */ }
    if (st?.isDirectory()) throw err(400, 'not_a_file', 'That is a folder');
    if (ifVersion && st && this.version(st) !== ifVersion) throw err(409, 'version_conflict', 'This file changed since you opened it. Reload it and try again.', { current_version: this.version(st) });
    if (ifVersion && !st) throw err(409, 'version_conflict', 'This file no longer exists.');
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = `${abs}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, abs);
    return this.#entry(abs, clean, fs.lstatSync(abs));
  }
  mkdir(id, rel) {
    const { clean, abs } = this.resolve(id, rel);
    if (!clean) throw err(400, 'invalid_path', 'A folder name is required');
    if (fs.existsSync(abs) && !fs.statSync(abs).isDirectory()) throw err(409, 'exists', 'A file with that name already exists');
    fs.mkdirSync(abs, { recursive: true });
    return this.#entry(abs, clean, fs.lstatSync(abs));
  }
  move(id, fromRel, toRel) {
    const a = this.resolve(id, fromRel); const b = this.resolve(id, toRel);
    if (!a.clean || !b.clean) throw err(400, 'invalid_path', 'Both paths are required');
    if (PROTECTED.has(a.clean) || PROTECTED.has(b.clean)) throw err(400, 'protected', 'That folder is part of the agent and cannot be moved or replaced');
    if (b.clean === a.clean || b.clean.startsWith(`${a.clean}/`)) throw err(400, 'invalid_path', 'A folder cannot be moved into itself');
    if (!fs.existsSync(a.abs)) throw err(404, 'not_found', 'No such file or folder');
    if (fs.existsSync(b.abs)) throw err(409, 'exists', 'Something with that name already exists');
    fs.mkdirSync(path.dirname(b.abs), { recursive: true });
    fs.renameSync(a.abs, b.abs);
    return this.#entry(b.abs, b.clean, fs.lstatSync(b.abs));
  }
  remove(id, rel) {
    const { clean, abs } = this.resolve(id, rel);
    if (!clean) throw err(400, 'invalid_path', 'Choose a file or folder to delete');
    if (PROTECTED.has(clean)) throw err(400, 'protected', 'That folder is part of the agent and cannot be deleted');
    if (!fs.existsSync(abs)) throw err(404, 'not_found', 'No such file or folder');
    fs.rmSync(abs, { recursive: true, force: true });
  }
  /** A free file name in a folder: "report.pdf", then "report (2).pdf", and so on. */
  freeName(id, dirRel, filename) {
    const base = path.basename(String(filename || 'file')).replace(/[\0/\\]/g, '_').slice(0, 150) || 'file';
    const ext = path.extname(base); const stem = base.slice(0, base.length - ext.length);
    let name = base;
    for (let i = 2; fs.existsSync(this.resolve(id, `${dirRel}/${name}`).abs); i++) name = `${stem} (${i})${ext}`;
    return name;
  }
}

// ---------- zip (store only: no compression, no dependencies) ----------
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (buf) => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
/** files: [{name, data: Buffer}] -> Buffer of a .zip. */
export function makeZip(files) {
  const chunks = []; const central = []; let offset = 0;
  const d = new Date(); const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1); const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8'); const crc = crc32(f.data);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(0, 8);
    h.writeUInt16LE(dosTime, 10); h.writeUInt16LE(dosDate, 12); h.writeUInt32LE(crc, 14); h.writeUInt32LE(f.data.length, 18); h.writeUInt32LE(f.data.length, 22); h.writeUInt16LE(name.length, 26); h.writeUInt16LE(0, 28);
    chunks.push(h, name, f.data);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(0, 10);
    c.writeUInt16LE(dosTime, 12); c.writeUInt16LE(dosDate, 14); c.writeUInt32LE(crc, 16); c.writeUInt32LE(f.data.length, 20); c.writeUInt32LE(f.data.length, 24); c.writeUInt16LE(name.length, 28); c.writeUInt32LE(offset, 42);
    central.push(c, name);
    offset += 30 + name.length + f.data.length;
  }
  const cdSize = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cdSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, ...central, end]);
}
