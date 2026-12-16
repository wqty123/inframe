"""End-to-end MCP validation for issue #40 structured latency traces."""
import json, time, urllib.request, urllib.error

URL = 'http://127.0.0.1:39271/mcp'
next_id = 1

def rpc(method, params=None, timeout=6):
    global next_id
    body = json.dumps({'jsonrpc':'2.0','id':next_id,'method':method,'params':params or {}}).encode()
    next_id += 1
    req = urllib.request.Request(URL, data=body, headers={'content-type':'application/json','accept':'application/json, text/event-stream'})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            text = res.read().decode()
    except urllib.error.HTTPError as err:
        text = err.read().decode()
    lines = [line[5:].strip() for line in text.splitlines() if line.startswith('data:')]
    payload = json.loads(lines[-1] if lines else text)
    if payload.get('error'):
        raise RuntimeError(payload['error'])
    return payload.get('result')

def tool(name, args, timeout=6):
    result = rpc('tools/call', {'name':name,'arguments':args}, timeout)
    if isinstance(result, dict) and result.get('isError'):
        raise RuntimeError(result)
    return (result or {}).get('structuredContent', result)

rpc('initialize', {'protocolVersion':'2025-03-26','capabilities':{},'clientInfo':{'name':'trace-validation','version':'1'}})
try:
    tool('inframe.paint', {'op':{
        'op':'upsert','id':'latency-trace-validation','kind':'glint','content':'',
        'rect':{'x':500,'y':500,'width':40,'height':30},'ttlMs':1000,
    }, 'trace':{'t_prefill':7,'t_decode':11,'fresh_prefill_tokens':13,'cached_prefill_tokens':90}})
    deadline = time.time() + 2.0
    matched = None
    while time.time() < deadline:
        time.sleep(0.15)
        observed = tool('inframe.observe', {})
        traces = observed.get('latencyTraces') or []
        candidates = [trace for trace in traces if trace.get('t_prefill') == 7 and trace.get('t_decode') == 11]
        if candidates and candidates[-1].get('complete'):
            matched = candidates[-1]
            break
    required = ['capture_qpc_ms','t_capture','t_prefill','t_decode','t_dispatch','t_app','fresh_prefill_tokens','cached_prefill_tokens']
    checks = {key: key in (matched or {}) for key in required}
    checks['complete'] = bool(matched and matched.get('complete'))
    result = {'pass': all(checks.values()) and matched is not None, 'checks': checks, 'trace': matched}
finally:
    try:
        tool('inframe.paint', {'op':{'op':'clear_all'}})
    except Exception:
        pass
print(json.dumps(result, indent=2))
raise SystemExit(0 if result['pass'] else 1)
