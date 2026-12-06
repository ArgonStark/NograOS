"""Contract, Unix HTTP surface and budget checks with an in-memory upstream."""
from contextlib import contextmanager
import hashlib
from http.client import HTTPConnection
import json
from pathlib import Path
import socket
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch, Mock

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"os/live"))
from test_market_hosted import OFFER_URL, offer, model, Response
from mission_preview import Endpoint, LocalMarket, PreviewServer, evaluate
from urllib.request import Request

NOW = 1_800_000_000


class MissionTests(unittest.TestCase):
    def test_scenarios_and_digest(self):
        rows = offer(model(model="test/paused", available=False, price_valid_until_unix_s=0),
                     model(model="test/expensive", amount_atomic="14000000"),
                     model(model="test/value", amount_atomic="7000000"))
        for scenario, reason in [("budget", "lowest_fitting_price"), ("capacity", "capacity_exceeded"),
                                 ("zero", "over_budget")]:
            result = evaluate(scenario, rows, NOW)
            self.assertEqual(result["reason"], reason)
            self.assertEqual(result["selected_model"], "test/value" if scenario == "budget" else None)
            self.assertEqual([x["model"] for x in result["offers"]], ["test/value", "test/expensive"])
            self.assertEqual((result["spent_atomic"], result["transactions"]), ("0", 0))
            digest=result.pop("evidence_sha256")
            self.assertEqual(digest,hashlib.sha256(json.dumps(result,sort_keys=True,separators=(",",":")).encode()).hexdigest())

    def test_expiry_tiebreak_and_exact_bounds(self):
        equal = offer(model(model="test/z", amount_atomic="10000000"),
                      model(model="test/a", amount_atomic="10000000"),
                      model(model="test/over", amount_atomic="9007199254740993"))
        self.assertEqual(evaluate("budget", equal, NOW)["selected_model"], "test/a")
        self.assertEqual(evaluate("budget", equal, NOW+60)["reason"], "no_current_offers")

    def test_scope_and_tls_opener(self):
        for req in [Request("https://example.com/"),Request(OFFER_URL,method="POST")]:
            with self.assertRaises(ValueError), LocalMarket().open(req,3):
                self.fail("unexpected request")

    def test_unix_http_and_fail_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            name=str(Path(tmp)/"s")
            with PreviewServer(name,Endpoint) as server:
                server.opener=Mock()
                t=threading.Thread(target=server.serve_forever)
                t.start()
                def request(method,path):
                    c=HTTPConnection("localhost")
                    c.sock=socket.socket(socket.AF_UNIX)
                    c.sock.connect(name)
                    c.request(method,path)
                    resp=c.getresponse()
                    result=resp.status,json.loads(resp.read()),resp.getheader("Cache-Control")
                    c.close()
                    return result
                try:
                    path="/api/mission-preview/v1/budget"
                    for method,url,status in [("POST",path,405),("GET",path+"?budget=1",404),("GET","/health",404)]:
                        self.assertEqual(request(method,url)[0],status)
                    server.opener.open.assert_not_called()
                    current=int(time.time())
                    payload=offer(model(amount_atomic="1",price_valid_until_unix_s=current+60))
                    server.opener.open.return_value=Response(json.dumps(payload).encode(),url=OFFER_URL)
                    status,d,cache=request("GET",path)
                    self.assertEqual((status,d["decision"],cache),(200,"recommend","no-store"))
                    req=server.opener.open.call_args.args[0]
                    self.assertEqual((req.full_url,req.method,req.data),(OFFER_URL,"GET",None))
                    server.opener.open.side_effect=TimeoutError()
                    self.assertEqual(request("GET",path),(503,{"error":"live_offer_unavailable"},"no-store"))
                    server.opener.open.side_effect=None
                    server.opener.open.return_value=Response(b'{"version":1,"version":1}',url=OFFER_URL)
                    self.assertEqual(request("GET",path)[0],503)
                finally:
                    server.shutdown(); t.join()


if __name__=="__main__":
    unittest.main()
