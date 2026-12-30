"""Validates three continuous spatial edit rounds against stable object identity."""
import argparse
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
    if not isinstance(obs, dict):
        return None
    objects = obs.get('spatialObjects')
    if not isinstance(objects, list):
        return None
    for obj in objects:
        if not isinstance(obj, dict):
            continue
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

SPATIAL_EDIT_REQUIRED_CHECKS = (
    'stable_object_found',
    'three_rounds_same_object_id',
    'layout_move_applied',
    'rename_applied',
    'recolor_applied',
    'spatial_objects_label_synced_with_paint',
    'spatial_objects_geometry_synced_with_paint',
)

def spatial_editing_checks(first_id, rounds):
    """Pure fail-closed evaluation of the three-round identity/edit contract."""
    if not isinstance(rounds, list):
        rounds = []
    dict_rounds = [r if isinstance(r, dict) else {} for r in rounds]
    rects = [r.get('rect') for r in dict_rounds]
    first_rect = rects[0] if rects else None
    second_content = dict_rounds[1].get('content') if len(dict_rounds) > 1 else None
    third_style = dict_rounds[2].get('style') if len(dict_rounds) > 2 else {}
    if not isinstance(third_style, dict):
        third_style = {}
    return {
        'stable_object_found': isinstance(first_id, str) and bool(first_id),
        'three_rounds_same_object_id': isinstance(first_id, str) and bool(first_id) and len(rounds) == 3 and all(
            isinstance(r, dict) and r.get('objectId') == first_id for r in rounds),
        'layout_move_applied': isinstance(first_rect, dict) and first_rect.get('x') == 340 and first_rect.get('y') == 320,
        'rename_applied': second_content == RENAMED_LABEL,
        'recolor_applied': third_style.get('accentRgb') == [255, 255, 255],
        'spatial_objects_label_synced_with_paint': all(
            isinstance(r, dict) and r.get('objectLabel') is not None and r.get('objectLabel') == r.get('content') for r in rounds),
        'spatial_objects_geometry_synced_with_paint': all(
            isinstance(r, dict) and same_rect(r.get('objectBox'), r.get('rect')) for r in rounds),
    }

def checks_pass(checks):
    """All required checks must be present and strictly True (fail closed)."""
    if not isinstance(checks, dict):
        return False
    if any(checks.get(name) is not True for name in SPATIAL_EDIT_REQUIRED_CHECKS):
        return False
    return all(value is True for value in checks.values())

