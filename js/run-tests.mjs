// 把上游测试分别放到 Node 和 danmu-lite 里跑，逐条对比结果。
import * as esbuild from 'esbuild';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { plugin, options } from './build.mjs';

const here = path.dirname(new URL(import.meta.url).pathname);
const upstream = path.resolve(process.env.UPSTREAM || path.join(here, '../upstream/app'));
const binary = path.resolve(process.env.BIN || path.join(here, '../target/release/danmu-lite'));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-test-'));
const env = { PATH: process.env.PATH, HOME: work };

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.test.js') ? [path.join(dir, e.name)] : []);
// ONLY=子串 只跑匹配的文件；KEEP=1 保留最后一个打包结果便于排查
const files = walk(path.join(upstream, 'danmu_api/tests')).sort().filter((f) => !process.env.ONLY || f.includes(process.env.ONLY));

// 只有测试代码用到的 Node 模块：给个占位，让文件能加载，用到的那几条测试单独失败
const stubs = {
  vm: ['runInNewContext', 'runInContext', 'createContext', 'Script', 'SourceTextModule'],
  child_process: ['spawnSync', 'spawn', 'execFileSync', 'execFile', 'execSync', 'exec', 'fork'],
  stream: ['Readable', 'Writable', 'PassThrough', 'Transform'],
  events: ['EventEmitter', 'once'],
  module: ['createRequire'],
  zlib: ['gzipSync', 'deflateSync', 'deflateRawSync', 'brotliCompressSync', 'inflateSync', 'gunzipSync'],
  'timers/promises': ['setTimeout', 'setImmediate'],
};
const testPlugin = {
  name: 'tests',
  setup(build) {
    build.onResolve({ filter: /^(node:)?(vm|child_process|stream|events|module|zlib|timers\/promises)$/ }, (a) => ({ path: a.path.replace('node:', ''), namespace: 'stub' }));
    build.onLoad({ filter: /^stream$/, namespace: 'stub' }, () => ({ contents: 'export const Readable = { from: (source) => source }; export default { Readable };' }));
    build.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({
      contents: stubs[a.path].map((n) => `export function ${n}() { throw new Error('测试专用模块未实现: ${a.path}.${n}'); }`).join('\n') + `\nexport default { ${stubs[a.path].join(', ')} };`,
    }));
    build.onResolve({ filter: /rex-jsc-cases/ }, () => ({ path: 'none', namespace: 'stub-empty' }));
    build.onLoad({ filter: /.*/, namespace: 'stub-empty' }, () => ({ contents: 'export default {};' }));
    build.onResolve({ filter: /^(node:)?test$/ }, () => ({ path: path.join(here, 'shims/test.js') }));
    build.onResolve({ filter: /^(node:)?assert(\/strict)?$/ }, (a) => ({ path: a.path.endsWith('strict') ? 'strict' : 'loose', namespace: 'assert' }));
    build.onLoad({ filter: /.*/, namespace: 'assert' }, (a) => ({
      contents: `const a = require('assert/'); module.exports = ${a.path === 'strict' ? 'a.strict' : 'a'};`, resolveDir: here,
    }));
  },
};

const rows = [];
for (const file of files) {
  const name = path.relative(path.join(upstream, 'danmu_api/tests'), file);
  // 每次用一份干净的副本，避免测试写出的缓存互相影响
  const copy = () => { const d = fs.mkdtempSync(path.join(work, 'c-')); fs.cpSync(path.join(upstream, 'danmu_api'), path.join(d, 'danmu_api'), { recursive: true });
    fs.symlinkSync(path.join(upstream, 'node_modules'), path.join(d, 'node_modules')); fs.copyFileSync(path.join(upstream, 'package.json'), path.join(d, 'package.json')); return d; };

  const node = spawnSync('node', ['--test', '--test-reporter=tap', path.join('danmu_api/tests', name)], { cwd: copy(), env, encoding: 'utf8', timeout: 120000, maxBuffer: 1 << 28 });
  const count = (key) => Number(new RegExp(`^# ${key} (\\d+)`, 'm').exec(node.stdout)?.[1] || 0);

  let lite = null;
  let loadError = '';
  try {
    const out = path.join(work, 'bundle.js');
    await esbuild.build({ ...options, entryPoints: [file], outfile: out, inject: [path.join(here, 'test-inject.js')], plugins: [testPlugin, plugin], logLevel: 'silent' });
    if (process.env.KEEP) fs.copyFileSync(out, '/tmp/one.js');
    const run = spawnSync(binary, ['--run', out], { cwd: copy(), env, encoding: 'utf8', timeout: 120000, maxBuffer: 1 << 28 });
    const line = run.stdout.split('\n').find((l) => l.startsWith('@@RESULT@@'));
    if (process.env.KEEP) fs.writeFileSync('/tmp/one.log', run.stdout + run.stderr);
    if (line) lite = JSON.parse(line.slice(10));
    else loadError = (run.stderr || run.stdout.slice(-300) || `signal ${run.signal}`).trim().slice(0, 300);
  } catch (e) { loadError = String(e.message).slice(0, 300); }

  rows.push({ name, node: { pass: count('pass'), fail: count('fail') }, lite, loadError });
  console.log(`${name}: node ${count('pass')}/${count('fail')}  lite ${lite ? `${lite.pass.length}/${lite.fail.length}` : 'LOAD-ERROR ' + loadError}`);
}
fs.writeFileSync(path.join(os.tmpdir(), process.env.ONLY ? 'dl-one.json' : 'dl-results.json'), JSON.stringify(rows));
const sum = (f) => rows.reduce((n, r) => n + f(r), 0);
console.log(`\n合计 通过/失败  node ${sum((r) => r.node.pass)}/${sum((r) => r.node.fail)}  lite ${sum((r) => r.lite?.pass.length || 0)}/${sum((r) => r.lite?.fail.length || 0)}  无法加载 ${rows.filter((r) => !r.lite).length}/${rows.length}`);
fs.rmSync(work, { recursive: true, force: true });
