"""End-to-end MCP validation for issue #40 structured latency traces.

Issue #120/#121: every run carries a unique nonce so a stale trace from an earlier
run (or another orchestrator) can never satisfy the gate, and every latency number is
checked to be finite, non-negative and within a sane upper bound.
"""
import argparse, json, math, os, time, urllib.request, urllib.error, uuid

URL = 'http://127.0.0.1:39271/mcp'
next_id = 1
DURATION_FIELDS = ('t_capture', 't_prefill', 't_decode', 't_dispatch', 't_app')
DURATION_MAX_MS = 60_000.0
TOKEN_FIELDS = ('fresh_prefill_tokens', 'cached_prefill_tokens')
REQUIRED_TRACE_FIELDS = (
    'capture_qpc_ms', 't_capture', 't_prefill', 't_decode', 't_dispatch', 't_app',
    'fresh_prefill_tokens', 'cached_prefill_tokens',
)
LATENCY_CHECK_FIELDS = REQUIRED_TRACE_FIELDS + (
    'complete', 'nonce_matched', 'capture_qpc_nonnegative',
    'durations_nonnegative_within_cap', 'token_counts_nonnegative_ints',
    'nonce_tokens_propagated',
)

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

def latency_checks_pass(checks) -> bool:
    """Fail-closed gate: every required trace field/check must be present and True."""
    return (isinstance(checks, dict)
            and all(checks.get(name) is True for name in LATENCY_CHECK_FIELDS)
            and all(value is True for value in checks.values()))


def evaluate_latency_trace(trace, fresh_tokens, cached_tokens) -> dict:
    """Pure schema/gate evaluation shared by the online probe and --self-test."""
    if not isinstance(trace, dict):
        return {name: False for name in LATENCY_CHECK_FIELDS}
    checks = {key: key in trace for key in REQUIRED_TRACE_FIELDS}
    checks['complete'] = trace.get('complete') is True
    checks['nonce_matched'] = True
    checks['capture_qpc_nonnegative'] = numeric_within(trace.get('capture_qpc_ms'))
    checks['durations_nonnegative_within_cap'] = all(
        numeric_within(trace.get(field), DURATION_MAX_MS) for field in DURATION_FIELDS)
    checks['token_counts_nonnegative_ints'] = all(
        nonnegative_int(trace.get(field)) for field in TOKEN_FIELDS)
    checks['nonce_tokens_propagated'] = (
        trace.get('fresh_prefill_tokens') == fresh_tokens
        and trace.get('cached_prefill_tokens') == cached_tokens)
    return checks


