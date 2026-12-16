# 模拟一个兼容弹弹play的弹幕源，供对比测试用
import json, random
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

WORDS = ['哈哈哈', '前方高能', '名场面', '泪目了', '这集太好看了', '爷青回', '打卡', '下次一定', '2333', 'awsl']

def comments(n):
    r = random.Random(7)
    return [{'cid': i, 'p': f'{r.uniform(0, 1400):.2f},{r.choice([1,1,1,4,5])},{r.choice([16777215,16711680,65280])},[custom]',
             'm': r.choice(WORDS) + (str(r.randint(0, 999)) if r.random() < .6 else '')} for i in range(n)]

CACHE = {n: json.dumps({'count': n, 'comments': comments(n)}, ensure_ascii=False).encode() for n in (3000, 20000)}

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        u = urlparse(self.path); q = parse_qs(u.query)
        if u.path.endswith('/search/anime'):
            body = json.dumps({'success': True, 'animes': [{'animeId': 1000 + i, 'bangumiId': str(1000 + i), 'animeTitle': f'测试动画 第{i}季(2026)【TV】',
                    'type': 'tvseries', 'typeDescription': 'TV', 'imageUrl': '', 'startDate': '2026-01-01', 'episodeCount': 12, 'rating': 8, 'isFavorited': False, 'source': 'custom'} for i in range(1, 6)]}, ensure_ascii=False).encode()
        elif '/bangumi/' in u.path:
            aid = u.path.rsplit('/', 1)[1]
            body = json.dumps({'success': True, 'bangumi': {'animeId': int(aid), 'bangumiId': aid, 'animeTitle': '测试动画', 'imageUrl': '', 'isOnAir': False, 'isFavorited': False,
                    'episodes': [{'episodeId': int(aid) * 100 + i, 'episodeTitle': f'第{i}话', 'episodeNumber': str(i)} for i in range(1, 13)]}}, ensure_ascii=False).encode()
        elif '/comment/' in u.path:
            eid = int(u.path.rsplit('/', 1)[1])
            body = CACHE[20000 if eid % 100 == 12 else 3000]
        else:
            self.send_response(404); self.end_headers(); return
        self.send_response(200); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)

ThreadingHTTPServer(('127.0.0.1', 18999), H).serve_forever()
