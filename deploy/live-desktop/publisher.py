#!/usr/bin/python3 -B
"""Send signed, short HTTPS requests. All returned commands are fixed guest verbs."""
import argparse
import base64
import json
import os
from pathlib import Path
import secrets
import signal
import threading
import time
from urllib.request import build_opener, HTTPRedirectHandler, Request

from relay import ID, WORKER_PATH, openssl, signature_input
from vm import ACTIONS, Machine, dismiss_boot_overview, frame, verb

class FixedOrigin(HTTPRedirectHandler):
    def redirect_request(self,*_):return None


def exchange(origin,key,packet):
    body=json.dumps(packet,separators=(",",":")).encode()
    stamp=str(int(time.time()));nonce=secrets.token_hex(16)
    sig=openssl(key,signature_input(stamp,nonce,body)).hex()
    req=Request(origin+WORKER_PATH,data=body,headers={"Content-Type":"application/json","X-Desktop-Time":stamp,
                "X-Desktop-Nonce":nonce,"X-Desktop-Signature":sig,"Connection":"close"})
    with build_opener(FixedOrigin()).open(req,timeout=4) as response:
        if response.status!=200 or response.geturl()!=origin+WORKER_PATH:raise ValueError("Invalid relay")
        reply=json.loads(response.read(1025))
    if reply in ({"operation":"idle"},{"operation":"reset"}):return reply
    if not (isinstance(reply,dict) and set(reply)=={"operation","lease","action","number"} and reply["operation"]=="active"
          and isinstance(reply["lease"],str) and ID.fullmatch(reply["lease"]) and
          (reply["action"] is None or reply["action"] in ACTIONS) and type(reply["number"]) is int and 0<=reply["number"]<=24):
        raise ValueError("Invalid relay operation")
    return reply


def run(image,runtime,key,origin,stop):
    while not stop.is_set():
        machine=None
        try:
            machine=Machine(image,runtime)
            epoch=secrets.token_hex(16);lease="";ack=0;view="desktop";booted=False
            began=success=time.monotonic()
            while not stop.is_set() and machine.process.poll() is None:
                if not booted:
                    if time.monotonic()-began>120:break
                    try:booted=verb(machine.run,"ready",1)=="desktop"
                    except (OSError,ValueError):pass
                    if booted:dismiss_boot_overview(machine.run)
                state="ready" if booted else "starting";jpeg=""
                if lease:
                    view=verb(machine.run,"ready",3)
                    jpeg=base64.b64encode(frame(machine.run)[0]).decode("ascii");state="frame"
                try:
                    reply=exchange(origin,key,{"epoch":epoch,"state":state,"lease":lease,"ack":ack,"view":view,"jpeg":jpeg})
                except (OSError,ValueError):
                    if lease and time.monotonic()-success>8:break
                    stop.wait(1);continue
                success=time.monotonic()
                if reply["operation"]=="reset":break
                if reply["operation"]=="active":
                    if not booted or (lease and lease!=reply["lease"]):break
                    lease=reply["lease"]
                    if reply["action"] is not None and reply["number"]>ack:
                        if reply["number"]!=ack+1:break
                        view=verb(machine.run,reply["action"],8);ack=reply["number"]
                elif lease:break
                stop.wait(.85)
        except Exception as e:
            print("Guest restart:",type(e).__name__,flush=True)
        finally:
            if machine:machine.close()
        stop.wait(1)


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--image",required=True,type=Path);parser.add_argument("--runtime",required=True,type=Path)
    parser.add_argument("--key",required=True,type=Path);args=parser.parse_args()
    os.umask(0o077);args.runtime.mkdir(mode=0o700,parents=True,exist_ok=True)
    stop=threading.Event();signal.signal(signal.SIGTERM,lambda *_:stop.set())
    run(args.image.resolve(),args.runtime.resolve(),args.key.resolve(),"https://nograos.com",stop)
