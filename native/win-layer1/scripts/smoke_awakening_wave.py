"""Controlled smoke for the #374 DComp awakening wave (layer1.overlay.awakening).

This script drives the public local named-pipe RPC only (no test-only hook for the
normal path): status -> trigger -> verify structural budget/scale math -> dissolve
(input.nack) -> status. It also checks the overlay ex-style stays NOACTIVATE +
TOOLWINDOW + TRANSPARENT (zero focus/taskbar/Alt+Tab exposure).

Usage (daemon running, from the repo root):
    python native/win-layer1/scripts/smoke_awakening_wave.py
    python native/win-layer1/scripts/smoke_awakening_wave.py --action status
    python native/win-layer1/scripts/smoke_awakening_wave.py --debug-nack   # debug build only
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

# Reuse the shared bounded named-pipe client used by the other validators.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from pipe_client import PipeClient  # noqa: E402

METHOD = "layer1.overlay.awakening"
MAX_TEXTURE_BUDGET_BYTES = 4 * 1024 * 1024
WS_EX_TRANSPARENT = 0x0000_0020
WS_EX_TOOLWINDOW = 0x0000_0080
WS_EX_NOACTIVATE = 0x0800_0000


def _fail(message: str) -> None:
    raise AssertionError(message)


def assert_texture_budget(value: dict, where: str) -> dict:
    texture = value.get("texture") or {}
    dim = texture.get("dimensionPx")
    nbytes = texture.get("bytes")
    budget = texture.get("budgetBytes")
    if not isinstance(dim, int) or dim <= 0:
        _fail(f"{where}: missing texture.dimensionPx: {texture!r}")
    if nbytes != dim * dim * 4:
        _fail(f"{where}: texture.bytes {nbytes} != {dim}x{dim}x4")
    if not isinstance(budget, int) or nbytes > budget or budget > MAX_TEXTURE_BUDGET_BYTES:
        _fail(f"{where}: texture budget {nbytes}/{budget} exceeds 4 MiB: {texture!r}")
    if dim != 512 or nbytes != 1_048_576:
        _fail(f"{where}: expected one 512x512 premultiplied BGRA sheet (1 MiB)")
    return texture


def assert_scale_offset_math(value: dict) -> None:
    texture = value["texture"]
    center = value.get("center") or {}
    cx, cy = float(center["x"]), float(center["y"])
    local = float(texture["localCenterPx"])
    base = float(texture["baseOuterRadiusPx"])
    placements = value.get("placements") or []
    if len(placements) != value.get("ringCount"):
        _fail(f"placements {len(placements)} != ringCount {value.get('ringCount')}")
    if not (4 <= len(placements) <= 6):
        _fail(f"ringCount must stay 4..=6: {len(placements)}")
    previous = 0.0
    for p in placements:
        scale = float(p["scale"])
        if scale <= previous:
            _fail(f"ring scales must strictly increase: {previous} -> {scale}")
        previous = scale
        if abs(scale - float(p["outerRadiusPx"]) / base) > 1e-4 * max(1.0, scale):
            _fail(f"ring {p['ringIndex']}: scale != outer/baseOuter: {p}")
        # DComp applies the visual scale Transform AFTER OffsetX/Y.
        if abs(float(p["offsetX"]) - (cx - local) / scale) > 1e-3:
            _fail(f"ring {p['ringIndex']}: offsetX != (center-localCenter)/scale: {p}")
        if abs(float(p["offsetY"]) - (cy - local) / scale) > 1e-3:
            _fail(f"ring {p['ringIndex']}: offsetY != (center-localCenter)/scale: {p}")
        # The shared outer edge must land exactly at center +/- outerRadiusPx.
        mapped_outer_x = local + scale * ((local + float(p["outerRadiusPx"]) / scale ) + float(p["offsetX"]) - local)
        if abs(mapped_outer_x - (cx + float(p["outerRadiusPx"]))) > 1e-2:
            _fail(f"ring {p['ringIndex']}: scaled outer edge does not land on center+outer")


def assert_style(state: dict) -> None:
    ex = int(state.get("exStyle", 0))
    for bit, name in (
        (WS_EX_TRANSPARENT, "WS_EX_TRANSPARENT"),
        (WS_EX_TOOLWINDOW, "WS_EX_TOOLWINDOW"),
        (WS_EX_NOACTIVATE, "WS_EX_NOACTIVATE"),
    ):
        if not (ex & bit):
            _fail(f"overlay exStyle 0x{ex:08x} is missing {name}")


def print_summary(label: str, value: dict) -> None:
    print(json.dumps({
        "label": label,
        "action": value.get("action"),
        "available": value.get("available"),
        "active": value.get("active"),
        "generation": value.get("generation"),
        "ringCount": value.get("ringCount"),
        "texture": value.get("texture"),
        "center": value.get("center"),
        "firstPlacement": (value.get("placements") or [None])[0],
    }, ensure_ascii=False))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pipe", default=None, help="named pipe (default: newtype-layer1-v2)")
    parser.add_argument("--action", choices=("cycle", "status", "trigger", "dissolve"), default="cycle")
    parser.add_argument("--max-radius-px", type=float, default=1500.0)
    parser.add_argument("--stagger-ms", type=float, default=45.0)
    parser.add_argument("--ring-duration-ms", type=float, default=360.0)
    parser.add_argument("--reason", default="input.nack")
    parser.add_argument("--debug-nack", action="store_true",
                        help="after trigger call layer1.debugSimulateInput (debug builds only) to exercise the real hook callback")
    args = parser.parse_args()

    client = PipeClient(args.pipe) if args.pipe else PipeClient()
    try:
        def rpc(params: dict, timeout: float = 5.0) -> dict:
            return client.rpc(METHOD, params, timeout)

        status = rpc({"action": "status"})
        assert_texture_budget(status, "status")
        print_summary("status-before", status)
        assert_style(client.rpc("layer1.state", {}, 3.0))

        if args.action in ("status", "trigger", "cycle"):
            if args.action == "status":
                return 0
            trigger = rpc({
                "action": "trigger",
                "maxRadiusPx": args.max_radius_px,
                "staggerMs": args.stagger_ms,
                "ringDurationMs": args.ring_duration_ms,
            })
            assert_texture_budget(trigger, "trigger")
            if not (trigger.get("available") and trigger.get("active") and trigger.get("changed")):
                _fail(f"trigger did not become active: {trigger!r}")
            assert_scale_offset_math(trigger)
            print_summary("trigger", trigger)
            if args.debug_nack:
                client.rpc("layer1.debugSimulateInput", {"kind": "mousemove"}, 3.0)
                time.sleep(0.08)
                after_nack = rpc({"action": "status"})
                if after_nack.get("active"):
                    _fail(f"debug input.nack did not dissolve the wave: {after_nack!r}")
                print_summary("after-debug-nack", after_nack)
                print("SMOKE OK (debug input.nack dissolve)")
                return 0
            if args.action == "trigger":
                print("SMOKE OK (trigger only; wave not dissolved)")
                return 0

        if args.action in ("cycle", "dissolve"):
            dissolved = rpc({"action": "dissolve", "reason": args.reason})
            assert_texture_budget(dissolved, "dissolve")
            # In the cycle the dissolve is sent immediately after the trigger response;
            # a standalone `--action dissolve` may legitimately have no active wave.
            if args.action == "cycle" and (not dissolved.get("changed") or dissolved.get("active")):
                _fail(f"dissolve did not clear the wave: {dissolved!r}")
            if dissolved.get("active"):
                _fail(f"dissolve left the wave active: {dissolved!r}")
            print_summary("dissolve", dissolved)
            after = rpc({"action": "status"})
            if after.get("active"):
                _fail(f"status still active after dissolve: {after!r}")
            print_summary("status-after", after)
            assert_style(client.rpc("layer1.state", {}, 3.0))
        print("SMOKE OK")
        return 0
    finally:
        client.close()


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001 - a smoke must print a useful failure
        print(f"SMOKE FAILED: {exc}", file=sys.stderr)
        sys.exit(1)
