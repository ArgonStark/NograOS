"""Read-only VPS mission previews using the native Marketplace offer contract."""
import argparse
from contextlib import contextmanager
import hashlib
from http.client import HTTPSConnection, HTTPException
from http.server import BaseHTTPRequestHandler
import json
from pathlib import Path
import socket
from socketserver import UnixStreamServer
import ssl
import time

from market_hosted import OFFER_URL, parse_offers
from market_sellers import read_market_json

SOURCE = "/api/mainnet/inference/offer"
ROOT = "/api/mission-preview/v1/"
SCENARIOS = {
    "budget": (10_000_000, 512, 64),
    "capacity": (20_000_000, 4096, 256),
    "zero": (0, 512, 64),
}


class LocalMarket:
    """GET the fixed public route through local Caddy and verify its TLS identity."""
    @contextmanager
    def open(self, request, timeout):
        if request.full_url != OFFER_URL or request.get_method() != "GET" or request.data is not None:
            raise ValueError("Unexpected market request")
        # No proxy, environmental credential, DNS lookup, or outbound route is needed.
        connection = HTTPSConnection("nograos.com", timeout=timeout)
        with socket.create_connection(("127.0.0.1", 443), timeout=timeout) as local:
            connection.sock = ssl.create_default_context().wrap_socket(local, server_hostname="nograos.com")
            try:
                connection.request("GET", SOURCE, headers={"Accept": "application/json", "Connection": "close"})
                with connection.getresponse() as response:
                    response.url = OFFER_URL
                    yield response
            finally:
                connection.close()


def evaluate(scenario, data, now):
    budget, prompt, tokens = SCENARIOS[scenario]
    rows = []
    for offer in sorted(parse_offers(data, now), key=lambda o: (o.tinybar, o.model)):
        reason = "fits"
        if offer.max_bytes < prompt or offer.max_tokens < tokens:
            reason = "capacity_exceeded"
        elif offer.tinybar > budget:
            reason = "over_budget"
        rows.append({"model": offer.model, "amount_atomic": str(offer.tinybar),
                     "price_valid_until_unix_s": offer.expires, "max_prompt_bytes": offer.max_bytes,
                     "max_output_tokens": offer.max_tokens, "eligible": reason == "fits", "reason": reason})
    selected = next((row["model"] for row in rows if row["eligible"]), None)
    if selected:
        reason = "lowest_fitting_price"
    elif not rows:
        reason = "no_current_offers"
    elif any(row["reason"] == "over_budget" for row in rows):
        reason = "over_budget"
    else:
        reason = "capacity_exceeded"
    result = {"version": 1, "scenario": scenario, "source": SOURCE, "observed_at_unix_s": now,
              "budget_atomic": str(budget), "required_prompt_bytes": prompt, "required_output_tokens": tokens,
              "unit": "tinybar", "decision": "recommend" if selected else "decline", "reason": reason,
              "selected_model": selected, "offers": rows, "spent_atomic": "0", "transactions": 0}
    canonical = json.dumps(result, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode()
    result["evidence_sha256"] = hashlib.sha256(canonical).hexdigest()
    return result


def observe(scenario, opener):
    data = read_market_json(OFFER_URL, opener=opener, max_bytes=1024 * 1024)
    return evaluate(scenario, data, int(time.time()))


class Endpoint(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, result):
        body = json.dumps(result, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Allow", "GET")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_GET(self):
        scenario = self.path.removeprefix(ROOT)
        if self.path != ROOT + scenario or scenario not in SCENARIOS:
            self.reply(404, {"error": "unknown_scenario"})
            return
        if self.headers.get("Transfer-Encoding") or self.headers.get("Content-Length", "0") != "0":
            self.reply(400, {"error": "request_body_not_supported"})
            return
        try:
            result = observe(scenario, self.server.opener)
        except (ValueError, OSError, HTTPException, RecursionError):
            self.reply(503, {"error": "live_offer_unavailable"})
            return
        self.reply(200, result)

    def reject(self):
        self.reply(405, {"error": "method_not_allowed"})

    do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = reject


class PreviewServer(UnixStreamServer):
    # One upstream GET at a time bounds pressure on the existing market; no response is cached.
    request_queue_size = 8

    def get_request(self):
        client, address = super().get_request()
        client.settimeout(4)
        return client, address


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--socket", type=Path, required=True)
    args = parser.parse_args()
    with PreviewServer(str(args.socket), Endpoint) as server:
        server.opener = LocalMarket()
        args.socket.chmod(0o660)
        server.serve_forever()
