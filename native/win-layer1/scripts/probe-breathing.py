import json, time
import win32file, win32con
bs = chr(92)
PIPE_PATH = bs * 2 + '.' + bs + 'pipe' + bs + 'inframe-layer1-v2'

class Pipe:
    def __init__(self):
        self.h = None
        for _ in range(30):
            try:
                self.h = win32file.CreateFile(PIPE_PATH, win32con.GENERIC_READ | win32con.GENERIC_WRITE, 0, None, win32con.OPEN_EXISTING, 0, None)
                break
            except Exception:
                time.sleep(0.1)
        if self.h is None:
            raise RuntimeError('pipe unavailable')
        self.buf = b''
        self.next_id = 1
    def read_line(self, timeout=3.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if b'\n' in self.buf:
                line, self.buf = self.buf.split(b'\n', 1)
                return line
            hr, data = win32file.ReadFile(self.h, 65536)
            if hr != 0:
                raise RuntimeError(f'pipe read error {hr}')
            self.buf += data
        raise TimeoutError('pipe timeout')
    def rpc(self, method, params=None, timeout=3.0):
        ident = self.next_id
        self.next_id += 1
        win32file.WriteFile(self.h, (json.dumps({'jsonrpc':'2.0','id':ident,'method':method,'params':params or {}})+'\n').encode())
        while True:
            msg = json.loads(self.read_line(timeout))
            if msg.get('id') == ident:
                if msg.get('error'):
                    raise RuntimeError(f"{msg['error'].get('code')}: {msg['error'].get('message')}")
                return msg.get('result')

pipe = Pipe()
# unanchored glint at fixed position — no fixture needed for the breathing check
op = {'op':'upsert','id':'breath-test','kind':'glint','rect':{'x':600,'y':300,'width':300,'height':120},'content':'','ttlMs':15000,'style':{'backgroundRgb':[80,200,255],'textRgb':[255,255,255]}}
r = pipe.rpc('layer1.paint', op)
print('paint ok:', r)
time.sleep(1.0)
from PIL import ImageGrab
samples = []
for i in range(5):
    img = ImageGrab.grab(bbox=(620, 315, 700, 325))
    data = list(img.getdata())
    lum = sum((px[0]+px[1]+px[2])/3 for px in data)/len(data)
    samples.append(round(lum,1))
    time.sleep(0.55)
print('luma samples over 2.2s:', samples)
spread = max(samples) - min(samples)
print('spread:', round(spread,1), '=> BREATHING' if spread > 4 else '=> STATIC-or-invisible')
pipe.rpc('layer1.paint', {'op':'remove','id':'breath-test'})
