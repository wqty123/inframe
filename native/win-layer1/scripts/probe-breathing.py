import json, os, sys, time
_sys_dir = os.path.dirname(os.path.abspath(__file__))
if _sys_dir not in sys.path:
    sys.path.insert(0, _sys_dir)
from pipe_client import PipeClient, install_json_excepthook
install_json_excepthook('probe-breathing.py')

result = {'pass': False}
try:
    with PipeClient() as pipe:
        # unanchored glint at fixed position - no fixture needed for the breathing check
        op = {'op': 'upsert', 'id': 'breath-test', 'kind': 'glint', 'rect': {'x': 600, 'y': 300, 'width': 300, 'height': 120}, 'content': '', 'ttlMs': 15000, 'style': {'backgroundRgb': [80, 200, 255], 'textRgb': [255, 255, 255]}}
        r = pipe.rpc('layer1.paint', op)
        print('paint ok:', r)
        time.sleep(1.0)
        from PIL import ImageGrab
        samples = []
        for i in range(5):
            img = ImageGrab.grab(bbox=(620, 315, 700, 325), all_screens=True)
            data = list(img.getdata())
            lum = sum((px[0] + px[1] + px[2]) / 3 for px in data) / len(data)
            samples.append(round(lum, 1))
            time.sleep(0.55)
        print('luma samples over 2.2s:', samples)
        spread = max(samples) - min(samples)
        verdict = 'BREATHING' if spread > 4 else 'STATIC-or-invisible'
        print('spread:', round(spread, 1), '=>', verdict)
        try:
            pipe.rpc('layer1.paint', {'op': 'remove', 'id': 'breath-test'})
        except Exception:
            pass
        result = {'pass': spread > 4, 'lumaSamples': samples, 'spread': round(spread, 1), 'verdict': verdict}
except Exception as exc:
    result = {'pass': False, 'error': str(exc)}
print(json.dumps(result, indent=2))
raise SystemExit(0 if result.get('pass') else 1)
