"""Authenticated, single-purpose HTTPS exchanges between a guest host and the room."""
import base64
import hashlib
import json
from pathlib import Path
import re
import secrets
import subprocess
import tempfile
import time

from vm import ACTIONS, VIEWS

WORKER_PATH = "/api/desktop-demo/worker"
MAX_PACKET = 1_420_000
ID = re.compile(r"[a-f0-9]{32}")


class Problem(Exception):
    def __init__(self, status, code):
        self.status, self.code = status, code


def signature_input(stamp,nonce,body):
    return f"NOGRA-DESKTOP-1\nPOST\n{WORKER_PATH}\n{stamp}\n{nonce}\n{hashlib.sha256(body).hexdigest()}\n".encode()


def openssl(key, message, signature=None):
    with tempfile.TemporaryDirectory() as work:
        source=Path(work)/"message"
        source.write_bytes(message)
        args=["openssl","pkeyutl","-rawin","-in",str(source),"-inkey",str(key)]
        if signature is None:
            return subprocess.run(args+["-sign"],check=True,capture_output=True,timeout=2).stdout
        sig=Path(work)/"sig";sig.write_bytes(signature)
        p=subprocess.run(args+["-pubin","-verify","-sigfile",str(sig)],capture_output=True,timeout=2)
        return p.returncode==0


class Relay:
    def __init__(self,room,public_key):
        self.room=room
        self.key=public_key
        self.seen={}
        self.epoch=""
        self.retired={}
        self.bound=""
        self.last=0
        self.room.fault=True
        self.room.freshness=self.freshness

    def freshness(self):
        age=self.room.clock()-self.last
        if not self.epoch or age>5:
            self.room.ready=False
            self.room.fault=True
            self.room.latest=None
        if self.bound and age>12 and self.room.active:
            self.room.release()

    def handle(self,handler):
        stamp=handler.headers.get("X-Desktop-Time","");nonce=handler.headers.get("X-Desktop-Nonce","")
        sig=handler.headers.get("X-Desktop-Signature","")
        if not (re.fullmatch(r"[0-9]{10}",stamp) and ID.fullmatch(nonce) and re.fullmatch(r"[a-f0-9]{128}",sig)):
            raise Problem(401,"worker_unauthorized")
        if abs(int(stamp)-time.time())>6:raise Problem(401,"worker_unauthorized")
        length=handler.headers.get("Content-Length","")
        if not (length.isascii() and length.isdigit() and len(length)<=7 and 2<=int(length)<=MAX_PACKET):
            raise Problem(413,"body_too_large")
        body=handler.rfile.read(int(length))
        if not openssl(self.key,signature_input(stamp,nonce,body),bytes.fromhex(sig)):
            raise Problem(401,"worker_unauthorized")
        with self.room.lock:
            now=time.monotonic()
            self.seen={n:t for n,t in self.seen.items() if now-t<65}
            if nonce in self.seen or len(self.seen)>=192:raise Problem(409,"worker_replay")
            self.seen[nonce]=now
            reply=self.exchange(json.loads(body))
        handler.send(200,reply)

    def exchange(self,p):
        if not isinstance(p,dict) or set(p)!={"epoch","state","lease","view","ack","jpeg"}:
            raise Problem(400,"invalid_worker_packet")
        epoch,state,lease,view,ack,raw=(p[k] for k in ("epoch","state","lease","view","ack","jpeg"))
        if not (isinstance(epoch,str) and ID.fullmatch(epoch) and state in ("starting","ready","frame") and
                isinstance(lease,str) and (not lease or ID.fullmatch(lease)) and isinstance(view,str) and view in VIEWS and
                type(ack) is int and 0<=ack<=24 and isinstance(raw,str)):
            raise Problem(400,"invalid_worker_packet")
        if state=="frame":
            try: image=base64.b64decode(raw,validate=True)
            except ValueError: raise Problem(400,"invalid_frame")
            if not (lease and 1<len(image)<=1048576 and image.startswith(b"\xff\xd8") and image.endswith(b"\xff\xd9")):
                raise Problem(400,"invalid_frame")
        elif raw or lease or ack or view!="desktop":raise Problem(400,"invalid_worker_packet")
        room=self.room
        room.expire()
        self.retired={k:t for k,t in self.retired.items() if room.clock()-t < 90}
        if epoch in self.retired:return {"operation":"reset"}
        if epoch!=self.epoch:
            if state=="frame":return {"operation":"reset"}
            if self.epoch:self.retired[self.epoch]=room.clock()
            if self.epoch and room.active:room.release()
            self.epoch=epoch;self.bound=""
            room.reset=False;room.ready=False;room.latest=None
        self.last=room.clock()
        if room.reset or (self.bound and (not room.active or self.bound!=room.active.relay_id)):
            return {"operation":"reset"}
        room.fault=False
        if state=="starting":return {"operation":"idle"}
        room.ready=True;room.assign()
        if not room.active:
            return {"operation":"reset" if state=="frame" else "idle"}
        session=room.active
        self.bound=session.relay_id
        if state=="frame":
            if lease!=self.bound:return {"operation":"reset"}
            room.capture(session,(image,hashlib.sha256(image).hexdigest()),view)
            if ack==session.action_count:session.pending_action=None
        return {"operation":"active","lease":self.bound,"action":session.pending_action,"number":session.action_count}
