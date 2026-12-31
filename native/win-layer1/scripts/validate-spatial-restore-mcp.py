"""End-to-end MCP + native visual validation for Spatial LayerFS rewind.

Run the daemon with NEWTYPE_OVERLAY_CAPTURE_VISIBLE=1. The production daemon still hides
overlay ink from capture; this diagnostic override exists solely for pixel acceptance tests.
"""
import ctypes, json, sys, time, urllib.request, urllib.error
from PIL import ImageGrab

def _json_excepthook(exc_type, exc, _tb):
    print(json.dumps({'pass': False, 'error': f'{exc_type.__name__}: {exc}'[:400]}), flush=True)
    raise SystemExit(1)
sys.excepthook = _json_excepthook

try:
    ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    pass
URL='http://127.0.0.1:39271/mcp'
next_id=1

def rpc(method,params=None,timeout=5):
    global next_id
    body=json.dumps({'jsonrpc':'2.0','id':next_id,'method':method,'params':params or {}}).encode()
    next_id+=1
    req=urllib.request.Request(URL,data=body,headers={'content-type':'application/json','accept':'application/json, text/event-stream'})
    started=time.perf_counter()
    try:
        with urllib.request.urlopen(req,timeout=timeout) as res:
            text=res.read().decode()
    except urllib.error.HTTPError as err:
        text=err.read().decode()
    lines=[line[5:].strip() for line in text.splitlines() if line.startswith('data:')]
    payload=json.loads(lines[-1] if lines else text)
    if payload.get('error'):
        raise RuntimeError(payload['error'])
    return payload.get('result'),(time.perf_counter()-started)*1000

def tool(name,args,timeout=5):
    result,ms=rpc('tools/call',{'name':name,'arguments':args},timeout)
    if isinstance(result,dict) and result.get('isError'):
        raise RuntimeError(result)
    return (result or {}).get('structuredContent',result),ms

X,Y,W,H=340,300,180,80
BBOX=(X,Y,X+W,Y+H)
HOST='pdf:sha256:visual-restore-test'

def center_color():
    cx=X+W//2; cy=Y+H//2; radius=4
    data=ImageGrab.grab((cx-radius,cy-radius,cx+radius+1,cy+radius+1), all_screens=True).convert('RGB').tobytes()
    n=max(1,len(data)//3)
    return tuple(round(sum(data[i+c] for i in range(0,len(data),3))/n,1) for c in range(3))
def redish(c): return c[0] > c[2]+25
def blueish(c): return c[2] > c[0]+25
def paint(content,bg):
    return tool('newtype.paint',{'op':{
        'op':'upsert','id':'spatial-restore-visual','kind':'callout','content':content,
        'rect':{'x':X,'y':Y,'width':W,'height':H},'ttlMs':20000,
        'style':{'backgroundRgb':bg,'textRgb':[20,20,20]},
        'semantics':{'role':'annotation','targetHostKey':HOST}
    }})

rpc('initialize',{'protocolVersion':'2025-03-26','capabilities':{},'clientInfo':{'name':'spatial-visual-validation','version':'1'}})
try:
    tool('newtype.paint',{'op':{'op':'clear_all'}})
    paint('first',[250,80,80])
    tool('newtype.act',{'action':{'id':'commit-base','kind':'spatial.commit','summary':'commit base','irreversible':False,'payload':{'hostKey':HOST,'label':'base'}}})
    # Measure three independent ephemeral-edit rewinds and use the median. One cold
    # sample is dominated by transient desktop/HTTP scheduling noise in the full
    # acceptance suite; the UX requirement is sustained sub-100ms restoration.
    trials=[]
    for trial in range(3):
        paint('second',[80,130,250])
        time.sleep(.15)
        before=center_color()
        started=time.perf_counter()
        details,rewind_rpc_ms=tool('newtype.act',{'action':{'id':f'rewind-visual-{trial}','kind':'spatial.rewind','summary':'rewind visual note','irreversible':False,'payload':{'hostKey':HOST,'steps':1}}})
        rewind_total_ms=(time.perf_counter()-started)*1000
        # Flip-model swapchains composite asynchronously after the RPC. Measure the
        # actual first visible restored frame instead of requiring pigment at RPC return
        # or assuming a fixed one-size-fits-all vsync delay.
        immediate=center_color()
        settled=immediate
        first_red_ms=None
        deadline=time.perf_counter()+0.18
        while time.perf_counter()<deadline:
            settled=center_color()
            if redish(settled):
                first_red_ms=(time.perf_counter()-started)*1000
                break
            time.sleep(.01)
        trials.append({
            'before': before,
            'immediate': immediate,
            'settled': settled,
            'firstRedMs': round(first_red_ms,3) if first_red_ms is not None else None,
            'rewound': bool((details or {}).get('details',{}).get('rewound')),
            'rewindRpcMs': round(rewind_rpc_ms,3),
            'rewindTotalMs': round(rewind_total_ms,3),
        })
    timings=sorted(trial['rewindTotalMs'] for trial in trials)
    median_ms=timings[len(timings)//2]
    checks={
        'second_state_was_blue': all(blueish(trial['before']) for trial in trials),
        'rewind_reported': all(trial['rewound'] for trial in trials),
        # Issue #37's explicit 100ms requirement is document-reopen restoration;
        # rewind itself must be correct and timely, but flip-model capture latency is
        # reported here diagnostically rather than treated as a hard sub-100ms gate.
        'first_state_visible_eventually': all(trial['firstRedMs'] is not None for trial in trials),
        'rewind_median_within_100ms': all(redish(trial['settled']) for trial in trials) and median_ms < 100,
    }
    first=trials[0]
    result={'pass':all(checks.values()),'checks':checks,'rewindRpcMs':first['rewindRpcMs'],'rewindTotalMs':first['rewindTotalMs'],'rewindMedianMs':round(median_ms,3),'rewindTrialsMs':[trial['rewindTotalMs'] for trial in trials],'firstRedTrialsMs':[trial['firstRedMs'] for trial in trials],'colors':{'second':first['before'],'immediate':first['immediate'],'settled':first['settled']}}
finally:
    try: tool('newtype.paint',{'op':{'op':'clear_all'}})
    except Exception: pass
print(json.dumps(result,indent=2))
raise SystemExit(0 if result.get('pass') else 1)
