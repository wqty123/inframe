"""End-to-end MCP validation for issue #40 structured latency traces.

Issue #120/#121: every run carries a unique nonce so a stale trace from an earlier
run (or another orchestrator) can never satisfy the gate, and every latency number is
checked to be finite, non-negative and within a sane upper bound.
"""
import json, math, os, time, urllib.request, urllib.error, uuid

URL = 'http://127.0.0.1:39271/mcp'
next_id = 1
DURATION_FIELDS = ('t_capture', 't_prefill', 't_decode', 't_dispatch', 't_app')
DURATION_MAX_MS = 60_000.0
TOKEN_FIELDS = ('fresh_prefill_tokens', 'cached_prefill_tokens')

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

def is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)

def numeric_within(value, upper=None):
    return is_number(value) and value >= 0 and (upper is None or value <= upper)

def nonnegative_int(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0

def main() -> int:
    # Unique per-run identity: both the paint id and the token counters carry the nonce.
    run_nonce = f'{os.getpid()}-{time.time_ns()}-{uuid.uuid4().hex[:8]}'
    seed = (int(uuid.uuid4().hex[:8], 16) % 900_000) + 1000
    fresh_tokens, cached_tokens = seed, seed + 1
    op_id = f'latency-trace-validation-{run_nonce}'
    required = ['capture_qpc_ms', 't_capture', 't_prefill', 't_decode', 't_dispatch', 't_app', 'fresh_prefill_tokens', 'cached_prefill_tokens']
    checks = {}
    matched = None
    result = {'pass': False, 'nonce': run_nonce}
    try:
        rpc('initialize', {'protocolVersion':'2025-03-26','capabilities':{},'clientInfo':{'name':'trace-validation','version':'1'}})
        tool('inframe.paint', {'op':{
            'op':'upsert','id':op_id,'kind':'glint','content':'',
            'rect':{'x':500,'y':500,'width':40,'height':30},'ttlMs':1000,
        }, 'trace':{'t_prefill':7,'t_decode':11,'fresh_prefill_tokens':fresh_tokens,'cached_prefill_tokens':cached_tokens}})
        deadline = time.time() + 2.5
        while time.time() < deadline:
            time.sleep(0.15)
            # latencyTraces is a full-view field (issue #77): the default spotlight
            # view intentionally omits the raw trace list. Ask for the contract
            # explicitly instead of mistaking the omitted field for a missing trace.
            observed = tool('inframe.observe', {'viewMode': 'full'})
            traces = observed.get('latencyTraces') or []
            candidates = [
                trace for trace in traces
                if isinstance(trace, dict)
                and trace.get('t_prefill') == 7 and trace.get('t_decode') == 11
                and trace.get('fresh_prefill_tokens') == fresh_tokens
                and trace.get('cached_prefill_tokens') == cached_tokens
            ]
            if candidates and candidates[-1].get('complete'):
                matched = candidates[-1]
                break
        checks = {key: key in (matched or {}) for key in required}
        checks['complete'] = bool(matched and matched.get('complete'))
        checks['nonce_matched'] = matched is not None
        checks['capture_qpc_nonnegative'] = bool(matched) and numeric_within(matched.get('capture_qpc_ms'))
        checks['durations_nonnegative_within_cap'] = bool(matched) and all(
            numeric_within(matched.get(field), DURATION_MAX_MS) for field in DURATION_FIELDS)
        checks['token_counts_nonnegative_ints'] = bool(matched) and all(
            nonnegative_int(matched.get(field)) for field in TOKEN_FIELDS)
        checks['nonce_tokens_propagated'] = bool(matched) and matched.get('fresh_prefill_tokens') == fresh_tokens and matched.get('cached_prefill_tokens') == cached_tokens
        result = {
            'pass': all(checks.values()) and matched is not None,
            'checks': checks,
            'nonce': run_nonce,
            'opId': op_id,
            'expectedTokens': {'fresh': fresh_tokens, 'cached': cached_tokens},
            'durationCapMs': DURATION_MAX_MS,
            'trace': matched,
        }
    except Exception as exc:
        result = {'pass': False, 'checks': checks, 'nonce': run_nonce, 'error': str(exc)[:400], 'trace': matched}
    finally:
        try:
            tool('inframe.paint', {'op':{'op':'clear_all'}})
        except Exception:
            pass
    print(json.dumps(result, indent=2))
    return 0 if result.get('pass') else 1

if __name__ == '__main__':
    raise SystemExit(main())
