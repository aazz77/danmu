// 够跑上游测试用的 node:test 子集。
const root = { name: '', tests: [], before: [], after: [], beforeEach: [], afterEach: [], suite: true };
let current = root;

const parse = (name, options, fn) => {
  if (typeof name === 'function') return ['', {}, name];
  if (typeof options === 'function') return [name, {}, options];
  return [name, options || {}, fn];
};
function add(name, options, fn) {
  const [n, o, f] = parse(name, options, fn);
  current.tests.push({ name: n, fn: f, skip: o.skip || o.todo || !f });
}
function describe(name, options, fn) {
  const [n, o, f] = parse(name, options, fn);
  const suite = { name: n, tests: [], before: [], after: [], beforeEach: [], afterEach: [], suite: true, skip: o.skip };
  const parent = current;
  parent.tests.push(suite);
  current = suite;
  try { f?.(); } finally { current = parent; }
}
const test = add;
test.skip = test.todo = (name, options, fn) => { const [n] = parse(name, options, fn); current.tests.push({ name: n, skip: true }); };
test.only = test;
describe.skip = () => {};
describe.only = describe;

function mockFunction(original, implementation) {
  const calls = [];
  let impl = implementation || original || (() => undefined);
  const once = new Map();
  const fn = function (...args) {
    const chosen = once.get(calls.length) || impl;
    const call = { arguments: args, this: this };
    calls.push(call);
    try { return (call.result = chosen.apply(this, args)); } catch (e) { call.error = e; throw e; }
  };
  fn.mock = {
    calls,
    callCount: () => calls.length,
    resetCalls: () => { calls.length = 0; },
    mockImplementation: (next) => { impl = next; },
    mockImplementationOnce: (next, at = calls.length) => { once.set(at, next); },
    restore: () => {},
  };
  return fn;
}
function createTimers(restores) {
  let now = 0; let queue = new Map(); let id = 0; let saved = null;
  const restore = () => { if (saved) { Object.assign(globalThis, saved); saved = null; queue = new Map(); } };
  const add = (fn, ms, args, every) => { queue.set(++id, { fn, args, at: now + Math.max(ms || 0, every ? 1 : 0), every }); return id; };
  return {
    enable(options = {}) {
      const apis = options.apis || ['setTimeout', 'setInterval', 'Date'];
      now = Number(options.now || 0);
      saved = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval, Date: globalThis.Date };
      restores.push(restore);
      if (apis.includes('setTimeout')) { globalThis.setTimeout = (f, ms, ...a) => add(f, ms, a, 0); globalThis.clearTimeout = (t) => queue.delete(t); }
      if (apis.includes('setInterval')) { globalThis.setInterval = (f, ms, ...a) => add(f, ms, a, Math.max(ms, 1)); globalThis.clearInterval = (t) => queue.delete(t); }
      if (apis.includes('Date')) {
        const Real = saved.Date;
        globalThis.Date = class extends Real { constructor(...a) { if (a.length) super(...a); else super(now); } static now() { return now; } };
      }
    },
    tick(ms = 1) {
      const end = now + ms;
      now = end; // 和 Node 22 的 mock 一致：回调里看到的是 tick 结束时刻
      for (;;) {
        const due = [...queue].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        const [key, t] = due;
        if (t.every) t.at += t.every; else queue.delete(key);
        t.fn(...t.args);
      }
      now = end;
    },
    setTime(ms) { now = ms; },
    runAll() { this.tick(Math.max(0, ...[...queue.values()].map((t) => t.at - now))); },
    reset: restore,
  };
}

function createMock() {
  const restores = [];
  return {
    fn: (original, implementation) => mockFunction(original, implementation),
    timers: createTimers(restores),
    method(object, name, implementation) {
      const original = object[name];
      const own = Object.prototype.hasOwnProperty.call(object, name);
      const fn = mockFunction(original, implementation);
      object[name] = fn;
      const restore = () => { if (own) object[name] = original; else delete object[name]; };
      fn.mock.restore = restore;
      restores.push(restore);
      return fn;
    },
    restoreAll() { while (restores.length) restores.pop()(); },
    reset() { this.restoreAll(); },
  };
}
const mock = createMock();

const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;
const results = { pass: [], fail: [], skip: [] };
function withTimeout(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = realSetTimeout(() => reject(new Error('timeout')), ms); })])
    .finally(() => realClearTimeout(timer));
}

async function runOne(item, path, hooks) {
  const name = path ? `${path} > ${item.name}` : item.name;
  if (item.skip) { results.skip.push(name); return; }
  const context = { name: item.name, mock: createMock(), cleanups: [] };
  const subtests = [];
  context.test = (n, o, f) => { const [sn, so, sf] = parse(n, o, f); const p = runOne({ name: sn, fn: sf, skip: so.skip || !sf }, name, hooks); subtests.push(p); return p; };
  context.after = (f) => context.cleanups.push(f);
  context.diagnostic = () => {};
  context.skip = () => {};
  const failedBefore = results.fail.length;
  try {
    for (const hook of hooks.before) await hook(context);
    await withTimeout(Promise.resolve().then(() => (item.fn.length > 1
      ? new Promise((resolve, reject) => item.fn(context, (e) => (e ? reject(e) : resolve())))
      : item.fn(context))), Number(process.env.T || 90000));
    await Promise.all(subtests);
    if (results.fail.length > failedBefore) throw new Error('subtest failed');
    results.pass.push(name);
  } catch (e) {
    results.fail.push([name, `${e?.message || e} ${e?.stack || ''}`.slice(0, 600)]);
  } finally {
    context.mock.restoreAll();
    for (const f of context.cleanups) await f();
    for (const hook of hooks.after) await hook(context);
  }
}

async function runSuite(suite, path, inherited) {
  const name = suite.name ? (path ? `${path} > ${suite.name}` : suite.name) : path;
  const hooks = { before: [...inherited.before, ...suite.beforeEach], after: [...suite.afterEach, ...inherited.after] };
  try {
    for (const f of suite.before) await f();
    for (const item of suite.tests) {
      if (item.suite) { if (!item.skip) await runSuite(item, name, hooks); }
      else await runOne(item, name, hooks);
    }
    for (const f of suite.after) await f();
  } catch (e) {
    results.fail.push([`${name} (suite)`, `${e?.message || e} ${e?.stack || ''}`.slice(0, 600)]);
  }
}

globalThis.__init = async () => {
  await runSuite(root, '', { before: [], after: [] });
  __host.log(`@@RESULT@@${JSON.stringify(results)}`);
  return 0;
};

export const before = (f) => current.before.push(f);
export const after = (f) => current.after.push(f);
export const beforeEach = (f) => current.beforeEach.push(f);
export const afterEach = (f) => current.afterEach.push(f);
export { test, test as it, describe, describe as suite, mock };
export default test;
Object.assign(test, { test, it: test, describe, suite: describe, mock, before, after, beforeEach, afterEach });
