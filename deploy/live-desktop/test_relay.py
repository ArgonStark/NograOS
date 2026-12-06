import base64
import hashlib
from io import BytesIO
import json
from pathlib import Path
import secrets
import subprocess
import tempfile
import time
import unittest

from gateway import Problem, Room
from relay import Relay, openssl, signature_input


class FakeRequest:
    def __init__(self,body,headers):
        self.headers=headers
        self.rfile=BytesIO(body)
        self.reply=None
    def send(self,status,data):self.reply=(status,data)


class RelayTests(unittest.TestCase):
    def setUp(self):
        self.directory=tempfile.TemporaryDirectory()
        keydir=Path(self.directory.name)
        self.key=keydir/"worker.key";self.pub=keydir/"worker.pub"
        subprocess.run(["openssl","genpkey","-algorithm","ED25519","-out",self.key],check=True,capture_output=True)
        subprocess.run(["openssl","pkey","-in",self.key,"-pubout","-out",self.pub],check=True,capture_output=True)
        self.now=100
        self.room=Room(lambda:self.now);self.relay=Relay(self.room,self.pub)
        self.epoch="a"*32

    def tearDown(self):self.directory.cleanup()

    def packet(self,**changes):
        return {"epoch":self.epoch,"state":"ready","lease":"","view":"desktop","ack":0,"jpeg":"",**changes}

    def test_authentication_covers_body_and_rejects_replay(self):
        body=json.dumps(self.packet()).encode();stamp=str(int(time.time()));nonce=secrets.token_hex(16)
        sig=openssl(self.key,signature_input(stamp,nonce,body)).hex()
        headers={"X-Desktop-Time":stamp,"X-Desktop-Nonce":nonce,"X-Desktop-Signature":sig,"Content-Length":str(len(body))}
        for wrong in (dict(headers,**{"X-Desktop-Signature":"0"*128}),dict(headers,**{"X-Desktop-Time":str(int(stamp)-100)}),{}):
            with self.assertRaises(Problem):self.relay.handle(FakeRequest(body,wrong))
        with self.assertRaises(Problem):self.relay.handle(FakeRequest(body.replace(b"ready",b"start"),headers))
        f=FakeRequest(body,headers);self.relay.handle(f);self.assertEqual(f.reply,(200,{"operation":"idle"}))
        with self.assertRaises(Problem):self.relay.handle(FakeRequest(body,headers))

    def test_worker_disconnect_erases_latest_and_prevents_guest_reuse(self):
        self.relay.exchange(self.packet())
        visitor=self.room.enter("one");p=self.relay.exchange(self.packet())
        frame=self.packet(state="frame",lease=p["lease"],jpeg=base64.b64encode(b"\xff\xd8ok\xff\xd9").decode())
        self.relay.exchange(frame)
        self.room.act(self.room.active,"graph")
        action=self.relay.exchange(frame)
        self.assertEqual((action["action"],action["number"]),("graph",1))
        self.assertEqual(self.relay.exchange(frame),action)
        self.assertIsNone(self.relay.exchange({**frame,"ack":1,"view":"graph"})["action"])
        self.assertEqual(self.room.snapshot(self.room.active)["state"],"live")
        self.now+=6;self.assertEqual(self.room.public()["state"],"busy")
        self.assertIsNone(self.room.latest)
        self.now+=8
        with self.assertRaises(Problem):self.room.authenticate(visitor["token"])
        self.assertEqual(self.relay.exchange(frame),{"operation":"reset"})
        self.assertEqual(self.relay.exchange(self.packet(epoch="b"*32)),{"operation":"idle"})
        self.assertEqual(self.relay.exchange(frame),{"operation":"reset"})
        self.assertIsNone(self.room.latest)

if __name__=="__main__":unittest.main()
