"""Round50 ADR-2a hardware acceptance: 1-minute Microsoft Pinyin over Spatial Ink.

Run on Windows with the real daemon + l1-host + IME host wiring:
    python native/win-layer1/scripts/validate-spatial-ink-ime.py --duration 60 --ime 微软拼音

Pure-memory gate predicate self-check (no MCP, no focus/cursor/key calls):
    python native/win-layer1/scripts/validate-spatial-ink-ime.py --self-test

Operator setup (script prints this reminder on stderr): put an INEDITABLE foreground
window under the cursor, start the script, then activate Spatial Ink with the normal
trigger (default: one Space on a non-editable foreground), type pinyin (e.g. nihao),
choose a candidate, and commit the text. Do not move the mouse or switch windows.
The script polls 127.0.0.1:39271/mcp using the same flat JSON convention as
validate-spatial-editing-mcp.py. It only reads observe; it never changes paint or
focus. A final Esc (and, when a candidate is left open, a 15 s TTL wait) checks that
no candidate snapshot remains. It is an acceptance harness; `--self-test` is the
offline gate-predicate check for CI/dev machines.
"""
import argparse, ctypes, json, sys, time, urllib.error, urllib.request

URL = "http://127.0.0.1:39271/mcp"
next_id = 1


def _json_excepthook(exc_type, exc, _tb):
    print(json.dumps({"pass": False, "error": f"{exc_type.__name__}: {exc}"[:400]}), flush=True)
    raise SystemExit(1)


sys.excepthook = _json_excepthook


