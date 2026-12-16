# 用法: python3 -I run.py <原版目录> <danmu-lite 可执行文件>
import gzip, hashlib, json, os, shutil, subprocess, sys, tempfile, time, urllib.request, urllib.parse

upstream, lite = map(os.path.abspath, sys.argv[1:3])
here = os.path.dirname(os.path.abspath(__file__))
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
env = {'PATH': os.environ['PATH'], 'SOURCE_ORDER': 'custom', 'CUSTOM_SOURCE_API_URL': 'http://127.0.0.1:18999',
       'USE_BANGUMI_DATA': 'false', 'RATE_LIMIT_MAX_REQUESTS': '0', 'DANMU_API_PORT': '19321'}
BASE = 'http://127.0.0.1:19321/87654321'

def call(path, data=None, headers={}):
    req = urllib.request.Request(BASE + path, data=data, headers=headers)
    start = time.perf_counter()
    with opener.open(req, timeout=120) as r:
        body = r.read()
        if r.headers.get('content-encoding') == 'gzip': body = gzip.decompress(body)
        return body, (time.perf_counter() - start) * 1000, r.headers

def rss(pid):
    s = dict(l.split(':', 1) for l in open(f'/proc/{pid}/status').read().splitlines())
    return int(s['VmRSS'].split()[0]) / 1024, int(s['VmHWM'].split()[0]) / 1024

def run(name, cmd):
    d = tempfile.mkdtemp()
    for x in ('danmu_api', 'config_example', 'package.json'):
        src = os.path.join(upstream, x)
        shutil.copytree(src, f'{d}/{x}') if os.path.isdir(src) else shutil.copy(src, d)
    os.symlink(os.path.join(upstream, 'node_modules'), f'{d}/node_modules')
    os.makedirs(f'{d}/config'); open(f'{d}/config/.env', 'w').close()
    t0 = time.perf_counter()
    p = subprocess.Popen(cmd, cwd=d, env={**env, 'HOME': d}, stdout=open(f'{d}/log', 'w'), stderr=subprocess.STDOUT)
    result, out = {}, {}
    try:
        while True:
            try: opener.open(BASE.rsplit('/', 1)[0] + '/favicon.ico', timeout=5); break
            except Exception:
                if time.perf_counter() - t0 > 30: raise
                time.sleep(.02)
        result['启动耗时 ms'] = (time.perf_counter() - t0) * 1000
        time.sleep(3); result['空闲内存 MB'] = rss(p.pid)[0]
        q = urllib.parse.quote('测试动画')
        body, ms, _ = call(f'/api/v2/search/anime?keyword={q}'); out['search'] = json.loads(body); result['搜索 ms'] = ms
        out['search']['animes'].sort(key=lambda x: x['animeId'])
        anime = out['search']['animes'][0]
        body, ms, _ = call(f"/api/v2/bangumi/{anime['bangumiId']}"); out['bangumi'] = json.loads(body); result['分集 ms'] = ms
        eps = out['bangumi']['bangumi']['episodes']
        for label, ep, extra in (('3千条弹幕', eps[0], ''), ('2万条弹幕', eps[11], ''), ('XML 3千条', eps[1], '?format=xml'), ('ASS 3千条', eps[2], '?format=ass')):
            body, ms, h = call(f"/api/v2/comment/{ep['episodeId']}{extra}", headers={'Accept-Encoding': 'gzip'})
            result[f'{label} 首次 ms'] = ms
            out[label] = body
            _, ms2, _ = call(f"/api/v2/comment/{ep['episodeId']}{extra}")
            result[f'{label} 缓存后 ms'] = ms2
        body, ms, _ = call('/api/v2/match', data=json.dumps({'fileName': '测试动画 第1季 S01E03.mkv'}).encode(), headers={'Content-Type': 'application/json'})
        out['match'] = json.loads(body); result['匹配 ms'] = ms
        for i in range(30):
            call(f"/api/v2/comment/{eps[i % 3]['episodeId']}")
        result['压测后内存 MB'], result['内存峰值 MB'] = rss(p.pid)
    finally:
        p.terminate(); p.wait(timeout=10)
        shutil.copy(f'{d}/log', f'/tmp/bench-{name}.log')
    return result, out

mock = subprocess.Popen([sys.executable, '-I', f'{here}/mock.py'])
try:
    time.sleep(.5)
    node, a = run('node', ['node', 'danmu_api/server.js'])
    rust, b = run('lite', [lite, '.'])
finally:
    mock.terminate()
print(f"{'指标':<18}{'Node':>10}{'danmu-lite':>12}")
for k in node: print(f'{k:<18}{node[k]:>10.1f}{rust[k]:>12.1f}')
for tag, o in (('node', a), ('lite', b)):
    for k, v in o.items():
        open(f'/tmp/out-{tag}-{k}', 'wb').write(v if isinstance(v, bytes) else json.dumps(v, ensure_ascii=False, indent=1).encode())
print('\n输出对比:')
def stable(v):
    # episodeId / seasons 编号按处理顺序分配，同样不固定
    if isinstance(v, dict): return {k: stable(x) for k, x in v.items() if k != 'episodeId'}
    if isinstance(v, list): return [stable(x) for x in v]
    return v
for k in ('search', 'bangumi', 'match'): a[k], b[k] = stable(a[k]), stable(b[k])
import re
for k in ('XML 3千条',):
    a[k], b[k] = (re.sub(rb',\d+">', b'">', v) for v in (a[k], b[k]))
for k in a: print(f'  {k}: {"一致" if a[k] == b[k] else "不同"}', len(a[k]) if isinstance(a[k], bytes) else '')