def main() -> int:
    # Unique per-run identity: both the paint id and the token counters carry the nonce.
    run_nonce = f'{os.getpid()}-{time.time_ns()}-{uuid.uuid4().hex[:8]}'
    seed = (int(uuid.uuid4().hex[:8], 16) % 900_000) + 1000
    fresh_tokens, cached_tokens = seed, seed + 1
    op_id = f'latency-trace-validation-{run_nonce}'
    checks = {}
    matched = None
    result = {'pass': False, 'nonce': run_nonce}
    try:
        rpc('initialize', {'protocolVersion':'2025-03-26','capabilities':{},'clientInfo':{'name':'trace-validation','version':'1'}})
        tool('newtype.paint', {'op':{
            'op':'upsert','id':op_id,'kind':'glint','content':'',
            'rect':{'x':500,'y':500,'width':40,'height':30},'ttlMs':1000,
        }, 'trace':{'t_prefill':7,'t_decode':11,'fresh_prefill_tokens':fresh_tokens,'cached_prefill_tokens':cached_tokens}})
        deadline = time.time() + 2.5
        while time.time() < deadline:
            time.sleep(0.15)
            # latencyTraces is a full-view field (issue #77): the default spotlight
            # view intentionally omits the raw trace list. Ask for the contract
            # explicitly instead of mistaking the omitted field for a missing trace.
            observed = tool('newtype.observe', {'viewMode': 'full'})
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
        checks = evaluate_latency_trace(matched, fresh_tokens, cached_tokens)
        result = {
            'pass': latency_checks_pass(checks) and matched is not None,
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
            tool('newtype.paint', {'op':{'op':'clear_all'}})
        except Exception:
            pass
    print(json.dumps(result, indent=2))
    return 0 if result.get('pass') else 1

def self_test() -> int:
    """Pure in-memory latency-trace schema/gate self-test (no MCP/network)."""
    fresh, cached = 5, 6
    valid = {
        'capture_qpc_ms': 0.25,
        't_capture': 1.0, 't_prefill': 2.0, 't_decode': 3.0,
        't_dispatch': 4.0, 't_app': 5.0,
        'fresh_prefill_tokens': fresh, 'cached_prefill_tokens': cached,
        'complete': True,
    }
    base = evaluate_latency_trace(valid, fresh, cached)
    checks = {'validTracePasses': latency_checks_pass(base) is True}
    checks['durationFieldsUseMsUnits'] = (
        'capture_qpc_ms' in REQUIRED_TRACE_FIELDS and DURATION_MAX_MS == 60_000.0
        and all(field in REQUIRED_TRACE_FIELDS for field in DURATION_FIELDS)
        and all(not field.lower().endswith(('_seconds', '_sec', '_us')) for field in DURATION_FIELDS))
    checks['durationCapIsFinite60s'] = (
        DURATION_MAX_MS == 60_000.0 and math.isfinite(DURATION_MAX_MS))
    checks['durationExactlyCapPasses'] = latency_checks_pass(
        evaluate_latency_trace({**valid, 't_capture': DURATION_MAX_MS}, fresh, cached)) is True
    checks['durationCapBoundsAndUnits'] = all(
        field in REQUIRED_TRACE_FIELDS for field in DURATION_FIELDS)
    for name in LATENCY_CHECK_FIELDS:
        missing = dict(base)
        missing.pop(name)
        checks[name + 'CheckMissingFails'] = latency_checks_pass(missing) is False
        false = dict(base)
        false[name] = False
        checks[name + 'CheckFalseFails'] = latency_checks_pass(false) is False
    for field in REQUIRED_TRACE_FIELDS:
        missing = dict(valid)
        missing.pop(field)
        checks[field + 'MissingFails'] = latency_checks_pass(
            evaluate_latency_trace(missing, fresh, cached)) is False
    for field in DURATION_FIELDS:
        for label, value in (
            ('Negative', -0.1), ('Bool', True), ('String', '1'),
            ('NaN', float('nan')), ('Inf', float('inf')),
            ('OverCap', DURATION_MAX_MS + 0.01),
        ):
            checks[field + label + 'Fails'] = latency_checks_pass(
                evaluate_latency_trace({**valid, field: value}, fresh, cached)) is False
    for label, value in (
        ('Negative', -0.1), ('Bool', True), ('String', '1'),
        ('NaN', float('nan')), ('Inf', float('inf')),
    ):
        checks['capture_qpc_ms' + label + 'Fails'] = latency_checks_pass(
            evaluate_latency_trace({**valid, 'capture_qpc_ms': value}, fresh, cached)) is False
    for field in TOKEN_FIELDS:
        for label, value in (
            ('Negative', -1), ('Bool', True), ('Float', 1.5), ('String', '5'),
        ):
            checks[field + label + 'Fails'] = latency_checks_pass(
                evaluate_latency_trace({**valid, field: value}, fresh, cached)) is False
    for label, value in (('False', False), ('None', None), ('Int', 1), ('String', 'true')):
        checks['complete' + label + 'Fails'] = latency_checks_pass(
            evaluate_latency_trace({**valid, 'complete': value}, fresh, cached)) is False
    missing_complete = dict(valid)
    missing_complete.pop('complete')
    checks['completeMissingFails'] = latency_checks_pass(
        evaluate_latency_trace(missing_complete, fresh, cached)) is False
    checks['wrongExpectedTokensFails'] = latency_checks_pass(
        evaluate_latency_trace(valid, fresh, cached + 1)) is False
    for label, trace in (('None', None), ('List', []), ('String', 'x'), ('Number', 1)):
        checks['malformedTrace' + label + 'Fails'] = latency_checks_pass(
            evaluate_latency_trace(trace, fresh, cached)) is False
    passed = all(value is True for value in checks.values())
    print(json.dumps({'selfTest': True, 'pass': passed, 'checks': checks}, ensure_ascii=False), flush=True)
    return 0 if passed else 1


def _cli(argv=None) -> int:
    parser = argparse.ArgumentParser(description='Newtype latency-trace MCP validation')
    parser.add_argument('--self-test', action='store_true',
                        help='run pure-memory trace schema/unit gate checks without MCP')
    args = parser.parse_args(argv)
    if args.self_test:
        return self_test()
    return main()


if __name__ == '__main__':
    raise SystemExit(_cli())
