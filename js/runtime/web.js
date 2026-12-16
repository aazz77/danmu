// fetch / Request / Response / Headers / AbortController 等 Web 接口。
import { toBytes, newTaskId } from './prelude.js';

const host = globalThis.__host;

class AbortSignal {
  constructor() { this.aborted = false; this.reason = undefined; this.onabort = null; this._listeners = new Set(); }
  addEventListener(type, fn) { if (type === 'abort') this._listeners.add(fn); }
  removeEventListener(type, fn) { if (type === 'abort') this._listeners.delete(fn); }
  throwIfAborted() { if (this.aborted) throw this.reason; }
  _abort(reason) {
    if (this.aborted) return;
    this.aborted = true;
    this.reason = reason ?? new DOMException('This operation was aborted', 'AbortError');
    const event = { type: 'abort', target: this };
    const listeners = [...this._listeners];
    this._listeners.clear();
    this.onabort?.(event);
    for (const fn of listeners) typeof fn === 'function' ? fn.call(this, event) : fn.handleEvent(event);
  }
  static abort(reason) { const s = new AbortSignal(); s._abort(reason); return s; }
  static timeout(ms) {
    const s = new AbortSignal();
    setTimeout(() => s._abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), ms);
    return s;
  }
  static any(signals) {
    const s = new AbortSignal();
    for (const source of signals) {
      if (source.aborted) { s._abort(source.reason); break; }
      source.addEventListener('abort', () => s._abort(source.reason));
    }
    return s;
  }
}
class AbortController {
  constructor() { this.signal = new AbortSignal(); }
  abort(reason) { this.signal._abort(reason); }
}

class Headers {
  constructor(init) {
    this._map = new Map();
    if (!init) return;
    if (init instanceof Headers) init._map.forEach((v, k) => this._map.set(k, [...v]));
    else if (Array.isArray(init)) for (const [k, v] of init) this.append(k, v);
    else if (typeof init.forEach === 'function') init.forEach((v, k) => this.append(k, v));
    else for (const k of Object.keys(init)) if (init[k] !== undefined) this.append(k, init[k]);
  }
  append(name, value) {
    const key = String(name).toLowerCase();
    const list = this._map.get(key);
    const text = String(value).trim();
    if (list) list.push(text); else this._map.set(key, [text]);
  }
  set(name, value) { this._map.set(String(name).toLowerCase(), [String(value).trim()]); }
  get(name) { const v = this._map.get(String(name).toLowerCase()); return v ? v.join(', ') : null; }
  has(name) { return this._map.has(String(name).toLowerCase()); }
  delete(name) { this._map.delete(String(name).toLowerCase()); }
  getSetCookie() { return [...(this._map.get('set-cookie') || [])]; }
  _pairs() {
    const out = [];
    for (const key of [...this._map.keys()].sort()) {
      if (key === 'set-cookie') for (const v of this._map.get(key)) out.push([key, v]);
      else out.push([key, this._map.get(key).join(', ')]);
    }
    return out;
  }
  forEach(fn, self) { for (const [k, v] of this._pairs()) fn.call(self, v, k, this); }
  *entries() { yield* this._pairs(); }
  *keys() { for (const [k] of this._pairs()) yield k; }
  *values() { for (const [, v] of this._pairs()) yield v; }
  [Symbol.iterator]() { return this.entries(); }
}

class Blob {
  constructor(parts = [], options = {}) {
    this._bytes = Buffer.concat(parts.map((p) => Buffer.from(p instanceof Blob ? p._bytes : toBytes(p))));
    this.type = options.type || '';
  }
  get size() { return this._bytes.length; }
  arrayBuffer() { return Promise.resolve(copyBuffer(this._bytes)); }
  text() { return Promise.resolve(host.decode(this._bytes, 'utf-8')); }
}
class File extends Blob {
  constructor(parts, name, options = {}) { super(parts, options); this.name = name; this.lastModified = Date.now(); }
}

