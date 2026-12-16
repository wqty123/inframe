"""Acceptance harness for automatic semantic-document reopen restoration.

Creates a controlled host window, annotates it through MCP, commits the spatial workspace,
destroys/recreates the same logical document window with a new HWND, then verifies the
runtime remounts the branch and rebinds the anchor within 100ms of foreground restoration.
"""
import ctypes, json, time, urllib.request, urllib.error, tkinter as tk
import win32gui, win32con
from PIL import ImageGrab

try:
    ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    pass
user32=ctypes.windll.user32
URL='http://127.0.0.1:39271/mcp'
next_id=1

def rpc(method,params=None,timeout=5):
    global next_id
    body=json.dumps({'jsonrpc':'2.0','id':next_id,'method':method,'params':params or {}}).encode(); next_id+=1
    req=urllib.request.Request(URL,data=body,headers={'content-type':'application/json','accept':'application/json, text/event-stream'})
    try:
        with urllib.request.urlopen(req,timeout=timeout) as res: text=res.read().decode()
    except urllib.error.HTTPError as err: text=err.read().decode()
    lines=[line[5:].strip() for line in text.splitlines() if line.startswith('data:')]
    payload=json.loads(lines[-1] if lines else text)
    if payload.get('error'): raise RuntimeError(payload['error'])
    return payload.get('result')

def tool(name,args,timeout=5):
    result=rpc('tools/call',{'name':name,'arguments':args},timeout)
    if isinstance(result,dict) and result.get('isError'): raise RuntimeError(result)
    return (result or {}).get('structuredContent',result)

def foreground(hwnd):
    win32gui.ShowWindow(hwnd,win32con.SW_RESTORE)
    try:
        kernel32=ctypes.windll.kernel32
        current=kernel32.GetCurrentThreadId()
        fg=user32.GetForegroundWindow()
        fg_thread=user32.GetWindowThreadProcessId(fg,None)
        attached=False
        if fg_thread and fg_thread!=current: attached=bool(user32.AttachThreadInput(current,fg_thread,True))
        try:
            user32.BringWindowToTop(hwnd); user32.SetForegroundWindow(hwnd)
        finally:
            if attached: user32.AttachThreadInput(current,fg_thread,False)
    except Exception:
        try: win32gui.SetForegroundWindow(hwnd)
        except Exception: pass

TITLE='inframe-reopen-acceptance.pdf - TestReader'
HOSTKEY='uia-host:TkTopLevel:'+TITLE
X,Y,W,H=760,340,360,240

def create_host():
    root=tk.Tk()
    root.title(TITLE); root.geometry(f'{W}x{H}+{X}+{Y}'); root.configure(bg='white')
    label=tk.Label(root,text='reopen acceptance host',bg='white',fg='black')
    label.place(x=30,y=30)
    root.update(); time.sleep(.08)
    hwnd=win32gui.FindWindow(None,TITLE)
    foreground(hwnd); root.update(); time.sleep(.08)
    return root,hwnd

def find_overlay(obs):
    return next((op for op in obs.get('activeOverlays',[]) if op.get('id')=='reopen-note'),None)

rpc('initialize',{'protocolVersion':'2025-03-26','capabilities':{},'clientInfo':{'name':'reopen-validation','version':'1'}})
root=None
result={}
try:
    tool('inframe.paint',{'op':{'op':'clear_all'}})
    root,old_hwnd=create_host()
    tool('inframe.paint',{'op':{
        'op':'upsert','id':'reopen-note','kind':'callout','content':'restored','rect':{'x':0,'y':0,'width':120,'height':50},'ttlMs':60000,
        'style':{'backgroundRgb':[250,90,90],'textRgb':[20,20,20]},
        'anchor':{'hwnd':old_hwnd,'rect':{'x':.1,'y':.1,'width':.4,'height':.2},'coordinateSpace':'clientNormalized'}
    }})
    tool('inframe.act',{'action':{'id':'commit-reopen','kind':'spatial.commit','summary':'commit reopen annotation','irreversible':False,'payload':{'hostKey':HOSTKEY,'label':'base'}}})
    root.destroy(); root=None
    time.sleep(.24)  # foreground must move to another host so the connector observes the transition
    root,new_hwnd=create_host()
    started=time.perf_counter()
    rebound=None; elapsed_ms=None
    while time.perf_counter()-started < .5:
        obs=tool('inframe.observe',{})
        overlay=find_overlay(obs)
        if overlay and overlay.get('anchor',{}).get('hwnd')==new_hwnd:
            rebound=overlay; elapsed_ms=(time.perf_counter()-started)*1000; break
        time.sleep(.025)
    # center of normalized anchor rect in the host client area
    client=win32gui.GetClientRect(new_hwnd); cx0,cy0=win32gui.ClientToScreen(new_hwnd,(0,0))
    cw,ch=client[2]-client[0],client[3]-client[1]
    px=int(cx0+cw*(.1+.4/2)); py=int(cy0+ch*(.1+.2/2))
    time.sleep(.04)
    color=ImageGrab.grab((px,py,px+1,py+1)).getpixel((0,0))[:3]
    checks={
        'new_hwnd_differs': new_hwnd != old_hwnd,
        'semantic_workspace_exists': bool(rebound),
        'anchor_rebound_to_new_hwnd': bool(rebound and rebound.get('anchor',{}).get('hostKey')==HOSTKEY),
        'restore_under_100ms': elapsed_ms is not None and elapsed_ms < 100,
        'restored_surface_visible': color[0] > color[2]+25,
    }
    result={'pass':all(checks.values()),'checks':checks,'oldHwnd':old_hwnd,'newHwnd':new_hwnd,'restoreMs':None if elapsed_ms is None else round(elapsed_ms,3),'pixel':color,'overlay':rebound}
finally:
    try: tool('inframe.paint',{'op':{'op':'clear_all'}})
    except Exception: pass
    try:
        if root: root.destroy()
    except Exception: pass
print(json.dumps(result,indent=2))