def self_test():
    """Pure in-memory contract checks; no MCP connection is attempted."""
    rect = {'x': 340, 'y': 320, 'width': 150, 'height': 60}
    base_rounds = [
        {'round':1,'kind':'spatial.move','objectId':'edit-target','rect':dict(rect),'content':INITIAL_LABEL,'style':{'accentRgb':[70,120,180]},'objectBox':dict(rect),'objectLabel':INITIAL_LABEL},
        {'round':2,'kind':'spatial.rename','objectId':'edit-target','rect':dict(rect),'content':RENAMED_LABEL,'style':{'accentRgb':[70,120,180]},'objectBox':dict(rect),'objectLabel':RENAMED_LABEL},
        {'round':3,'kind':'spatial.recolor','objectId':'edit-target','rect':dict(rect),'content':RENAMED_LABEL,'style':{'accentRgb':[255,255,255]},'objectBox':dict(rect),'objectLabel':RENAMED_LABEL},
    ]
    checks = {}
    base = spatial_editing_checks('edit-target', base_rounds)
    checks['validRoundsPass'] = checks_pass(base) is True
    for name in SPATIAL_EDIT_REQUIRED_CHECKS:
        missing = dict(base)
        missing.pop(name)
        checks[name + 'MissingFails'] = checks_pass(missing) is False
        false = dict(base)
        false[name] = False
        checks[name + 'FalseFails'] = checks_pass(false) is False
        wrong = dict(base)
        wrong[name] = 'true'
        checks[name + 'NonBoolFails'] = checks_pass(wrong) is False
    checks['emptyChecksFails'] = checks_pass({}) is False
    checks['stableObjectMissingFails'] = checks_pass(spatial_editing_checks(None, base_rounds)) is False
    checks['twoRoundsFail'] = checks_pass(spatial_editing_checks('edit-target', base_rounds[:2])) is False
    checks['malformedSpatialObjectsFailsClosed'] = object_for({'spatialObjects': 'not-a-list'}) is None and object_for(None) is None
    checks['nonDictObjectsAreSkipped'] = object_for({'spatialObjects': [None, 'bad', {'objectId': 'edit-target'}]}) is not None
    def cloned():
        return json.loads(json.dumps(base_rounds))
    bad = cloned(); bad[1]['objectId'] = 'other'
    checks['mismatchedObjectIdFails'] = checks_pass(spatial_editing_checks('edit-target', bad)) is False
    bad = cloned(); bad[0]['rect'] = 'bad-rect'
    checks['malformedRectFails'] = checks_pass(spatial_editing_checks('edit-target', bad)) is False
    bad = cloned(); bad[0]['rect']['x'] = 339
    checks['layoutMoveNotAppliedFails'] = checks_pass(spatial_editing_checks('edit-target', bad)) is False
    bad = cloned(); bad[1].pop('content')
    checks['missingContentFails'] = checks_pass(spatial_editing_checks('edit-target', bad)) is False
    bad = cloned(); bad[2]['style'] = ['bad-style']
    checks['malformedStyleTypeFails'] = checks_pass(spatial_editing_checks('edit-target', bad)) is False
    bad = cloned(); bad[2]['style']['accentRgb'] = [1, 2, 3]
    checks['wrongAccentFails'] = checks_pass(spatial_editing_checks('edit-target', bad)) is False
    bad = cloned(); bad[1].pop('objectLabel')
    checks['missingObjectLabelFails'] = checks_pass(spatial_editing_checks('edit-target', bad)) is False
    bad = cloned(); bad[0]['objectBox'] = {'x': 0, 'y': 0, 'width': 1, 'height': 1}
    checks['mismatchedObjectBoxFails'] = checks_pass(spatial_editing_checks('edit-target', bad)) is False
    bad = cloned(); bad[1]['objectBox'] = 'bad-box'
    checks['malformedObjectBoxFails'] = checks_pass(spatial_editing_checks('edit-target', bad)) is False
    bad = cloned(); bad[1] = 'not-a-round'
    checks['nonDictRoundFails'] = checks_pass(spatial_editing_checks('edit-target', bad)) is False
    checks['sameRectMalformedFails'] = same_rect(None, {'x':0,'y':0,'width':1,'height':1}) is False and same_rect({'x': 'bad'}, {'x':0,'y':0,'width':1,'height':1}) is False
    passed = all(value is True for value in checks.values())
    print(json.dumps({'selfTest': True, 'pass': passed, 'checks': checks}, ensure_ascii=False), flush=True)
    return 0 if passed else 1

def main():
    rpc('initialize',{'protocolVersion':'2025-03-26','capabilities':{},'clientInfo':{'name':'spatial-edit-validation','version':'1'}})
    result={'pass':False}
    try:
        tool('inframe.paint',{'op':{'op':'clear_all'}})
        tool('inframe.paint',{'op':{'op':'upsert','id':'edit-target','kind':'callout','content':INITIAL_LABEL,'rect':{'x':300,'y':300,'width':150,'height':60},'ttlMs':20000,'style':{'backgroundRgb':[240,240,230],'textRgb':[20,20,20]}}})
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
        checks=spatial_editing_checks(first_id, rounds)
        result={'pass':checks_pass(checks),'checks':checks,'firstObjectId':first_id,'rounds':rounds}
    finally:
        try: tool('inframe.paint',{'op':{'op':'clear_all'}})
        except Exception: pass
    print(json.dumps(result,indent=2, ensure_ascii=False))
    return 0 if result.get('pass') else 1

def _cli(argv=None):
    parser = argparse.ArgumentParser(description='InFrame three-round spatial-editing validation')
    parser.add_argument('--self-test', action='store_true',
                        help='run pure-memory spatial-edit schema/gate checks without MCP')
    args = parser.parse_args(argv)
    if args.self_test:
        return self_test()
    return main()

if __name__ == '__main__':
    raise SystemExit(_cli())