class FormData {
  constructor() { this._list = []; }
  append(name, value, filename) {
    if (value instanceof Blob && !(value instanceof File)) value = new File([value], filename || 'blob', { type: value.type });
    this._list.push([String(name), value instanceof Blob ? value : String(value)]);
  }
  set(name, value, filename) { this.delete(name); this.append(name, value, filename); }
  get(name) { const e = this._list.find(([n]) => n === name); return e ? e[1] : null; }
  getAll(name) { return this._list.filter(([n]) => n === name).map(([, v]) => v); }
  has(name) { return this._list.some(([n]) => n === name); }
  delete(name) { this._list = this._list.filter(([n]) => n !== name); }
  forEach(fn) { for (const [n, v] of this._list) fn(v, n, this); }
  *entries() { yield* this._list; }
  [Symbol.iterator]() { return this.entries(); }
}

const copyBuffer = (bytes) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

function encodeBody(body, headers) {
  if (body === null || body === undefined) return null;
  const setType = (type) => { if (type && !headers.has('content-type')) headers.set('content-type', type); };
  if (typeof body === 'string') { setType('text/plain;charset=UTF-8'); return toBytes(body); }
  if (body instanceof URLSearchParams) { setType('application/x-www-form-urlencoded;charset=UTF-8'); return toBytes(body.toString()); }
  if (body instanceof Blob) { setType(body.type); return body._bytes; }
  if (body instanceof FormData) {
    const boundary = `----danmulite${crypto.randomUUID()}`;
    const parts = [];
    for (const [name, value] of body) {
      const isFile = value instanceof Blob;
      parts.push(toBytes(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"${isFile ? `; filename="${value.name}"\r\nContent-Type: ${value.type || 'application/octet-stream'}` : ''}\r\n\r\n`));
      parts.push(isFile ? value._bytes : toBytes(value), toBytes('\r\n'));
    }
    parts.push(toBytes(`--${boundary}--\r\n`));
    headers.set('content-type', `multipart/form-data; boundary=${boundary}`);
    return Buffer.concat(parts.map((p) => Buffer.from(p)));
  }
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return toBytes(body);
  setType('text/plain;charset=UTF-8');
  return toBytes(String(body));
}

function parseMultipart(bytes, boundary) {
  const form = new FormData();
  const data = Buffer.from(bytes);
  const marker = Buffer.from(`--${boundary}`);
  let at = data.indexOf(marker);
  while (at >= 0) {
    let start = at + marker.length;
    if (data[start] === 45 && data[start + 1] === 45) break;
    start += 2;
    const headEnd = data.indexOf('\r\n\r\n', start);
    const next = data.indexOf(marker, headEnd + 4);
    if (headEnd < 0 || next < 0) break;
    const head = data.subarray(start, headEnd).toString('utf8');
    const content = data.subarray(headEnd + 4, next - 2);
    const name = /[;\s]name="([^"]*)"/i.exec(head)?.[1];
    const filename = /filename="([^"]*)"/i.exec(head)?.[1];
    if (name !== undefined) {
      if (filename === undefined) form.append(name, content.toString('utf8'));
      else form.append(name, new File([content], filename, { type: /content-type:\s*([^\r\n]+)/i.exec(head)?.[1] || '' }));
    }
    at = next;
  }
  return form;
}

class Body {
  _init(body, headers) { this._body = encodeBody(body, headers); this.bodyUsed = false; }
  // 只用来表示“有没有响应体”；没有 getReader，原版代码会退回整体读取
  get body() { return this._body === null ? null : {}; }
  _take() { this.bodyUsed = true; return this._body || new Uint8Array(0); }
  arrayBuffer() { return Promise.resolve(copyBuffer(this._take())); }
  text() { return new Promise((resolve) => resolve(host.decode(this._take(), 'utf-8'))); }
  json() { return this.text().then(JSON.parse); }
  blob() { return Promise.resolve(new Blob([this._take()], { type: this.headers.get('content-type') || '' })); }
  formData() {
    return new Promise((resolve) => {
      const type = this.headers.get('content-type') || '';
      const boundary = /boundary="?([^";]+)"?/i.exec(type)?.[1];
      if (type.includes('multipart/form-data') && boundary) return resolve(parseMultipart(this._take(), boundary));
      if (type.includes('application/x-www-form-urlencoded')) {
        const form = new FormData();
        for (const [k, v] of new URLSearchParams(host.decode(this._take(), 'utf-8'))) form.append(k, v);
        return resolve(form);
      }
      throw new TypeError('Content-Type was not a form type');
    });
  }
}

