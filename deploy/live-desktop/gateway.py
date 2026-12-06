#!/usr/bin/python3 -B
"""Loopback HTTP service for one disposable, isolated RC9 guest at a time."""
from collections import deque
from dataclasses import dataclass, field
import argparse
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import signal
import threading
import time
from urllib.parse import urlsplit

from relay import Problem, Relay
from vm import ACTIONS, Machine, dismiss_boot_overview, frame, verb

BASE = "/api/desktop-demo/"
ACTIVE_SECS, IDLE_SECS, QUEUE_SECS, FRAME_SECS = 150, 25, 360, 5
MAX_QUEUE = 2


@dataclass
class Session:
    key: str
    peer: bytes
    deadline: float
    touched: float
    pending_action: str | None = None
    last_action: float = -10
    action_count: int = 0
    relay_id: str = field(default_factory=lambda:secrets.token_hex(16))


class Room:
    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.lock = threading.RLock()
        self.waiting = deque()
        self.active = None
        self.ready = False
        self.reset = False
        self.fault = False
        self.latest = None
        self.view = "desktop"
        self.last_capture = 0.0
        self.seq = 0
        self.freshness = None
        self.salt = secrets.token_bytes(32)

    def expire(self):
        if self.freshness: self.freshness()
        now = self.clock()
        self.waiting = deque(s for s in self.waiting if now < min(s.deadline, s.touched + IDLE_SECS))
        if self.active and now >= min(self.active.deadline, self.active.touched + IDLE_SECS):
            self.release()

    def release(self):
        self.active = self.latest = None
        self.ready = False
        self.reset = True
        self.seq = 0
        self.view = "desktop"

    def assign(self):
        if self.ready and not self.reset and not self.active and self.waiting:
            self.active = self.waiting.popleft()
            self.active.deadline = self.clock() + ACTIVE_SECS

    def authenticate(self, key):
        self.expire()
        if not key or len(key) != 43:
            raise Problem(401, "session_expired")
        for session in [self.active, *self.waiting]:
            if session and secrets.compare_digest(session.key, key):
                session.touched = self.clock()
                return session
        raise Problem(401, "session_expired")

    def snapshot(self, session):
        if session is not self.active:
            return {"state":"waiting", "position":list(self.waiting).index(session)+1}
        recent = self.latest is not None and self.clock()-self.last_capture < FRAME_SECS
        return {"state":"live" if recent else "connecting", "view":self.view, "frame":self.seq if recent else 0,
                "remaining_seconds":max(0,int(session.deadline-self.clock()))}

    def public(self):
        self.expire()
        return {"state":"busy" if self.active else "ready" if self.ready else "offline" if self.fault else "starting", "waiting":len(self.waiting),
                "capacity":1, "session_seconds":ACTIVE_SECS}

    def enter(self, peer):
        self.expire()
        if self.fault and not self.ready:
            raise Problem(503,"guest_unavailable")
        digest = hashlib.blake2s(peer.encode(),key=self.salt).digest()
        if any(s and s.peer == digest for s in [self.active,*self.waiting]):
            raise Problem(429,"session_already_exists")
        if len(self.waiting) >= MAX_QUEUE:
            raise Problem(429,"queue_full")
        now = self.clock()
        session = Session(secrets.token_urlsafe(32), digest, now+QUEUE_SECS, now)
        self.waiting.append(session)
        self.assign()
        return {**self.snapshot(session), "token":session.key}

    def act(self, session, action):
        if action not in ACTIONS:
            raise Problem(400,"unknown_action")
        if session is not self.active or not self.latest or self.clock()-self.last_capture >= FRAME_SECS:
            raise Problem(409,"display_unavailable")
        if session.pending_action is not None or self.clock()-session.last_action < .8 or session.action_count >= 24:
            raise Problem(429,"action_limit")
        session.pending_action=action
        session.last_action=self.clock()
        session.action_count+=1

    def capture(self, session, packet, view):
        self.expire()
        if self.active is session:
            self.latest=packet
            self.last_capture=self.clock()
            self.seq+=1
            self.view=view

    def close(self, session):
        if session is self.active:
            self.release()
        else:
            self.waiting.remove(session)


def run_guest(room, stop, image, runtime):
    while not stop.is_set():
        machine = None
        try:
            machine=Machine(image,runtime)
            boot_limit=time.monotonic()+120
            while not stop.is_set():
                if machine.process.poll() is not None or time.monotonic() >= boot_limit:
                    raise RuntimeError("guest startup failed")
                try:
                    if verb(machine.run,"ready",2) == "desktop": break
                except (OSError,ValueError):
                    stop.wait(1)
            if stop.is_set(): break
            dismiss_boot_overview(machine.run)
            while not stop.is_set():
                with room.lock:
                    room.expire()
                    if room.reset: break
                    room.ready=True
                    room.fault=False
                    room.assign()
                    session=room.active
                    action=None
                    if session:
                        action=session.pending_action
                        session.pending_action=None
                if session:
                    state=verb(machine.run, action or "ready", 6)
                    packet=frame(machine.run)
                    with room.lock: room.capture(session,packet,state)
                elif machine.process.poll() is not None:
                    raise RuntimeError("guest stopped")
                stop.wait(.85)
        except Exception as error:
            with room.lock: room.fault=True
            print("Guest unavailable:",type(error).__name__,flush=True)
        finally:
            with room.lock:
                room.release()
                room.reset=False
            if machine: machine.close()
        stop.wait(5 if room.fault else 1)


