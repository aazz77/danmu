import json, os, subprocess, sys, tempfile, time, urllib.request, urllib.parse, urllib.error
from concurrent.futures import ThreadPoolExecutor
here = os.path.dirname(os.path.abspath(__file__)); lite = os.path.abspath(sys.argv[1])
op = urllib.request.build_opener(urllib.request.ProxyHandler({}))
d = tempfile.mkdtemp(); B = 'http://127.0.0.1:19322'
def get(path, data=None, headers={}):
    try:
        with op.open(urllib.request.Request(B + path, data=data, headers=headers), timeout=60) as r: return r.status, r.read()
    except urllib.error.HTTPError as e: return e.code, e.read()
def status(pid): return {l.split(':')[0]: l.split()[1] for l in open(f'/proc/{pid}/status') if l.startswith('Vm')}
def cpu(pid): f = open(f'/proc/{pid}/stat').read().rsplit(')', 1)[1].split(); return (int(f[11]) + int(f[12])) / os.sysconf('SC_CLK_TCK')
env = {'PATH': os.environ['PATH'], 'DANMU_API_PORT': '19322', 'SOURCE_ORDER': 'custom', 'CUSTOM_SOURCE_API_URL': 'http://127.0.0.1:18999', 'RATE_LIMIT_MAX_REQUESTS': '0', 'USE_BANGUMI_DATA': 'false'}
mock = subprocess.Popen([sys.executable, '-I', f'{here}/mock.py'])
p = subprocess.Popen([lite, d], env=env, stdout=open(f'{d}/log', 'w'), stderr=subprocess.STDOUT)
try:
    time.sleep(1.5)
    q = urllib.parse.quote('测试动画')
    s, b = get(f'/87654321/api/v2/search/anime?keyword={q}'); print('搜索', s, len(json.loads(b)['animes']))
    aid = json.loads(b)['animes'][0]['bangumiId']
    eps = json.loads(get(f'/87654321/api/v2/bangumi/{aid}')[1])['bangumi']['episodes']
    c0 = cpu(p.pid); time.sleep(5); print('空闲 5 秒 CPU 秒数', round(cpu(p.pid) - c0, 3))
    with ThreadPoolExecutor(16) as ex:
        t = time.time(); codes = list(ex.map(lambda i: get(f"/87654321/api/v2/comment/{eps[i % 3]['episodeId']}")[0], range(300)))
    print('并发 300 次', sorted(set(codes)), f'{time.time() - t:.1f}s', 'RSS', status(p.pid)['VmRSS'])
    for round_ in range(3):
        for i in range(300): get(f"/87654321/api/v2/comment/{eps[i % 3]['episodeId']}{'?format=xml' if i % 2 else ''}")
        print(f'累计第 {round_ + 1} 轮 300 次后 RSS kB', status(p.pid)['VmRSS'])
    print('错误令牌', get('/wrongtoken/api/v2/search/anime?keyword=a')[0])
    open(f'{d}/config/.env', 'a').write('\nLOG_LEVEL=info\n')
    old = env.pop('RATE_LIMIT_MAX_REQUESTS')
    open(f'{d}/config/.env', 'a').write('TOKEN=newtoken123\n'); time.sleep(3)
    print('热更新后 新令牌', get('/newtoken123/api/v2/search/anime?keyword=a')[0], ' 错误令牌', get('/nope/api/v2/search/anime?keyword=a')[0])
    print('超大请求体', end=' ')
    try: print(get('/newtoken123/api/v2/match', data=b'x' * (13 * 1024 * 1024))[0])
    except Exception as e: print('连接被拒', type(e).__name__)
    print('重启前 .cache:', sorted(os.listdir(f'{d}/.cache'))[:8] if os.path.isdir(f'{d}/.cache') else '无')
finally:
    p.terminate(); print('退出码', p.wait(timeout=10)); mock.terminate()
    log = open(f'{d}/log').read()
    print('日志中的异常:', [l[:160] for l in log.splitlines() if 'not a function' in l or 'is not defined' in l or '请求处理失败' in l][:5])
