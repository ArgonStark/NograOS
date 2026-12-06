"""Verify all three scenarios directly on the new socket or through local Caddy."""
import hashlib
from http.client import HTTPConnection
import json
from pathlib import Path
import socket
import subprocess
import sys
import time

for scenario in ("budget", "capacity", "zero"):
    path="/api/mission-preview/v1/"+scenario
    if len(sys.argv)==2:
        c=HTTPConnection("localhost",timeout=12)
        c.sock=socket.socket(socket.AF_UNIX)
        c.sock.settimeout(12)
        c.sock.connect(sys.argv[1])
        try:
            c.request("GET",path)
            response=c.getresponse()
            assert response.status==200, response.status
            obj=json.load(response)
        finally:
            c.close()
    else:
        raw=subprocess.check_output(["curl","--noproxy","*","-fsS","--max-time","15","--resolve",
                                     "nograos.com:443:127.0.0.1","https://nograos.com"+path])
        obj=json.loads(raw)
    digest=obj.pop("evidence_sha256")
    assert hashlib.sha256(json.dumps(obj,sort_keys=True,separators=(",",":")).encode()).hexdigest()==digest
    assert (obj["scenario"],obj["source"],obj["spent_atomic"],obj["transactions"])==(scenario,"/api/mainnet/inference/offer","0",0)
    assert obj["decision"] in {"recommend","decline"} and abs(time.time()-obj["observed_at_unix_s"])<30
    if scenario=="zero": assert obj["decision"]=="decline"
    print(scenario,obj["decision"],obj["reason"],obj["selected_model"],digest)
