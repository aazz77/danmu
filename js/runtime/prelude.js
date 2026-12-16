// QuickJS 里缺的全局对象。必须在原版代码之前执行。
import 'core-js/web/dom-exception';
import 'core-js/web/url';
import 'core-js/web/url-search-params';
import 'core-js/web/structured-clone';
import { Buffer } from 'buffer/';

const host = globalThis.__host;
const g = globalThis;

// ---------------- 异步上下文（AsyncLocalStorage） ----------------
// 打包时 async/await 已转成 generator + Promise.then，所以只要接管 then 和定时器，
// 就能让上下文跟着异步链走。
let context = new Map();

function bind(fn) {
  if (typeof fn !== 'function') return fn;
  const captured = context;
  return function (...args) {
    const previous = context;
    context = captured;
    try { return fn.apply(this, args); } finally { context = previous; }
  };
}

const nativeThen = Promise.prototype.then;
Promise.prototype.then = function then(onFulfilled, onRejected) {
  return nativeThen.call(this, bind(onFulfilled), bind(onRejected));
};

export class AsyncLocalStorage {
  run(store, fn, ...args) {
    const previous = context;
    context = new Map(previous).set(this, store);
    try { return fn(...args); } finally { context = previous; }
  }
  getStore() { return context.get(this); }
  enterWith(store) { context = new Map(context).set(this, store); }
  exit(fn, ...args) { return this.run(undefined, fn, ...args); }
  disable() {}
}

// ---------------- console ----------------
function show(value) {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return `${value.name}: ${value.message}\n${value.stack || ''}`;
  if (value === undefined) return 'undefined';
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}
const print = (...args) => host.log(args.map(show).join(' '));
g.console = { log: print, info: print, warn: print, error: print, debug: print, trace: print };

// ---------------- 定时器 ----------------
let nextId = 1;
export const newTaskId = () => (nextId = (nextId % 0xfffffff0) + 1);
const timers = new Set();

function schedule(fn, ms, args, repeat) {
  const id = newTaskId();
  const run = bind(fn);
  timers.add(id);
  const tick = () => nativeThen.call(host.sleep(id, Math.min(Number(ms) || 0, 2147483647)), () => {
    if (!timers.has(id)) return;
    if (repeat) tick(); else timers.delete(id);
    try { run(...args); } catch (e) { print('定时任务出错:', e); }
  });
  tick();
  return id;
}
g.setTimeout = (fn, ms, ...args) => schedule(fn, ms, args, false);
g.setInterval = (fn, ms, ...args) => schedule(fn, Math.max(Number(ms) || 0, 1), args, true);
g.clearTimeout = g.clearInterval = (id) => { if (timers.delete(id)) host.cancel(id); };
g.setImmediate = (fn, ...args) => schedule(fn, 0, args, false);
g.clearImmediate = g.clearTimeout;
g.queueMicrotask = (fn) => { nativeThen.call(Promise.resolve(), bind(fn)); };
g.performance = { now: () => Date.now() };

// ---------------- Buffer / 文本编解码 ----------------
const nativeToString = Buffer.prototype.toString;
Buffer.prototype.toString = function toString(encoding, start, end) {
  const enc = String(encoding || 'utf8').toLowerCase();
  if (enc === 'utf8' || enc === 'utf-8') {
    return host.decode(this.subarray(start || 0, end ?? this.length), 'utf-8');
  }
  if (enc === 'base64url') {
    return nativeToString.call(this, 'base64', start, end).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  return nativeToString.call(this, encoding, start, end);
};
const nativeFrom = Buffer.from;
Buffer.from = function from(value, encodingOrOffset, length) {
  if (typeof value === 'string' && encodingOrOffset === 'base64url') {
    return nativeFrom.call(Buffer, value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  }
  return nativeFrom.call(Buffer, value, encodingOrOffset, length);
};
g.Buffer = Buffer;

export function toBytes(data, encoding) {
  if (typeof data === 'string') {
    return encoding && !/^utf-?8$/i.test(encoding) ? Buffer.from(data, encoding) : host.utf8Encode(data);
  }
  if (data instanceof Uint8Array) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return host.utf8Encode(String(data));
}

g.TextEncoder = class TextEncoder {
  get encoding() { return 'utf-8'; }
  encode(text = '') { return host.utf8Encode(String(text)); }
};
g.TextDecoder = class TextDecoder {
  constructor(label = 'utf-8') {
    this.encoding = String(label).toLowerCase();
    host.decode(new Uint8Array(0), this.encoding); // 不支持的编码在这里就报错
  }
  decode(data) { return data === undefined ? '' : host.decode(toBytes(data), this.encoding); }
};
g.btoa = (s) => Buffer.from(String(s), 'latin1').toString('base64');
g.atob = (s) => Buffer.from(String(s), 'base64').toString('latin1');

// ---------------- 随机数 ----------------
g.crypto = {
  getRandomValues(view) {
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    bytes.set(host.random(bytes.length));
    return view;
  },
  randomUUID() {
    const b = host.random(16);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  },
};

// ---------------- process ----------------
g.process = {
  env: Object.fromEntries(host.env()),
  cwd: () => host.cwd(),
  chdir: (dir) => host.chdir(String(dir)),
  pid: 1,
  // 引擎不单独暴露堆大小，原版只拿它打日志，这里统一用常驻内存
  memoryUsage: () => { const rss = host.rss(); return { rss, heapUsed: rss, heapTotal: rss, external: 0, arrayBuffers: 0 }; },
  exit: (code) => { throw new Error(`process.exit(${code ?? 0}) 被调用`); },
  platform: 'linux',
  argv: [],
  versions: { node: '22.0.0' },
  on() {}, once() {}, off() {}, emit() {},
  nextTick: (fn, ...args) => g.queueMicrotask(() => fn(...args)),
};
g.global = g;
