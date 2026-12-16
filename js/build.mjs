// 把原版 worker.js 和适配层打成一个给 QuickJS 执行的脚本。
// 用法: UPSTREAM=原版项目目录 node build.mjs   （含 danmu_api/、node_modules/、config_example/）
import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const upstream = path.resolve(process.env.UPSTREAM || path.join(here, '../upstream/app'));
const shim = (name) => path.join(here, 'shims', `${name}.js`);

const modules = {
  path: 'path', fs: 'fs', 'fs/promises': 'fs-promises', crypto: 'crypto', url: 'url',
  http: 'http', https: 'http', async_hooks: 'async_hooks', 'stream/promises': 'stream-promises',
};
const packages = { 'node-fetch': 'node-fetch', 'brotli/decompress.js': 'brotli', redis: 'redis', esbuild: 'empty', os: 'os',
  // 只有存储压缩用得到 zstd，它加载时要求 WebAssembly；弹幕输出不经过这条路径
  '@bokuweb/zstd-wasm': 'zstd' };

export const plugin = {
  name: 'danmu-lite',
  setup(build) {
    build.onResolve({ filter: /.*/ }, (args) => {
      if (args.path.startsWith('upstream:')) return { path: path.join(upstream, args.path.slice(9)) };
      const bare = args.path.replace(/^node:/, '');
      if (modules[bare]) return { path: shim(modules[bare]) };
      if (packages[bare]) return { path: shim(packages[bare]) };
      return undefined;
    });
    // 原版用 import.meta.url 定位配置目录：换成数据目录下的同名相对路径
    build.onLoad({ filter: /danmu_api[\\/].*\.js$/ }, (args) => {
      const source = fs.readFileSync(args.path, 'utf8');
      if (!source.includes('import.meta.url')) return undefined;
      const relative = path.relative(upstream, args.path).split(path.sep).join('/');
      return { contents: source.replaceAll('import.meta.url', `("file://" + process.cwd() + "/${relative}")`), loader: 'js' };
    });
  },
};

export const options = {
  bundle: true,
  format: 'iife',
  platform: 'neutral',
  // 按 Node 的规则解析依赖，require() 才不会拿到 ESM 版本
  mainFields: ['main', 'module'],
  conditions: ['node'],
  nodePaths: [path.join(upstream, 'node_modules'), path.join(here, 'node_modules')],
  // 转成 generator + Promise.then，AsyncLocalStorage 才能在 JS 层实现
  supported: { 'async-await': false, 'async-generator': false, 'for-await': false },
  keepNames: true,
  charset: 'utf8',
  logLevel: 'warning',
};

if (import.meta.url === `file://${process.argv[1]}`) {
  await esbuild.build({
    ...options,
    entryPoints: [path.join(here, 'entry.js')],
    outfile: path.join(here, 'dist/app.js'),
    minifyWhitespace: true,
    minifySyntax: true,
    plugins: [plugin],
  });
  fs.copyFileSync(path.join(upstream, 'config_example/.env.example'), path.join(here, 'dist/env.example'));
  console.log(`dist/app.js ${(fs.statSync(path.join(here, 'dist/app.js')).size / 1048576).toFixed(1)} MB`);
}
