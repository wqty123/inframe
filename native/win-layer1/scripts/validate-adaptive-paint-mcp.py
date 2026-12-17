"""Validates cursor-driven paper/background adaptive overlay styling through real MCP+WGC sampling."""
import ctypes, json, time, urllib.request, urllib.error, tkinter as tk
import win32gui, win32api, win32con

try:
    ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    pass
URL='http://127.0.0.1:39271/mcp'; next_id=1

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

def lum(rgb):
    return 0.2126*rgb[0]+0.7152*rgb[1]+0.0722*rgb[2]

def paint_at(pid,x,y):
    return tool('inframe.paint',{'op':{'op':'upsert','id':pid,'kind':'callout','content':pid,'rect':{'x':x-60,'y':y-24,'width':120,'height':48},'ttlMs':10000}})

def style_of(obs,pid):
    return next((op.get('style') for op in obs.get('activeOverlays',[]) if op.get('id')==pid),None)

def wait_style(pid,timeout=1.8):
    """Paint commits asynchronously through MCP→runtime→native. Poll briefly rather
    than treating one early observe snapshot as a missing surface."""
    deadline=time.time()+timeout
    obs={}
    style=None
    while time.time()<deadline:
        obs=tool('inframe.observe',{})
        style=style_of(obs,pid)
        if style is not None:
            break
        time.sleep(.1)
    return obs,style

rpc('initialize',{'protocolVersion':'2025-03-26','capabilities':{},'clientInfo':{'name':'adaptive-validation','version':'1'}})
old_pos=win32api.GetCursorPos()

def foreground(hwnd):
    try:
        kernel32=ctypes.windll.kernel32; user32=ctypes.windll.user32
        current=kernel32.GetCurrentThreadId(); fg=user32.GetForegroundWindow()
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

root=tk.Tk(); title='inframe-adaptive-host'; root.title(title); root.geometry('500x360+700+300'); root.configure(bg='white'); root.update()
hwnd=win32gui.FindWindow(None,title)
foreground(hwnd); root.update(); time.sleep(.12)
client=win32gui.GetClientRect(hwnd); x0,y0=win32gui.ClientToScreen(hwnd,(0,0))
cx=x0+(client[2]-client[0])//2; cy=y0+(client[3]-client[1])//2
try:
    tool('inframe.paint',{'op':{'op':'clear_all'}})
    win32api.SetCursorPos((cx,cy)); root.update(); time.sleep(.55)
    paint_at('adaptive-white',cx,cy)
    _white_obs,white_style=wait_style('adaptive-white')
    root.configure(bg='#181c20')
    for child in root.winfo_children(): child.configure(bg='#181c20',fg='white')
    foreground(hwnd); win32api.SetCursorPos((cx+1,cy)); root.update(); time.sleep(.55)
    paint_at('adaptive-dark',cx+1,cy)
    _dark_obs,dark_style=wait_style('adaptive-dark')
    root.configure(bg='#f0dcb4')
    foreground(hwnd); win32api.SetCursorPos((cx+2,cy)); root.update(); time.sleep(.55)
    paint_at('adaptive-sepia',cx+2,cy)
    obs,sepia_style=wait_style('adaptive-sepia')
    checks={
        'white_surface_adapted': white_style is not None and lum(white_style.get('backgroundRgb'))>180 and lum(white_style.get('textRgb'))<100,
        'dark_surface_adapted': dark_style is not None and lum(dark_style.get('backgroundRgb'))<100 and lum(dark_style.get('textRgb'))>180,
        'sepia_hue_preserved': sepia_style is not None and sepia_style.get('backgroundRgb')[0]>sepia_style.get('backgroundRgb')[1]>sepia_style.get('backgroundRgb')[2],
        'sepia_text_contrasts': sepia_style is not None and lum(sepia_style.get('textRgb'))<100,
        'visual_samples_present': len(obs.get('visualSamples',[])) > 0,
    }
    result={'pass':all(checks.values()),'checks':checks,'whiteStyle':white_style,'darkStyle':dark_style,'sepiaStyle':sepia_style,'visualSamples':obs.get('visualSamples',[])[:2]}
finally:
    try: tool('inframe.paint',{'op':{'op':'clear_all'}})
    except Exception: pass
    try: win32api.SetCursorPos(old_pos)
    except Exception: pass
    try: root.destroy()
    except Exception: pass
print(json.dumps(result,indent=2))
