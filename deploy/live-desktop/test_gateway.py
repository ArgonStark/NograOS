import json
import threading
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from gateway import ACTIVE_SECS, BASE, Handler, IDLE_SECS, Problem, Room, Server


class RoomTests(unittest.TestCase):
    def setUp(self):
        self.now=1000
        self.room=Room(lambda:self.now)
        self.room.ready=True

    def test_expiry_erases_frame_and_requires_clean_guest_for_next_visitor(self):
        a=self.room.enter("one");b=self.room.enter("two")
        self.assertEqual(self.room.snapshot(self.room.authenticate(b["token"]))["position"],1)
        self.room.capture(self.room.active,(b"first","digest"),"economic")
        self.now+=IDLE_SECS-1
        self.room.authenticate(b["token"])
        self.now+=2
        with self.assertRaises(Problem):self.room.authenticate(a["token"])
        self.assertTrue(self.room.reset)
        self.assertIsNone(self.room.latest)
        self.room.assign()
        self.assertIsNone(self.room.active)
        self.room.reset=False
        self.room.ready=True
        self.room.assign()
        self.assertEqual(self.room.snapshot(self.room.active)["state"],"connecting")
        self.assertEqual(self.room.view,"desktop")

    def test_stale_frame_absolute_deadline_and_queue_bounds(self):
        a=self.room.enter("one")
        self.room.enter("two");self.room.enter("three")
        for peer in ("one","four"):
            with self.assertRaises(Problem):self.room.enter(peer)
        self.room.capture(self.room.active,(b"first","digest"),"mission")
        self.now+=6
        s=self.room.authenticate(a["token"])
        self.assertEqual(self.room.snapshot(s)["frame"],0)
        with self.assertRaises(Problem):self.room.act(s,"economic")
        for _ in range(ACTIVE_SECS//10-1):
            self.now+=10
            self.room.authenticate(a["token"])
        self.now+=10
        with self.assertRaises(Problem):self.room.authenticate(a["token"])


class HttpTests(unittest.TestCase):
    def setUp(self):
        self.server=Server(("127.0.0.1",0),Handler)
        self.server.room=Room();self.server.room.ready=True
        self.server.origin="http://127.0.0.1:"+str(self.server.server_address[1])
        self.thread=threading.Thread(target=self.server.serve_forever);self.thread.start()

    def tearDown(self):
        self.server.shutdown();self.thread.join();self.server.server_close()

    def send(self,path,body=None,token="",origin=None):
        req=Request(self.server.origin+BASE+path,data=None if body is None else json.dumps(body).encode(),
                    headers={"Origin":origin or self.server.origin,"Content-Type":"application/json","Authorization":"Bearer "+token})
        try:
            with urlopen(req,timeout=2) as res:return res.status,res.read()
        except HTTPError as e:
            with e:return e.code,e.read()

    def test_status_distinguishes_the_relay_from_local_guest_gateway(self):
        _,data=self.send("status")
        self.assertNotIn("service",json.loads(data))
        self.server.relay=object()
        _,data=self.send("status")
        status=json.loads(data)
        self.assertEqual(status["service"],"nogra-rc9-desktop-relay")
        self.assertEqual(status["protocol"],1)
        self.assertEqual(status["capacity"],1)

    def test_routes_allowlist_and_token_isolation(self):
        self.assertEqual(self.send("session",{},origin="https://elsewhere.invalid")[0],403)
        status,data=self.send("session",{});self.assertEqual(status,201)
        token=json.loads(data)["token"]
        self.server.room.capture(self.server.room.active,(b"image","hash"),"desktop")
        self.assertEqual(self.send("frame",token=token),(200,b"image"))
        for k in ("terminal","keyboard","clipboard","files","https://elsewhere.invalid","sign"):
            self.assertEqual(self.send("action",{"action":k},token)[0],400)
        for path in ("shell","file","frame?path=/etc","pay","../"):
            self.assertEqual(self.send(path,{},token)[0],404)
        self.assertEqual(self.send("frame")[0],401)
        self.assertEqual(self.send("frame",token="x"*43)[0],401)
        self.assertEqual(self.send("action",{"action":"mission","text":"input"},token)[0],400)
        self.assertEqual(self.send("action",{"action":"mission"},token)[0],202)
        self.assertEqual(self.send("action",{"action":"graph"},token)[0],429)
        self.assertEqual(self.send("close",{},token)[0],200)
        self.assertEqual(self.send("frame",token=token)[0],401)

if __name__=="__main__":unittest.main()
