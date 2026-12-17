"""Guided 5-point affine gaze calibration through the live Layer 1 overlay.

Look at each glint until the console advances. The daemon averages the freshest
300ms of raw eye features for every point and persists the fitted affine calibration.
"""
import ctypes, json, sys, time
import win32file, win32con

try:
    ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    pass
bs = chr(92)
PIPE = bs * 2 + '.' + bs + 'pipe' + bs + 'inframe-layer1-v2'

class Pipe:
    def __init__(self):
        self.h = win32file.CreateFile(PIPE, win32con.GENERIC_READ | win32con.GENERIC_WRITE, 0, None, win32con.OPEN_EXISTING, 0, None)
        self.buf=b''; self.next_id=1
    def read_line(self, timeout=4):
        deadline=time.time()+timeout
        while time.time()<deadline:
            if b'\n' in self.buf:
                line,self.buf=self.buf.split(b'\n',1); return line
            hr,data=win32file.ReadFile(self.h,65536)
            if hr: raise RuntimeError(f'read error {hr}')
            self.buf+=data
        raise TimeoutError('pipe timeout')
    def rpc(self,method,params=None,timeout=4):
        ident=self.next_id; self.next_id+=1
        win32file.WriteFile(self.h,(json.dumps({'jsonrpc':'2.0','id':ident,'method':method,'params':params or {}})+'\n').encode())
        while True:
            msg=json.loads(self.read_line(timeout))
            if msg.get('id')==ident:
                if 'error' in msg: raise RuntimeError(msg['error'])
                return msg.get('result')
    def close(self): win32file.CloseHandle(self.h)

def screen_size():
    return (ctypes.windll.user32.GetSystemMetrics(0), ctypes.windll.user32.GetSystemMetrics(1))

pipe=Pipe()
ids=[]
try:
    width,height=screen_size()
    positions=[(.5,.5),(.1,.1),(.9,.1),(.1,.9),(.9,.9)]
    points=[]
    rounds=int(sys.argv[1]) if len(sys.argv)>1 else 3
    print(f'Look at each highlighted point. Keep your head still while it is shown. {rounds} rounds.', flush=True)
    step=0
    for round_index in range(rounds):
        for index,(xn,yn) in enumerate(positions,1):
            step+=1
            x=round(xn*width); y=round(yn*height)
            target_id=f'gaze-calibration-target-{round_index}-{index}'
            ids.append(target_id)
            pipe.rpc('layer1.paint',{
                'op':'upsert','id':target_id,'kind':'glint','content':'',
                'rect':{'x':x-16,'y':y-16,'width':32,'height':32},'ttlMs':3000,'zIndex':20000,
                'style':{'accentRgb':[255,235,80]},
            })
            print(f'round {round_index+1}/{rounds} point {index}/5: look at ({xn:.1f}, {yn:.1f})', flush=True)
            time.sleep(1.4)
            result=None
            for attempt in range(4):
                try:
                    result=pipe.rpc('layer1.ai.captureGazeCalibrationPoint',{
                        'screenXNorm':xn,'screenYNorm':yn,'maxAgeMs':900,
                    })
                    break
                except Exception:
                    time.sleep(.4)
            if result is not None:
                points.append(result['point'])
                print(f"  captured confidence={result['confidence']:.2f} eye=({result['point']['eyeXNorm']:+.4f},{result['point']['eyeYNorm']:+.4f})", flush=True)
            else:
                print('  skipped: no fresh sample in dwell', flush=True)
            pipe.rpc('layer1.paint',{'op':'remove','id':target_id})
            time.sleep(.2)
    by_target={}
    for pt in points:
        key=(round(pt['screenXNorm'],2), round(pt['screenYNorm'],2))
        by_target.setdefault(key, []).append(pt)
    averaged=[]
    for (xn,yn), group in by_target.items():
        averaged.append({
            'screenXNorm':xn,'screenYNorm':yn,
            'eyeXNorm':sum(g['eyeXNorm'] for g in group)/len(group),
            'eyeYNorm':sum(g['eyeYNorm'] for g in group)/len(group),
            'confidence':sum(g.get('confidence',0) for g in group)/len(group),
        })
    xs=[p['eyeXNorm'] for p in averaged]; ys=[p['eyeYNorm'] for p in averaged]
    print(f'feature ranges: X={max(xs)-min(xs):.4f} Y={max(ys)-min(ys):.4f} from {len(points)} samples/{len(averaged)} targets', flush=True)
    calibration=pipe.rpc('layer1.ai.calibrateGaze',{'points':averaged})['calibration']
    print(json.dumps({'pass':True,'points':averaged,'calibration':calibration},indent=2), flush=True)
finally:
    for target_id in ids:
        try: pipe.rpc('layer1.paint',{'op':'remove','id':target_id})
        except Exception: pass
    pipe.close()