class Handler(BaseHTTPRequestHandler):
    server_version="NograDesktop/1"
    def log_message(self,*_): pass

    def send(self,status,data,mime="application/json",extra=None):
        if mime=="application/json":
            data=json.dumps(data,separators=(",",":")).encode()
        self.send_response(status)
        for k,v in {"Content-Type":mime,"Content-Length":str(len(data)),"Cache-Control":"no-store, private",
                    "X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer",**(extra or {})}.items():
            self.send_header(k,v)
        self.end_headers()
        self.wfile.write(data)

    def handle_api(self,method):
        try:
            if "?" in self.path or not self.path.startswith(BASE): raise Problem(404,"unknown_route")
            route=self.path[len(BASE):]
            if method=="POST" and route=="worker" and getattr(self.server,"relay",None):
                self.server.relay.handle(self);return
            value=None
            if method=="POST":
                if self.headers.get("Origin") != self.server.origin: raise Problem(403,"origin_denied")
                if self.headers.get("Content-Type","").split(";")[0]!="application/json": raise Problem(415,"json_required")
                length=self.headers.get("Content-Length","")
                if not length.isascii() or not length.isdigit() or len(length)>3 or not 1<=int(length)<=128:
                    raise Problem(413,"body_too_large")
                value=json.loads(self.rfile.read(int(length)))
                if not isinstance(value,dict): raise Problem(400,"invalid_body")
            room=self.server.room
            mime="application/json";extra=None;status=200
            with room.lock:
                if method=="GET" and route=="status":
                    data=room.public()
                    if getattr(self.server,"relay",None):
                        data.update(service="nogra-rc9-desktop-relay",protocol=1)
                elif method=="POST" and route=="session" and value=={}:
                    peer=self.headers.get("X-Nogra-Desktop-Peer",self.client_address[0])[:80]
                    data=room.enter(peer);status=201
                else:
                    if (method,route) not in {("GET","session"),("GET","frame"),("POST","action"),("POST","close")}:
                        raise Problem(404,"unknown_route")
                    auth=self.headers.get("Authorization","")
                    session=room.authenticate(auth[7:] if auth.startswith("Bearer ") else "")
                    if method=="GET" and route=="session": data=room.snapshot(session)
                    elif method=="GET" and route=="frame":
                        if room.snapshot(session)["state"]!="live": raise Problem(409,"frame_unavailable")
                        data,digest=room.latest;mime="image/jpeg";extra={"X-Frame-Sequence":str(room.seq),"X-Frame-SHA256":digest}
                    elif route=="action":
                        if set(value)!={"action"} or not isinstance(value["action"],str): raise Problem(400,"invalid_action")
                        room.act(session,value["action"]);data={"accepted":True};status=202
                    elif value=={}: room.close(session);data={"closed":True}
                    else: raise Problem(400,"invalid_body")
            self.send(status,data,mime,extra)
        except Problem as e: self.send(e.status,{"error":e.code})
        except (ValueError,TypeError,UnicodeError): self.send(400,{"error":"invalid_json"})
        except (OSError,TimeoutError): pass
    def do_GET(self): self.handle_api("GET")
    def do_POST(self): self.handle_api("POST")


class Server(ThreadingHTTPServer):
    daemon_threads=True
    request_queue_size=12
    slots=threading.BoundedSemaphore(12)
    def process_request(self,request,address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request);return
        request.settimeout(4)
        super().process_request(request,address)
    def process_request_thread(self,request,address):
        try: super().process_request_thread(request,address)
        finally: self.slots.release()


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--image",type=Path)
    parser.add_argument("--worker-public-key",type=Path)
    parser.add_argument("--runtime",type=Path)
    parser.add_argument("--origin",default="https://nograos.com")
    parser.add_argument("--port",default=18878,type=int)
    args=parser.parse_args()
    if args.origin!="https://nograos.com" and urlsplit(args.origin).hostname!="127.0.0.1": parser.error("unexpected origin")
    os.umask(0o077)
    if not args.worker_public_key and not (args.image and args.runtime):parser.error("explicit guest or relay configuration required")
    room=Room();stop=threading.Event()
    server=Server(("127.0.0.1",args.port),Handler)
    server.origin=args.origin;server.room=room
    thread=None
    if args.worker_public_key:
        server.relay=Relay(room,args.worker_public_key.resolve())
    else:
        args.runtime.mkdir(mode=0o700,parents=True,exist_ok=True)
        thread=threading.Thread(target=run_guest,args=(room,stop,args.image.resolve(),args.runtime.resolve()))
        thread.start()
    def halt(*_): stop.set();threading.Thread(target=server.shutdown,daemon=True).start()
    signal.signal(signal.SIGTERM,halt)
    try:server.serve_forever()
    finally:
        stop.set()
        if thread:thread.join()
        server.server_close()
if __name__=="__main__": main()
