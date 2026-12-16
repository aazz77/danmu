import { toBytes } from '../runtime/prelude.js';
const host = globalThis.__host;

function call(fn, ...args) {
  try { return host[fn](...args); } catch (e) {
    const code = /\b(E[A-Z]+):/.exec(e.message)?.[1];
    if (code) e.code = code;
    throw e;
  }
}
// fs 接口允许传 file: URL
const pathOf = (p) => {
  const text = String(p?.href ?? p);
  return text.startsWith('file://') ? decodeURIComponent(text.slice(7)) : text;
};
const encodingOf = (o) => (typeof o === 'string' ? o : o?.encoding);

export const constants = { COPYFILE_EXCL: 1 };
export const existsSync = (p) => host.exists(pathOf(p));
export function readFileSync(p, options) {
  const data = Buffer.from(call('readFile', pathOf(p)));
  const encoding = encodingOf(options);
  return encoding ? data.toString(encoding) : data;
}
export function writeFileSync(p, data, options) {
  call('writeFile', pathOf(p), toBytes(data, encodingOf(options)), options?.flag || 'w');
}
export const appendFileSync = (p, data) => writeFileSync(p, data, { flag: 'a' });
export const mkdirSync = (p, options) => { call('mkdir', pathOf(p), Boolean(options?.recursive)); };
export function statSync(p) {
  const [size, mtimeMs, dir] = call('stat', pathOf(p));
  return { size, mtimeMs, mtime: new Date(mtimeMs), isDirectory: () => dir === 1, isFile: () => dir === 0 };
}
export function readdirSync(p, options) {
  const names = call('readdir', pathOf(p));
  if (!options?.withFileTypes) return names;
  return names.map((name) => Object.assign(statSync(`${p}/${name}`), { name }));
}
export const renameSync = (a, b) => { call('rename', pathOf(a), pathOf(b)); };
export const unlinkSync = (p) => { call('unlink', pathOf(p)); };
export function copyFileSync(a, b, mode) {
  writeFileSync(b, readFileSync(a), { flag: mode & 1 ? 'wx' : 'w' });
}
export function rmSync(p, options) {
  if (options?.force && !existsSync(p)) return;
  call(options?.recursive ? 'removeAll' : 'unlink', pathOf(p));
}
export function createReadStream() { throw new Error('createReadStream 未实现'); }

let tempSeq = 0;
export function mkdtempSync(prefix) {
  const dir = `${prefix}${Date.now().toString(36)}${(tempSeq += 1)}`;
  mkdirSync(dir);
  return dir;
}

const wrap = (fn) => (...args) => new Promise((resolve) => resolve(fn(...args)));
export const promises = {
  readFile: wrap(readFileSync), writeFile: wrap(writeFileSync), appendFile: wrap(appendFileSync),
  mkdir: wrap(mkdirSync), readdir: wrap(readdirSync), stat: wrap(statSync), rename: wrap(renameSync),
  unlink: wrap(unlinkSync), rm: wrap(rmSync), copyFile: wrap(copyFileSync),
  access: wrap((p) => { statSync(p); }), mkdtemp: wrap(mkdtempSync),
};
export default { constants, existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync, statSync, readdirSync, renameSync, unlinkSync, copyFileSync, rmSync, createReadStream, mkdtempSync, promises };
