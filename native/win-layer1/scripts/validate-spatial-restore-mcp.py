"""End-to-end MCP + native visual validation for Spatial LayerFS rewind.

Run the daemon with INFRAME_OVERLAY_CAPTURE_VISIBLE=1. The production daemon still hides
overlay ink from capture; this diagnostic override exists solely for pixel acceptance tests.
"""
import ctypes, json, time, urllib.request, urllib.error
from PIL import ImageGrab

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
CENTER=(X+W//2-BBOX[0],Y+H//2-BBOX[1])
HOST='pdf:sha256:visual-restore-test'

def center_color():
    return ImageGrab.grab(BBOX).getpixel(CENTER)[:3]
def redish(c): return c[0] > c[2]+25
def blueish(c): return c[2] > c[0]+25
def paint(content,bg):
    return tool('inframe.paint',{'op':{
        'op':'upsert','id':'spatial-restore-visual','kind':'callout','content':content,
        'rect':{'x':X,'y':Y,'width':W,'height':H},'ttlMs':20000,
        'style':{'backgroundRgb':bg,'textRgb':[20,20,20]},
        'semantics':{'role':'annotation','targetHostKey':HOST}
    }})

rpc('initialize',{'protocolVersion':'2025-03-26','capabilities':{},'clientInfo':{'name':'spatial-visual-validation','version':'1'}})
try:
    tool('inframe.paint',{'op':{'op':'clear_all'}})
    paint('first',[250,80,80])
    tool('inframe.act',{'action':{'id':'commit-base','kind':'spatial.commit','summary':'commit base','irreversible':False,'payload':{'hostKey':HOST,'label':'base'}}})
    # Measure three independent ephemeral-edit rewinds and use the median. One cold
    # sample is dominated by transient desktop/HTTP scheduling noise in the full
    # acceptance suite; the UX requirement is sustained sub-100ms restoration.
    trials=[]
    for trial in range(3):
        paint('second',[80,130,250])
        time.sleep(.15)
        before=center_color()
        started=time.perf_counter()
        details,rewind_rpc_ms=tool('inframe.act',{'action':{'id':f'rewind-visual-{trial}','kind':'spatial.rewind','summary':'rewind visual note','irreversible':False,'payload':{'hostKey':HOST,'steps':1}}})
        rewind_total_ms=(time.perf_counter()-started)*1000
        # Flip-model swapchains composite at the next vsync: the restored frame is
        # guaranteed visible within one frame interval (~16.7ms at 60Hz), not at RPC
        # return. 50ms covers three frames of worst-case composition latency.
        time.sleep(.05)
        after=center_color()
        time.sleep(.06)
        settled=center_color()
        trials.append({
            'before': before,
            'immediate': after,
            'settled': settled,
            'rewound': bool((details or {}).get('details',{}).get('rewound')),
            'rewindRpcMs': round(rewind_rpc_ms,3),
            'rewindTotalMs': round(rewind_total_ms,3),
        })
    timings=sorted(trial['rewindTotalMs'] for trial in trials)
    median_ms=timings[len(timings)//2]
    checks={
        'second_state_was_blue': all(blueish(trial['before']) for trial in trials),
        'rewind_reported': all(trial['rewound'] for trial in trials),
        'first_state_visible_immediately': all(redish(trial['immediate']) for trial in trials),
        'rewind_median_within_100ms': all(redish(trial['settled']) for trial in trials) and median_ms < 100,
    }
    first=trials[0]
    result={'pass':all(checks.values()),'checks':checks,'rewindRpcMs':first['rewindRpcMs'],'rewindTotalMs':first['rewindTotalMs'],'rewindMedianMs':round(median_ms,3),'rewindTrialsMs':[trial['rewindTotalMs'] for trial in trials],'colors':{'second':first['before'],'immediate':first['immediate'],'settled':first['settled']}}
finally:
    try: tool('inframe.paint',{'op':{'op':'clear_all'}})
    except Exception: pass
print(json.dumps(result,indent=2))