def rpc(method, params=None, timeout=8):
    global next_id
    body = json.dumps({"jsonrpc": "2.0", "id": next_id, "method": method, "params": params or {}}).encode()
    next_id += 1
    req = urllib.request.Request(URL, data=body, headers={"content-type": "application/json", "accept": "application/json, text/event-stream"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            text = res.read().decode()
    except urllib.error.HTTPError as err:
        text = err.read().decode()
    lines = [line[5:].strip() for line in text.splitlines() if line.startswith("data:")]
    payload = json.loads(lines[-1] if lines else text)
    if payload.get("error"):
        raise RuntimeError(payload["error"])
    return payload.get("result")


def tool(name, args, timeout=8):
    result = rpc("tools/call", {"name": name, "arguments": args}, timeout)
    if isinstance(result, dict) and result.get("isError"):
        raise RuntimeError(result)
    return (result or {}).get("structuredContent", result)


class _POINT(ctypes.Structure):
    _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]


def foreground_and_cursor():
    if sys.platform != "win32":
        raise RuntimeError("validate-spatial-ink-ime.py requires Windows")
    user32 = ctypes.windll.user32
    hwnd = int(user32.GetForegroundWindow())
    point = _POINT()
    if not user32.GetCursorPos(ctypes.byref(point)):
        raise RuntimeError("GetCursorPos failed")
    return {"hwnd": hwnd, "x": int(point.x), "y": int(point.y)}


def send_escape():
    """One Esc key edge via the normal user input path (test harness only)."""
    user32 = ctypes.windll.user32
    VK_ESCAPE = 0x1B
    KEYEVENTF_KEYUP = 0x0002
    user32.keybd_event(VK_ESCAPE, 0, 0, 0)
    user32.keybd_event(VK_ESCAPE, 0, KEYEVENTF_KEYUP, 0)


def diag(obs):
    value = obs.get("tsfHost")
    return value if isinstance(value, dict) else {}


def boolish(value):
    return value is True


GATE_FIELDS = (
    "candidateSeen",
    "commitSeen",
    "foregroundContractOk",
    "cursorUnchanged",
    "escNoResidual",
    "ttlNoResidual",
)


def gate_pass(result):
    """Single source of truth for the six hardware acceptance gates.

    The foreground gate has two honest modes: the original zero-focus mode
    (never changes) or the opt-in transient Win32 EDIT focus-proxy mode (a
    non-baseline foreground was observed while TSF routing was active and the
    previous foreground is restored before the run ends). The caller computes
    `foregroundContractOk` from those observed facts; it is not a free flag.

    Missing fields and non-true values fail closed. `--self-test` exercises
    this exact predicate in memory (no MCP, no Win32 input/focus calls).
    """
    if not isinstance(result, dict):
        return False
    return all(field in result and result.get(field) is True for field in GATE_FIELDS)


def self_test():
    """Pure in-memory mutation check of gate_pass. No network or Win32 calls."""
    base = {field: True for field in GATE_FIELDS}
    checks = {"allTruePasses": gate_pass(base) is True}
    for field in GATE_FIELDS:
        missing = dict(base)
        missing.pop(field)
        checks[field + "MissingFails"] = gate_pass(missing) is False
        residual = dict(base)
        residual[field] = False
        checks[field + "FalseFails"] = gate_pass(residual) is False
    # Non-boolean truthy values must not bypass the gate either.
    checks["nonBooleanFails"] = gate_pass({**base, "candidateSeen": 1}) is False
    passed = all(checks.values())
    print(json.dumps({"selfTest": True, "pass": passed, "checks": checks}, ensure_ascii=False), flush=True)
    return 0 if passed else 1


def main():
    global URL
    parser = argparse.ArgumentParser(description="Spatial Ink + Microsoft Pinyin 1-minute hardware acceptance")
    parser.add_argument("--duration", type=float, default=60.0, help="observation seconds (default 60)")
    parser.add_argument("--ime", default="微软拼音", help="IME name to assert/record (default 微软拼音)")
    parser.add_argument("--poll", type=float, default=0.12, help="observe poll interval seconds")
    parser.add_argument("--url", default=URL, help="MCP endpoint (default 127.0.0.1:39271/mcp)")
    parser.add_argument("--self-test", action="store_true", help="run pure-memory gate predicate checks and exit (no MCP/Win32)")
    args = parser.parse_args()
    if args.self_test:
        return self_test()
    URL = args.url
    duration = max(1.0, args.duration)
    if sys.platform != "win32":
        raise RuntimeError("this hardware gate needs Windows GetForegroundWindow/GetCursorPos")
    if "微软拼音" not in args.ime and args.ime.lower() not in ("microsoft pinyin", "mspy"):
        print(json.dumps({"pass": False, "error": "validator expects --ime 微软拼音"}), flush=True)
        return 1
    print(f"[spatial-ink-ime] 请在 {duration:.0f}s 内：不可编辑前台窗口按空格激活 Spatial Ink → {args.ime} 输入 nihao → 选候选并提交“你好”。不要动鼠标/切窗口。", file=sys.stderr, flush=True)
    baseline = foreground_and_cursor()
    rpc("initialize", {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "spatial-ink-ime-validation", "version": "1"}})
    try:
        first = tool("newtype.observe", {"viewMode": "full"})
    except Exception as exc:
        print(json.dumps({"pass": False, "error": f"newtype.observe unavailable: {exc}"[:400]}, ensure_ascii=False), flush=True)
        return 1
    base_diag = diag(first)
    base_candidate_seen = int(base_diag.get("candidateSeen", 0) or 0)
    base_commit_seen = int(base_diag.get("commitSeen", 0) or 0)
    start_ts = int(first.get("ts", int(time.time() * 1000)) or int(time.time() * 1000))
    seen_candidate = boolish(base_diag.get("candidateVisible"))
    seen_commit = False
    prompt_text_seen = False
    last_good = first
    foreground_unchanged = True
    foreground_borrow_routed = False
    cursor_unchanged = True
    foreground_after = baseline["hwnd"]
    cursor_after = {"x": baseline["x"], "y": baseline["y"]}
    warns = []
    deadline = time.monotonic() + duration
    last_obs = first
    while time.monotonic() < deadline:
        # Foreground/cursor are part of the zero-focus contract: sample every poll.
        current = foreground_and_cursor()
        foreground_after = current["hwnd"]
        cursor_after = {"x": current["x"], "y": current["y"]}
        if current["hwnd"] != baseline["hwnd"]:
            foreground_unchanged = False
        if current["x"] != baseline["x"] or current["y"] != baseline["y"]:
            cursor_unchanged = False
        try:
            obs = tool("newtype.observe", {"viewMode": "full"})
            last_obs = obs
            d = diag(obs)
            if current["hwnd"] != baseline["hwnd"] and boolish(d.get("routingActive")):
                foreground_borrow_routed = True
            if boolish(d.get("candidateVisible")):
                seen_candidate = True
            if int(d.get("candidateSeen", 0) or 0) > base_candidate_seen:
                seen_candidate = True
            if int(d.get("commitSeen", 0) or 0) > base_commit_seen:
                seen_commit = True
            for event in obs.get("uiEvents", []) or []:
                if not isinstance(event, dict):
                    continue
                action = str(event.get("action") or event.get("event") or "")
                ts = int(event.get("tsMs", 0) or 0)
                if ts and ts < start_ts - 1500:
                    continue
                if action in ("spatialInkPrompt", "spatialInkprompt") or event.get("event") == "spatialInkPrompt":
                    data = event.get("data") if isinstance(event.get("data"), dict) else {}
                    anchors = data.get("anchors") if isinstance(data, dict) else event.get("anchors")
                    if isinstance(anchors, list):
                        text = "".join(str(a.get("text", "")) for a in anchors if isinstance(a, dict))
                        if text:
                            prompt_text_seen = True
                            seen_commit = True
                            if "你好" in text:
                                pass
            if boolish(d.get("candidateVisible")) is False and d.get("unavailableReason"):
                warns.append(str(d.get("unavailableReason"))[:160])
        except Exception as exc:
            warns.append(f"{type(exc).__name__}: {exc}"[:160])
        time.sleep(max(0.01, args.poll))
    # Final observation before cleanup.
    try:
        last_obs = tool("newtype.observe", {"viewMode": "full"})
    except Exception:
        pass
    final_d = diag(last_obs)
    candidate_at_end = boolish(final_d.get("candidateVisible"))
    # TTL: if a candidate is still open at the end of the window, leave it idle
    # for the 15 s idle fuse and require candidateVisible to fall without input.
    ttl_residual_free = not candidate_at_end
    ttl_wait_s = 0.0
    if candidate_at_end:
        ttl_deadline = time.monotonic() + 16.5
        while time.monotonic() < ttl_deadline:
            time.sleep(0.25)
            try:
                last_obs = tool("newtype.observe", {"viewMode": "full"})
            except Exception:
                continue
            if not boolish(diag(last_obs).get("candidateVisible")):
                ttl_residual_free = True
                break
        ttl_wait_s = 16.5
    # Esc: always send one Esc, then require no candidate snapshot remains.
    try:
        send_escape()
        esc_deadline = time.monotonic() + 2.0
        while time.monotonic() < esc_deadline:
            time.sleep(0.12)
            try:
                last_obs = tool("newtype.observe", {"viewMode": "full"})
            except Exception:
                continue
            if not boolish(diag(last_obs).get("candidateVisible")):
                break
    except Exception as exc:
        warns.append(f"Esc: {type(exc).__name__}: {exc}"[:160])
    final_d = diag(last_obs)
    esc_residual_free = not boolish(final_d.get("candidateVisible"))
    foreground_unchanged = foreground_unchanged and foreground_after == baseline["hwnd"]
    cursor_unchanged = cursor_unchanged and cursor_after == {"x": baseline["x"], "y": baseline["y"]}
    foreground_restored = foreground_after == baseline["hwnd"]
    # A transient change is allowed only as the approved focus-proxy path:
    # it occurred while TSF routing was active and it has been restored.
    foreground_contract_ok = bool(
        foreground_unchanged
        or (foreground_restored and foreground_borrow_routed)
    )
    result = {
        "pass": False,
        "candidateSeen": bool(seen_candidate),
        "commitSeen": bool(seen_commit),
        "foregroundUnchanged": bool(foreground_unchanged),
        "foregroundContractOk": foreground_contract_ok,
        "foregroundRestored": bool(foreground_restored),
        "foregroundBorrowRouted": bool(foreground_borrow_routed),
        "cursorUnchanged": bool(cursor_unchanged),
        "promptTextSeen": bool(prompt_text_seen),
        "escNoResidual": bool(esc_residual_free),
        "ttlNoResidual": bool(ttl_residual_free),
        "candidateVisibleAtEnd": bool(candidate_at_end),
        "foregroundBefore": baseline,
        "foregroundAfter": {"hwnd": foreground_after, "x": cursor_after["x"], "y": cursor_after["y"]},
        "ime": args.ime,
        "durationS": duration,
        "tsfHost": final_d,
        "warnings": warns[:20],
    }
    pass_value = gate_pass(result)
    result["pass"] = pass_value
    print(json.dumps(result, indent=2, ensure_ascii=False), flush=True)
    return 0 if pass_value else 1


if __name__ == "__main__":
    raise SystemExit(main())
