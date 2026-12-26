"""Validates three continuous spatial edit rounds against stable object identity."""
import json, sys, time, urllib.request, urllib.error
URL='http://127.0.0.1:39271/mcp'; next_id=1

def _json_excepthook(exc_type, exc, _tb):
    print(json.dumps({'pass': False, 'error': f'{exc_type.__name__}: {exc}'[:400]}), flush=True)
    raise SystemExit(1)
sys.excepthook = _json_excepthook
INITIAL_LABEL='spatial edit target'
RENAMED_LABEL='renamed spatial target'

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

def object_for(obs, object_id=None):
    for obj in obs.get('spatialObjects',[]):
        if object_id and obj.get('objectId')==object_id:
            return obj
        if obj.get('objectId') in ('overlay:edit-target','edit-target') or obj.get('label')==INITIAL_LABEL:
            return obj
    return None

def same_rect(a,b):
    if not isinstance(a,dict) or not isinstance(b,dict):
        return False
    try:
        return all(abs(float(a.get(k))-float(b.get(k)))<=1e-6 for k in ('x','y','width','height'))
    except (TypeError, ValueError):
        return False

rpc('initialize',{'protocolVersion':'2025-03-26','capabilities':{},'clientInfo':{'name':'spatial-edit-validation','version':'1'}})
result={'pass':False}
try:
    tool('inframe.paint',{'op':{'op':'clear_all'}})
    tool('inframe.paint',{'op':{'op':'upsert','id':'edit-target','kind':'callout','content':INITIAL_LABEL,'rect':{'x':300,'y':300,'width':150,'height':60},'ttlMs':20000,'style':{'backgroundRgb':[240,240,230],'textRgb':[20,20,20]}}})
    # spatialObjects + full activeOverlays are full-view fields (issue #77): the
    # default spotlight view omits them / returns handles only. Request the full
    # contract explicitly for both the initial lookup and every edit round.
    obs=tool('inframe.observe',{'viewMode':'full'})
    obj=object_for(obs)
    first_id=(obj or {}).get('objectId')
    actions=[
        ('spatial.move', {'id': first_id or 'edit-target', 'dx': 40, 'dy': 20}, 'move layout'),
        ('spatial.rename', {'id': first_id or 'edit-target', 'content': RENAMED_LABEL}, 'rename object'),
        ('spatial.recolor', {'id': first_id or 'edit-target', 'accentRgb': [255, 255, 255]}, 'recolor object'),
    ]
    rounds=[]
    for index, (kind, payload, summary) in enumerate(actions):
        tool('inframe.act',{'action':{'id':f'edit-{index}','kind':kind,'summary':summary,'irreversible':False,'payload':payload}})
        obs=tool('inframe.observe',{'viewMode':'full'})
        obj=object_for(obs, first_id)
        overlay=next((op for op in obs.get('activeOverlays',[]) if op.get('id')=='edit-target'),None)
        rounds.append({'round':index+1,'kind':kind,'objectId':(obj or {}).get('objectId'),'rect':(overlay or {}).get('rect'),'content':(overlay or {}).get('content'),'style':(overlay or {}).get('style'),'objectBox':(obj or {}).get('box'),'objectLabel':(obj or {}).get('label')})
    ids=[r['objectId'] for r in rounds]
    rects=[r['rect'] for r in rounds]
    checks={
        'stable_object_found': bool(first_id),
        'three_rounds_same_object_id': bool(first_id) and all(value==first_id for value in ids),
        'layout_move_applied': bool(rects[0] and rects[0].get('x')==340 and rects[0].get('y')==320),
        'rename_applied': rounds[1].get('content')==RENAMED_LABEL,
        'recolor_applied': (rounds[2].get('style') or {}).get('accentRgb')==[255,255,255],
        # Issue #120/#122: spatialObjects must stay in lockstep with the paint that
        # produced them - the label mirrors content and the box mirrors rect after
        # every move/rename/recolor round.
        'spatial_objects_label_synced_with_paint': all(r.get('objectLabel') is not None and r.get('objectLabel')==r.get('content') for r in rounds),
        'spatial_objects_geometry_synced_with_paint': all(same_rect(r.get('objectBox'), r.get('rect')) for r in rounds),
    }
    result={'pass':all(checks.values()),'checks':checks,'firstObjectId':first_id,'rounds':rounds}
finally:
    try: tool('inframe.paint',{'op':{'op':'clear_all'}})
    except Exception: pass
print(json.dumps(result,indent=2, ensure_ascii=False))
raise SystemExit(0 if result.get('pass') else 1)
