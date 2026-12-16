// 对应原版 server.js 的职责：加载配置、热更新、启动后台任务、处理请求。
import './runtime/prelude.js';
import './runtime/web.js';
import dotenv from 'dotenv';
import fs from './shims/fs.js';
import { handleRequestWithTrace } from 'upstream:danmu_api/worker.js';
import { Globals, globals } from 'upstream:danmu_api/configs/globals.js';
import { Envs } from 'upstream:danmu_api/configs/envs.js';
import { initBangumiData, syncBangumiDataLifecycleOnConfigChange } from 'upstream:danmu_api/utils/bangumi-data-util.js';
import { judgeRedisValid, initializePersistentCaches } from 'upstream:danmu_api/utils/redis-util.js';
import { persistFavorites, refreshFavoriteByKeyword } from 'upstream:danmu_api/apis/favorite-api.js';
import { startFavoriteScheduler } from 'upstream:danmu_api/utils/favorite-schedule-util.js';
import { ensureRemoteTitleMapping } from 'upstream:danmu_api/utils/remote-title-mapping-util.js';
import { ensureRemoteAutoMatchMapping } from 'upstream:danmu_api/utils/auto-match-mapping-url-util.js';

const ENV_PATH = `${process.cwd()}/config/.env`;
const systemEnv = { ...process.env };
Envs.systemEnvBackup = systemEnv;

function loadEnv() {
  if (!fs.existsSync(ENV_PATH)) return;
  const text = fs.readFileSync(ENV_PATH, 'utf8');
  // 系统环境变量优先级最高
  Object.assign(process.env, dotenv.parse(text), systemEnv);
  Envs.rawEnvValues = Envs.parseRawEnvText(text);
}

const envStamp = () => {
  try { const s = fs.statSync(ENV_PATH); return `${s.mtimeMs}:${s.size}`; } catch { return ''; }
};

function watchEnv() {
  let last = envStamp();
  setInterval(() => {
    const now = envStamp();
    if (!now || now === last) return;
    last = now;
    try {
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, systemEnv);
      loadEnv();
      console.log('[server] 配置已重新加载');
      globals.reInit();
      void ensureRemoteAutoMatchMapping();
      globals.useBangumiData = String(process.env.USE_BANGUMI_DATA) === 'true';
      syncBangumiDataLifecycleOnConfigChange('node');
    } catch (e) {
      console.log('[server] 重新加载配置失败:', e.message);
    }
  }, 2000);
}

async function initServices(port) {
  globals.deployPlatform = 'node';
  await ensureRemoteTitleMapping();
  await ensureRemoteAutoMatchMapping();
  await judgeRedisValid('/api/v2/favorite/list');
  await initializePersistentCaches('node');
  const refreshUrl = new URL(`http://127.0.0.1:${port}/api/v2/favorite/refresh`);
  await startFavoriteScheduler({
    refresh: (keyword) => refreshFavoriteByKeyword(keyword, refreshUrl, { persist: false }),
    persist: persistFavorites,
  });
}

globalThis.__init = async () => {
  loadEnv();
  Globals.init(process.env);
  watchEnv();
  const configured = Number.parseInt(process.env.DANMU_API_PORT ?? '', 10);
  const port = Number.isNaN(configured) ? 9321 : configured;
  initServices(port).catch((e) => console.log('[server] 后台服务初始化失败:', e.message));
  setTimeout(() => initBangumiData('node', true).catch((e) => console.log(e.message)), 1000);
  return port;
};

globalThis.__serve = async (method, target, headerPairs, body, remoteIp) => {
  const headers = new Headers(headerPairs);
  const proto = String(headers.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase();
  const scheme = proto === 'http' || proto === 'https' ? proto
    : String(process.env.DANMU_API_PUBLIC_PROTO || 'http').trim().toLowerCase() === 'https' ? 'https' : 'http';
  const url = `${scheme}://${headers.get('host') || 'localhost'}${target}`;
  const ip = headers.get('x-forwarded-for')?.split(',')[0].trim() || headers.get('x-real-ip') || remoteIp || 'unknown';
  const hasBody = method === 'POST' || method === 'PUT' || method === 'PATCH';
  const request = new Request(url, { method, headers, body: hasBody && body.length ? body : undefined });
  const response = await handleRequestWithTrace(request, process.env, process.env.SPACE_ID ? 'huggingface' : 'node', ip);
  return {
    status: response.status,
    headers: response.headers._pairs(),
    body: new Uint8Array(await response.arrayBuffer()),
  };
};