class Request extends Body {
  constructor(input, init = {}) {
    super();
    const from = input instanceof Request ? input : null;
    this.url = new URL(from ? from.url : String(input)).href;
    this.method = String(init.method || from?.method || 'GET').toUpperCase();
    this.headers = new Headers(init.headers || from?.headers);
    this.redirect = init.redirect || from?.redirect || 'follow';
    this.signal = init.signal || from?.signal || new AbortSignal();
    this._init(init.body !== undefined ? init.body : from?._body, this.headers);
  }
  clone() { return new Request(this); }
}

class Response extends Body {
  constructor(body = null, init = {}) {
    super();
    this.status = init.status ?? 200;
    this.statusText = init.statusText || '';
    this.headers = new Headers(init.headers);
    this.url = '';
    this.redirected = false;
    this._init(body, this.headers);
  }
  get ok() { return this.status >= 200 && this.status < 300; }
  clone() {
    const copy = new Response(this._body, { status: this.status, statusText: this.statusText, headers: this.headers });
    copy.url = this.url;
    copy.redirected = this.redirected;
    return copy;
  }
  static json(data, init = {}) {
    const headers = new Headers(init.headers);
    if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    return new Response(JSON.stringify(data), { ...init, headers });
  }
  static redirect(url, status = 302) { return new Response(null, { status, headers: { location: url } }); }
}

// 原版把正向代理请求发给自己的 5321 端口，这里直接走代理，不再另开端口
const PROXY_PREFIX = 'http://127.0.0.1:5321/proxy?url=';
const forwardProxy = () => String(process.env.PROXY_URL || '').split(',').map((s) => s.trim())
  .find((s) => s && !/^@/.test(s) && !/^[\w-]+@http/i.test(s)) || '';

function fetch(input, init = {}) {
  return new Promise((resolve, reject) => {
    const request = new Request(input, init);
    let url = request.url;
    let proxy = '';
    if (url.startsWith(PROXY_PREFIX)) {
      url = new URL(url).searchParams.get('url');
      proxy = forwardProxy();
    }
    if (!/^https?:/i.test(url)) throw new TypeError(`fetch failed: unsupported URL ${url}`);
    const { signal } = request;
    if (signal.aborted) return reject(signal.reason);

    const headers = request.headers;
    if (!headers.has('accept')) headers.set('accept', '*/*');
    if (!headers.has('user-agent')) headers.set('user-agent', 'node');

    const id = newTaskId();
    const onAbort = () => { host.cancel(id); reject(signal.reason); };
    signal.addEventListener('abort', onAbort);
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    host.fetch(id, request.method, url, headers._pairs(), hasBody ? request._body : undefined,
      request.redirect === 'manual', proxy).then((result) => {
      signal.removeEventListener('abort', onAbort);
      if (result.error !== undefined) {
        const error = new TypeError(`fetch failed: ${result.error}`);
        error.cause = Object.assign(new Error(result.error), { code: result.errorCode });
        return reject(error);
      }
      const response = new Response(null, { status: result.status, statusText: result.statusText, headers: result.headers });
      response._body = result.body;
      response.url = result.url;
      response.redirected = result.url !== url;
      resolve(response);
    }, reject);
  });
}

Object.assign(globalThis, { AbortController, AbortSignal, Headers, Request, Response, Blob, File, FormData, fetch });
export { Headers, Request, Response, Blob, File, FormData, fetch };
