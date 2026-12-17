import json
pipe = open(r'\\.\pipe\inframe-layer1-v2', 'r+b', buffering=0)
pipe.write((json.dumps({'jsonrpc':'2.0','id':1,'method':'layer1.observe','params':{'includeOcr':False,'includeUia':False,'waitEventsMs':0}})+'\n').encode())
for _ in range(5):
    line = bytearray()
    while True:
        ch = pipe.read(1)
        if ch == b'\n' or not ch:
            break
        line += ch
    if not line:
        continue
    msg = json.loads(line.decode())
    print(json.dumps(msg)[:500])
    if msg.get('id') == 1:
        break
