import json, os, sys
_sys_dir = os.path.dirname(os.path.abspath(__file__))
if _sys_dir not in sys.path:
    sys.path.insert(0, _sys_dir)
from pipe_client import PipeClient

with PipeClient() as pipe:
    result = pipe.rpc('layer1.observe', {'includeOcr': False, 'includeUia': False, 'waitEventsMs': 0}, timeout=5.0)
    print(json.dumps(result)[:500])
