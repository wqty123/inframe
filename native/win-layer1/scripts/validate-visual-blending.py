"""Pixel-level validation that overlay ink blends into the desktop.

Run the daemon with INFRAME_OVERLAY_CAPTURE_VISIBLE=1 for this diagnostic. Production
startup omits that variable and still uses WDA_EXCLUDEFROMCAPTURE.
"""
import ctypes, json, time
import win32file, win32con
from PIL import ImageGrab

try:
    ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    pass
bs = chr(92)
PIPE = bs * 2 + '.' + bs + 'pipe' + bs + 'inframe-layer1-v2'

class Pipe:
    def __init__(self):
        self.h = None
        for _ in range(40):
            try:
                self.h = win32file.CreateFile(PIPE, win32con.GENERIC_READ | win32con.GENERIC_WRITE, 0, None, win32con.OPEN_EXISTING, 0, None)
                break
            except Exception:
                time.sleep(0.1)
        if self.h is None: raise RuntimeError('pipe unavailable')
        self.buf=b''; self.next_id=1
    def read_line(self, timeout=3):
        deadline=time.time()+timeout
        while time.time()<deadline:
            if b'\n' in self.buf:
                line,self.buf=self.buf.split(b'\n',1); return line
            hr,data=win32file.ReadFile(self.h,65536)
            if hr: raise RuntimeError(f'read error {hr}')
            self.buf+=data
        raise TimeoutError('pipe timeout')
    def rpc(self,method,params=None,timeout=3):
        ident=self.next_id; self.next_id+=1
        win32file.WriteFile(self.h,(json.dumps({'jsonrpc':'2.0','id':ident,'method':method,'params':params or {}})+'\n').encode())
        while True:
            msg=json.loads(self.read_line(timeout))
            if msg.get('id')==ident:
                if 'error' in msg: raise RuntimeError(msg['error'])
                return msg.get('result')
    def close(self): win32file.CloseHandle(self.h)

# Fixed physical-pixel probe area. These patches are transient and removed in finally.
X,Y=320,300
CALLOUT={'x':X,'y':Y,'width':170,'height':82}
GLINT={'x':X,'y':Y+130,'width':170,'height':82}
BBOX=(X-110,Y-40,X+220,Y+130+330)

def px(img,x,y): return img.getpixel((x-BBOX[0],y-BBOX[1]))[:3]
def delta(a,b): return max(abs(a[i]-b[i]) for i in range(3))

pipe=Pipe()
try:
    pipe.rpc('layer1.paint',{'op':'clear_all'})
    time.sleep(0.12)
    before=ImageGrab.grab(BBOX)
    pipe.rpc('layer1.paint',{
        'op':'upsert','id':'visual-blend-callout','kind':'callout','content':'blend test',
        'rect':CALLOUT,'ttlMs':5000,
        'style':{'backgroundRgb':[242,238,226],'textRgb':[30,30,28],'accentRgb':[70,120,180]}
    })
    pipe.rpc('layer1.paint',{
        'op':'upsert','id':'visual-blend-glint','kind':'glint','content':'',
        'rect':GLINT,'ttlMs':5000,
        'style':{'accentRgb':[255,235,80]}
    })
    leader_rect={'x':X,'y':Y+260,'width':170,'height':44}
    leader_target=(X-70,Y+230)
    pipe.rpc('layer1.paint',{
        'op':'upsert','id':'visual-blend-leader','kind':'callout','content':'leader test',
        'rect':leader_rect,'ttlMs':5000,'leaderTo':{'x':leader_target[0],'y':leader_target[1]},
        'style':{'backgroundRgb':[242,238,226],'textRgb':[30,30,28],'accentRgb':[220,20,20]}
    })
    time.sleep(0.2)
    after=ImageGrab.grab(BBOX)
    def count_near(rgb,box):
        found=0
        for yy in range(box[1],box[3]):
            for xx in range(box[0],box[2]):
                if delta(px(after,xx,yy),rgb) <= 35:
                    found+=1
        return found
    leader_hits=count_near((220,20,20),(X-80,Y+220,X+180,Y+590))
    checks={
        'outside_patch_unchanged': delta(px(before,X-25,Y-25),px(after,X-25,Y-25)) <= 3,
        'thin_leader_line_visible_outside_callout': leader_hits >= 3,
        'callout_center_visible_surface': delta(px(before,X+85,Y+41),px(after,X+85,Y+41)) >= 8,
        'callout_rounded_corner_transparent': delta(px(before,X+2,Y+2),px(after,X+2,Y+2)) <= 3,
        'glint_border_visible': delta(px(before,X+5,GLINT['y']),px(after,X+5,GLINT['y'])) >= 8,
        'glint_interior_transparent': delta(px(before,X+85,GLINT['y']+41),px(after,X+85,GLINT['y']+41)) <= 3,
    }
    samples={
        'outside':[px(before,X-25,Y-25),px(after,X-25,Y-25)],
        'callout_center':[px(before,X+85,Y+41),px(after,X+85,Y+41)],
        'callout_corner':[px(before,X+2,Y+2),px(after,X+2,Y+2)],
        'glint_border':[px(before,X+5,GLINT['y']),px(after,X+5,GLINT['y'])],
        'glint_center':[px(before,X+85,GLINT['y']+41),px(after,X+85,GLINT['y']+41)],
    }
finally:
    try: pipe.rpc('layer1.paint',{'op':'clear_all'})
    finally: pipe.close()
print(json.dumps({'pass':all(checks.values()),'checks':checks,'samples':samples,'leaderHits':leader_hits},indent=2))
