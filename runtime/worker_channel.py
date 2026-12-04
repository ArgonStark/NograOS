"""Private, loopback-only job channel. Use a worker-initiated SSH tunnel between hosts."""
import argparse
from contextlib import closing
import hashlib
import hmac
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import re
from pathlib import Path
import secrets
import signal
import socket
import sqlite3
import subprocess
import sys
import threading
import time

import context_channel
import inference_queue
import inference_quotes
from delivery import DEFAULT_INTAKE_BIN, SCHEMA, WorkerBusy, enqueue, infer, validate_recipient, verify_row, worker_slot

MAX_BODY = 128 * 1024
REQUEST_TIMEOUT = 10
LEASE_SECONDS = 120
LIVENESS_SECONDS = 20
HEARTBEAT_SECONDS = 5


def digest(value):
    return hashlib.sha256(value.encode("utf-8")).digest()


def connect(path):
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=rw", uri=True, timeout=2)
    db.execute("PRAGMA foreign_keys=ON")
    return db


def handoff_reservation(db, recipient, intake_bin, now, *, inference=False):
    """Within the claim transaction, return the order to skip if its handoff fails."""
    slot = db.execute("""
        SELECT reserved_order, reserved_until_s FROM worker_capacity
        WHERE slot=1 AND reserved_order IS NOT NULL AND typeof(reserved_until_s)='integer'
          AND reserved_until_s>?
    """, (now,)).fetchone()
    if not slot:
        return None
    order_id, expires = slot
    # A worker may start before checkout creates its own ledger. Only look up
    # the current slot and its primary-key rows, including on idle polls.
    tables = db.execute("""SELECT count(*) FROM sqlite_schema WHERE type='table'
                           AND name IN ('payment_orders','payment_attempts','checkout_bindings')""").fetchone()[0]
    if tables != 3:
        return order_id
    bound = db.execute("""
        SELECT json_extract(a.snapshot_json,'$.service_id') FROM checkout_bindings b JOIN payment_attempts p USING(order_id)
        JOIN admissions a USING(order_id)
        WHERE b.order_id=? AND p.status='settled' AND
              CASE WHEN json_valid(a.snapshot_json)
                   THEN json_extract(a.snapshot_json,'$.quote.deadline_unix_s') END=?
    """, (order_id, expires)).fetchone()
    if not bound or (bound[0] == inference_queue.SERVICE) != inference:
        return order_id
    try:
        if inference:
            inference_queue.enqueue_reserved(db, order_id, expires, recipient)
        else:
            enqueue(db, order_id, recipient, intake_bin=intake_bin)
    except (ValueError, KeyError, TypeError, IndexError, RecursionError, sqlite3.IntegrityError):
        return order_id
    return None


def claim(path, db, owner, renewable=False, *, settled_recipient=None, intake_bin=DEFAULT_INTAKE_BIN,
          inference_profile=None):
    # The file lock prevents a local dispatcher and a remote claim selecting work together.
    with worker_slot(path), db:
        db.execute("BEGIN IMMEDIATE")
        now = int(time.time())
        db.execute("DELETE FROM worker_leases WHERE completed=0 AND expires_s<=?", (now,))
        if db.execute("SELECT 1 FROM worker_leases WHERE completed=0").fetchone():
            return None
        blocked_order = None
        if settled_recipient:
            blocked_order = handoff_reservation(db, settled_recipient, intake_bin, now, inference=inference_profile is not None)
            now = int(time.time())  # Validation can cross a delivery deadline.
        jobs = db.execute("""
            SELECT d.order_id, a.request_json, a.snapshot_json FROM deliveries d JOIN admissions a USING(order_id)
            WHERE d.state IN ('queued','running')
            ORDER BY COALESCE(d.last_attempt_ns, d.queued_s * 1000000000), d.rowid
        """)
        for order_id, raw, snapshot_json in jobs:
            if order_id == blocked_order:
                continue
            order, snapshot = json.loads(raw), json.loads(snapshot_json)
            if (order.get("version") != (2 if inference_profile else 1)
                    or order["order_id"] != order_id or snapshot["order_id"] != order_id
                    or snapshot["status"] != "quoted" or snapshot["guard"]["decision"] != "approved"):
                continue
            deadline = snapshot["quote"]["deadline_unix_s"]
            if deadline <= now:
                db.execute("UPDATE deliveries SET state='expired',ended_s=? WHERE order_id=?", (now, order_id))
                continue
            if inference_profile:
                try:
                    _, _, profile, prompt_tokens = inference_queue.reservation(db, order_id)
                except ValueError:
                    continue
                if profile != inference_profile:
                    continue
                pos = 0
                task = {"version": 2, "service_id": inference_queue.SERVICE, "request": inference_queue.execution_request(order),
                        "profile_sha256": profile, "prompt_tokens": prompt_tokens}
            else:
                pos = db.execute("SELECT COUNT(*) FROM delivery_rows WHERE order_id=?", (order_id,)).fetchone()[0]
                task = {"version": 1, "position": pos, "question": order["question"], "document": order["documents"][pos]}
            attempt_deadline = min(deadline, now + LEASE_SECONDS)
            expires = min(attempt_deadline, now + LIVENESS_SECONDS) if renewable else attempt_deadline
            lease = secrets.token_urlsafe(32)
            token = digest(lease)
            db.execute("INSERT INTO worker_leases VALUES(?,?,?,?,?,?,0)",
                       (token, owner, order_id, pos, digest(raw), expires))
            if renewable:
                db.execute("INSERT INTO renewable_worker_leases VALUES(?,?)", (token, attempt_deadline))
            db.execute("""UPDATE deliveries SET state='running', started_s=COALESCE(started_s,?),
                       last_attempt_ns=?,worker='private-worker' WHERE order_id=?""", (now, time.time_ns(), order_id))
            task.update(lease=lease, order_id=order_id, expires_unix_s=expires)
            if renewable:
                task["attempt_deadline_unix_s"] = attempt_deadline
            return task
        return None


def renew(db, owner, body, *, inference=False):
    if set(body) != {"lease"} or not isinstance(body["lease"], str) or len(body["lease"]) != 43:
        raise ValueError("invalid renewal")
    token = digest(body["lease"])
    with db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("""
            SELECT l.expires_s,r.attempt_deadline_s,l.job_digest,a.request_json FROM worker_leases l
            JOIN renewable_worker_leases r USING(token_hash) JOIN admissions a USING(order_id)
            JOIN deliveries d USING(order_id)
            WHERE l.token_hash=? AND l.owner_hash=? AND l.completed=0 AND d.state='running'
        """, (token, owner)).fetchone()
        now = int(time.time())
        if (row is None or now >= row[0] or now >= row[1] or digest(row[3]) != row[2]
                or inference_queue.is_inference(json.loads(row[3])) != inference):
            return None
        expires = min(row[1], max(row[0], now + LIVENESS_SECONDS))
        db.execute("UPDATE worker_leases SET expires_s=? WHERE token_hash=?", (expires, token))
        return {"expires_unix_s": expires}


def complete(db, owner, body, *, inference=False):
    if (set(body) != {"lease", "output", "inference_ms"} or not isinstance(body["lease"], str)
            or len(body["lease"]) != 43 or type(body["inference_ms"]) is not int
            or not 0 <= body["inference_ms"] <= LEASE_SECONDS * 1000):
        raise ValueError("invalid result")
    token = digest(body["lease"])
    with db:
        db.execute("BEGIN IMMEDIATE")
        job = db.execute("""
            SELECT l.order_id,l.position,l.job_digest,l.expires_s,l.completed,a.request_json,d.state
            FROM worker_leases l JOIN admissions a USING(order_id) JOIN deliveries d USING(order_id)
            WHERE l.token_hash=? AND l.owner_hash=?
        """, (token, owner)).fetchone()
        if job is None:
            return False
        order_id, pos, job_digest, expires, completed, raw, state = job
        if digest(raw) != job_digest or (not completed and (time.time() >= expires or state != "running")):
            return False
        order = json.loads(raw)
        if inference != inference_queue.is_inference(order):
            return False
        row = inference_queue.result_for(db, order_id, body["output"]) if inference else verify_row(order["documents"][pos], body["output"])
        if completed:
            saved = db.execute("SELECT row_json FROM delivery_rows WHERE order_id=? AND position=?",
                               (order_id, pos)).fetchone()
            return bool(saved and json.loads(saved[0]) == row)
        if inference and time.time() >= expires:
            return False
        db.execute("INSERT INTO delivery_rows VALUES(?,?,?,?)", (order_id, pos, json.dumps(row), body["inference_ms"]))
        db.execute("UPDATE worker_leases SET completed=1 WHERE token_hash=?", (token,))
        if inference:
            db.execute("UPDATE deliveries SET state='delivered',ended_s=unixepoch(),result_json=? WHERE order_id=?",
                       (json.dumps(row), order_id))
        elif pos + 1 == len(order["documents"]):
            rows = db.execute("SELECT row_json FROM delivery_rows WHERE order_id=? ORDER BY position", (order_id,))
            result = {"order_id": order_id, "rows": [json.loads(r[0]) for r in rows]}
            db.execute("UPDATE deliveries SET state='delivered',ended_s=?,result_json=? WHERE order_id=?",
                       (int(time.time()), json.dumps(result), order_id))
        return True


# Creating this table opts this database into renewable capacity. Checkout fails
# closed on an empty/expired row, including after a queue restart or lost worker.
OFFER_SCHEMA = """
CREATE TABLE IF NOT EXISTS worker_offer_heartbeat (
    slot INTEGER PRIMARY KEY CHECK(slot=1), owner BLOB NOT NULL,
    profile TEXT NOT NULL, max_window_s INTEGER NOT NULL, fresh_until_s INTEGER NOT NULL
)
"""
OFFER_INTERVAL = 5
OFFER_FRESH_SECONDS = 15


def publish_capacity(db, owner, profile, expected_profile, max_window):
    with db:
        db.execute("BEGIN IMMEDIATE")
        busy = db.execute("""
            SELECT EXISTS(SELECT 1 FROM deliveries WHERE state IN ('queued','running')) OR
                   EXISTS(SELECT 1 FROM worker_leases WHERE completed=0 AND expires_s>unixepoch())
        """).fetchone()[0]
        if profile != expected_profile or busy:
            db.execute("DELETE FROM worker_offer_heartbeat WHERE slot=1")
            return False
        db.execute("""
            INSERT INTO worker_capacity(slot, available_until_s) VALUES(1, unixepoch()+?)
            ON CONFLICT(slot) DO UPDATE SET available_until_s=
                max(excluded.available_until_s, coalesce(worker_capacity.reserved_until_s,0))
        """, (max_window + OFFER_INTERVAL,))
        db.execute("""
            INSERT OR REPLACE INTO worker_offer_heartbeat
                (slot,owner,profile,max_window_s,fresh_until_s) VALUES(1,?,?,?,unixepoch()+?)
        """, (owner, profile, max_window, OFFER_FRESH_SECONDS))
        return True


def handler_for(path, credential, *, settled_recipient=None, intake_bin=DEFAULT_INTAKE_BIN,
                capacity_window=None, capacity_profile=None, text_inference=False):
    if text_inference and capacity_window is None:
        raise ValueError("text inference requires authenticated capacity")
    if capacity_window is not None or capacity_profile is not None:
        if (type(capacity_window) is not int or not 1 <= capacity_window <= 300 or
                not isinstance(capacity_profile, str) or not re.fullmatch(r"[a-f0-9]{64}", capacity_profile)):
            raise ValueError("capacity publication needs a 1-300 second window and a pinned profile")
        with closing(connect(path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            db.execute(OFFER_SCHEMA)
            if text_inference:
                db.execute(inference_quotes.SCHEMA)
                if settled_recipient is not None:
                    db.execute(inference_queue.SCHEMA)
            db.execute("DELETE FROM worker_offer_heartbeat")
    if settled_recipient is not None:
        validate_recipient(settled_recipient)
        if not intake_bin.is_file() or not os.access(intake_bin, os.X_OK):
            raise ValueError("settled-order handoff requires an executable intake validator")
    owner = digest(credential)
    quote_routes = ("/worker/inference/quote/claim", "/worker/inference/quote/complete") if text_inference else ()
    inference_routes = ("/worker/inference/candidate", "/worker/inference/reserve",
                        "/worker/inference/claim", "/worker/inference/renew",
                        "/worker/inference/complete") if text_inference and settled_recipient is not None else ()

    class Handler(BaseHTTPRequestHandler):
        def setup(self):
            super().setup()
            self.connection.settimeout(REQUEST_TIMEOUT)

            def end_request():
                try:
                    self.connection.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

            self.limit = threading.Timer(REQUEST_TIMEOUT, end_request)
            self.limit.daemon = True
            self.limit.start()

        def finish(self):
            try:
                super().finish()
            finally:
                self.limit.cancel()

        def log_message(self, fmt, *args):
            pass  # URLs and malformed request lines can contain private material.

        def reply(self, status, value=None):
            data = json.dumps(value).encode() if value is not None else b""
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            try:
                self.end_headers()
                if data:
                    self.wfile.write(data)
            except (ConnectionError, TimeoutError):
                self.close_connection = True

        def do_POST(self):
            auth = self.headers.get_all("Authorization", [])
            if len(auth) != 1 or not hmac.compare_digest(auth[0].encode("latin-1"), ("Bearer " + credential).encode()):
                return self.reply(401)
            if self.path == "/worker/capacity" and capacity_window is None:
                return self.reply(404)
            if self.path not in ("/worker/capacity", "/worker/claim", "/worker/renew", "/worker/complete",
                                 "/worker/context/claim", "/worker/context/complete", "/worker/context/release") + inference_routes + quote_routes:
                return self.reply(404)
            lengths = self.headers.get_all("Content-Length", [])
            if (self.headers.get("Transfer-Encoding") is not None or len(lengths) != 1
                    or not lengths[0].isascii() or not lengths[0].isdigit() or len(lengths[0]) > 6
                    or not 0 < int(lengths[0]) <= MAX_BODY):
                return self.reply(413)
            if self.headers.get_content_type() != "application/json":
                return self.reply(415)
            try:
                size = int(lengths[0])
                try:
                    raw = self.rfile.read(size)
                except OSError:
                    return  # The connection closed before a complete request arrived.
                if len(raw) != size:
                    return  # Incomplete or timed-out request.
                body = json.loads(raw.decode("utf-8"))
                if not isinstance(body, dict):
                    raise ValueError("invalid body")
                with closing(connect(path)) as db:
                    if self.path == "/worker/inference/quote/claim":
                        if body:
                            raise ValueError("invalid inference quote claim")
                        job = inference_quotes.claim(db, owner)
                        return self.reply(200, job) if job else self.reply(204)
                    if self.path == "/worker/inference/quote/complete":
                        return self.reply(200 if inference_quotes.complete(db, owner, capacity_profile, body) else 409)
                    if self.path == "/worker/inference/candidate":
                        return self.reply(200, inference_queue.candidate(db, body))
                    if self.path == "/worker/inference/reserve":
                        return self.reply(200 if inference_queue.reserve(db, owner, capacity_profile, body) else 409)
                    if self.path == "/worker/inference/claim":
                        if body:
                            raise ValueError("invalid inference claim")
                        result = claim(path, db, owner, renewable=True, settled_recipient=settled_recipient,
                                       intake_bin=intake_bin, inference_profile=capacity_profile)
                        return self.reply(200, result) if result else self.reply(204)
                    if self.path == "/worker/inference/complete":
                        return self.reply(200 if complete(db, owner, body, inference=True) else 409)
                    if self.path == "/worker/inference/renew":
                        renewed = renew(db, owner, body, inference=True)
                        return self.reply(200, renewed) if renewed else self.reply(409)
                    if self.path == "/worker/capacity":
                        if set(body) != {"profile_sha256"} or (body["profile_sha256"] is not None and
                                (not isinstance(body["profile_sha256"], str) or
                                 not re.fullmatch(r"[a-f0-9]{64}", body["profile_sha256"]))):
                            raise ValueError("invalid capacity readiness")
                        offered = publish_capacity(db, owner, body["profile_sha256"], capacity_profile, capacity_window)
                        return self.reply(200, {"available": offered})
                    if self.path == "/worker/context/claim":
                        if body:
                            raise ValueError("invalid context claim")
                        job = context_channel.claim(db, owner)
                        return self.reply(200, job) if job else self.reply(204)
                    if self.path == "/worker/context/complete":
                        return self.reply(200 if context_channel.complete(db, owner, body) else 409)
                    if self.path == "/worker/context/release":
                        return self.reply(200 if context_channel.release(db, owner, body) else 409)
                    if self.path == "/worker/claim":
                        if body and (set(body) != {"renewable"} or body["renewable"] is not True):
                            raise ValueError("invalid claim")
                        result = claim(path, db, owner, renewable=bool(body),
                                       settled_recipient=settled_recipient, intake_bin=intake_bin)
                        return self.reply(200, result) if result else self.reply(204)
                    if self.path == "/worker/renew":
                        renewed = renew(db, owner, body)
                        return self.reply(200, renewed) if renewed else self.reply(409)
                    return self.reply(200 if complete(db, owner, body) else 409)
            except WorkerBusy:
                return self.reply(204)
            except (ValueError, RecursionError):
                return self.reply(400)
            except (sqlite3.Error, OSError, KeyError, TypeError, IndexError):
                return self.reply(503)

    return Handler


def post(port, endpoint, credential, payload):
    with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=REQUEST_TIMEOUT)) as conn:
        conn.request("POST", "/worker/" + endpoint, json.dumps(payload).encode(),
                     {"Authorization": "Bearer " + credential, "Content-Type": "application/json"})
        response = conn.getresponse()
        # A context claim contains the full stored JSON encoded inside its JSON
        # envelope. A canonical request can exceed the single-document limit.
        limit = 2 * 1024 * 1024 if endpoint == "context/claim" else MAX_BODY
        data = response.read(limit + 1)
        if response.status in (401, 403):
            raise PermissionError("worker credential rejected")
        if response.status not in (200, 204) or len(data) > limit:
            raise ValueError(f"worker channel returned HTTP {response.status}")
        return json.loads(data) if data else None


def model_status(port, path):
    with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=2)) as conn:
        conn.request("GET", path, headers={"Accept": "application/json"})
        reply = conn.getresponse()
        if reply.status != 200:
            raise ValueError("model status unavailable")
        body = reply.read(MAX_BODY + 1)
        if len(body) > MAX_BODY:
            raise ValueError("oversized model status")
        return json.loads(body)


def warm_slot_status(model, port):
    # This profile was measured on a dedicated single-slot llama.cpp server.
    try:
        models = model_status(port, "/v1/models")
        data = models.get("data") if isinstance(models, dict) else None
        if not isinstance(data, list) or len(data) != 1 or not isinstance(data[0], dict):
            return "model_unavailable"
        if data[0].get("id") != model:
            return "model_mismatch"
        slots = model_status(port, "/slots")
        if not isinstance(slots, list) or len(slots) != 1 or not isinstance(slots[0], dict):
            return "model_unavailable"
        slot = slots[0]
        if type(slot.get("n_ctx")) is not int or slot["n_ctx"] != 4096:
            return "model_context_mismatch"
        if type(slot.get("is_processing")) is not bool:
            return "model_unavailable"
        return "model_busy" if slot["is_processing"] else "ready"
    except (OSError, ValueError, RecursionError, http.client.HTTPException):
        return "model_unavailable"


def work_once(port, credential, model, model_port, *, require_ready_slot=False, stopping=None):
    from extract import ModelSlotBusy, model_slot
    try:
        with model_slot(model_port):
            return work_in_slot(port, credential, model, model_port, require_ready_slot, stopping)
    except ModelSlotBusy:
        return "model_busy"


def work_in_slot(port, credential, model, model_port, require_ready_slot, stopping):
    if require_ready_slot:
        status = warm_slot_status(model, model_port)
        if status != "ready":
            return status
    if stopping is not None and stopping():
        return "stopped"
    job = post(port, "claim", credential, {"renewable": True})
    return execute_claim(port, credential, job, lambda task, remaining: infer(
        task["question"], task["document"], model, model_port, remaining), inference=False)


def execute_claim(port, credential, job, execute, *, inference):
    if job is None:
        return "idle"
    deadline = job["attempt_deadline_unix_s"]
    expires = job["expires_unix_s"]
    now = time.time()
    if job["version"] != (2 if inference else 1) or not now < expires <= deadline:
        raise ValueError("job expired or unsupported")
    stop = threading.Event()
    lost = threading.Event()
    credential_rejected = False

    def heartbeat():
        nonlocal expires, credential_rejected
        while expires < deadline and not stop.wait(HEARTBEAT_SECONDS):
            try:
                reply = post(port, "inference/renew" if inference else "renew", credential, {"lease": job["lease"]})
                until = reply.get("expires_unix_s") if isinstance(reply, dict) else None
                if type(until) is not int or until < expires or not time.time() < until <= deadline:
                    raise ValueError("invalid renewal")
                expires = until
            except PermissionError:
                credential_rejected = True
                return
            except (OSError, ValueError, RecursionError, http.client.HTTPException):
                lost.set()
                return

    thread = threading.Thread(target=heartbeat)
    thread.start()
    start = time.monotonic()
    try:
        output = execute(job, deadline - now)
        elapsed = round((time.monotonic() - start) * 1000)
    finally:
        stop.set()
        thread.join()
        if credential_rejected:
            raise PermissionError("worker credential rejected")
    if lost.is_set() or time.time() >= expires:
        raise ValueError("worker lease lost")
    post(port, "inference/complete" if inference else "complete", credential,
         {"lease": job["lease"], "output": output, "inference_ms": elapsed})
    return "checkpointed"


def inference_child(request, model_port, seconds, *, measure=False, profile=None, prompt_tokens=None):
    script = Path(__file__).resolve().parents[1] / "workers/local/text_inference.py"
    args = [sys.executable, "-B", script, "--port", str(model_port)]
    if measure:
        args.append("--measure-only")
    else:
        args += ["--expected-profile", profile, "--expected-prompt-tokens", str(prompt_tokens)]
    try:
        response = subprocess.run(args, input=json.dumps(request).encode(), env={}, capture_output=True,
                                  check=True, timeout=min(60, seconds))
        return json.loads(response.stdout)
    except (subprocess.SubprocessError, ValueError, OSError):
        raise ValueError("text inference unavailable") from None


def reserve_inference(port, credential, order_id, model_port):
    job = post(port, "inference/candidate", credential, {"order_id": order_id})
    if not isinstance(job, dict) or job.get("order_id") != order_id:
        raise ValueError("unexpected inference candidate")
    proof = inference_child(job["request"], model_port, 30, measure=True)
    readiness = post(port, "capacity", credential, {"profile_sha256": proof["profile_sha256"]})
    if not readiness or readiness.get("available") is not True:
        raise ValueError("inference capacity unavailable")
    post(port, "inference/reserve", credential, {
        "order_id": order_id, "request_sha256": job["request_sha256"], "snapshot_sha256": job["snapshot_sha256"],
        "profile_sha256": proof["profile_sha256"], "prompt_tokens": proof["prompt_tokens"],
    })
    return "reserved"


def work_inference_once(port, credential, model_port):
    job = post(port, "inference/claim", credential, {})
    return execute_claim(port, credential, job, lambda task, remaining: inference_child(
        task["request"], model_port, remaining, profile=task["profile_sha256"],
        prompt_tokens=task["prompt_tokens"]), inference=True)


def check_inference_quote(port, credential, model_port):
    job = post(port, "inference/quote/claim", credential, {})
    if job is None:
        return "idle"
    remaining = job["expires_unix_s"] - time.time()
    if remaining <= 0:
        raise ValueError("inference quote lease expired")
    proof = inference_child(job["request"], model_port, min(30, remaining), measure=True)
    post(port, "capacity", credential, {"profile_sha256": proof["profile_sha256"]})
    post(port, "inference/quote/complete", credential, {**proof, "lease": job["lease"]})
    return "measured"


def watch_inference_quotes(port, credential, model_port):
    from text_inference import MODEL

    next_offer = 0.0
    while True:
        try:
            outcome = check_inference_quote(port, credential, model_port)
            if outcome == "measured":
                next_offer = time.monotonic() + OFFER_INTERVAL
            elif time.monotonic() >= next_offer:
                post(port, "capacity", credential, {"profile_sha256": idle_profile(MODEL, model_port)})
                next_offer = time.monotonic() + OFFER_INTERVAL
        except PermissionError:
            raise
        except (OSError, ValueError, KeyError, TypeError, RecursionError, http.client.HTTPException):
            # A dropped sizing lease expires, and its quote continues to show no available capacity.
            pass
        time.sleep(1)


def check_once(port, credential, model, model_port, intake_bin):
    from context_fit import check_request_bounded

    job = post(port, "context/claim", credential, {})
    if job is None:
        return "idle"
    if (not isinstance(job, dict) or type(job.get("expires_unix_s")) is not int
            or time.time() >= job["expires_unix_s"]):
        raise ValueError("invalid or expired context lease")
    report = check_request_bounded(job["request_json"].encode("utf-8"), job["order_id"], model, model_port, intake_bin)
    if report["decision"] == "unknown":
        post(port, "context/release", credential, {"lease": job["lease"]})
        return "context_unavailable"
    if time.time() >= job["expires_unix_s"]:
        raise ValueError("context lease elapsed")
    post(port, "context/complete", credential, {"lease": job["lease"], "report": report})
    return report["decision"]


def idle_profile(model, port):
    # Bound the whole probe, including slow status bodies. The child never
    # inherits a queue credential and only sends loopback model metadata GETs.
    from context_fit import __file__ as profile_module
    try:
        probe = subprocess.run(
            [sys.executable, "-B", "-c",
             "import sys; from context_fit import profile; print(profile(int(sys.argv[2]), sys.argv[1]))",
             model, str(port)], cwd=Path(profile_module).parent, env={}, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=3, text=True)
        measured = probe.stdout.strip()
        return measured if re.fullmatch(r"[a-f0-9]{64}", measured) else None
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def work_loop(port, credential, model, model_port, stopping, *, context_intake_bin=None, publish=False):
    next_offer = 0.0
    offered = False
    previous = None
    retry_seconds = 1
    while not stopping():
        try:
            outcome = work_once(port, credential, model, model_port, require_ready_slot=True, stopping=stopping)
            if outcome == "idle" and context_intake_bin is not None and not stopping():
                outcome = check_once(port, credential, model, model_port, context_intake_bin)
        except PermissionError:
            raise
        except (OSError, ValueError, KeyError, IndexError, TypeError, RecursionError, http.client.HTTPException):
            # Report only the state. Model replies and network errors can contain private job data.
            outcome = "attempt_unavailable"
        if publish and not stopping():
            try:
                if outcome in ("idle", "fits", "too_large") and time.monotonic() >= next_offer:
                    measured = idle_profile(model, model_port)
                    response = post(port, "capacity", credential, {"profile_sha256": measured})
                    offered = isinstance(response, dict) and response.get("available") is True
                    next_offer = time.monotonic() + OFFER_INTERVAL
                elif offered and outcome not in ("idle", "fits", "too_large"):
                    post(port, "capacity", credential, {"profile_sha256": None})
                    offered = False
            except PermissionError:
                raise
            except (OSError, ValueError, http.client.HTTPException):
                next_offer = time.monotonic() + OFFER_INTERVAL
        if outcome != previous:
            print(outcome, flush=True)
            previous = outcome
        if outcome in ("checkpointed", "fits", "too_large"):
            retry_seconds = 1
            continue
        if outcome in ("idle", "model_busy"):
            retry_seconds = 1
        for _ in range(retry_seconds):
            if stopping():
                return
            time.sleep(1)
        if outcome not in ("idle", "model_busy"):
            retry_seconds = min(15, retry_seconds * 2)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8766)
    sub = parser.add_subparsers(dest="action", required=True)
    serve = sub.add_parser("serve")
    serve.add_argument("database", type=Path)
    serve.add_argument("--capacity-window-seconds", type=int, help="maximum renewable order window (1-300 seconds)")
    serve.add_argument("--capacity-profile-sha256", help="operator-pinned worker profile for renewable offers")
    serve.add_argument("--settled-recipient", help="hand off the current settled reservation for this merchant on claim")
    serve.add_argument("--text-inference", action="store_true", help="enable the private text-inference worker endpoints")
    serve.add_argument("--intake-bin", type=Path, default=DEFAULT_INTAKE_BIN,
                       help="trusted order validator for settled reservation handoff")
    work = sub.add_parser("work-once")
    loop = sub.add_parser("work-loop", help="poll a private queue while the local model is ready")
    loop.add_argument("--publish-capacity", action="store_true", help="publish the actual idle profile to an opted-in queue")
    check = sub.add_parser("check-once", help="measure one requested order on the local model")
    reserve = sub.add_parser("reserve-inference", help="measure one admitted text order and reserve capacity")
    reserve.add_argument("order_id")
    infer_job = sub.add_parser("work-inference-once", help="run one settled private text order")
    quotes = sub.add_parser("check-inference-quotes", help="measure one inference quote or poll continuously")
    quotes.add_argument("--watch", action="store_true", help="keep measuring queued quotes and renewing idle offers")
    for action in (reserve, infer_job, quotes):
        action.add_argument("--model-port", type=int, default=8080)
    for action in (work, loop, check):
        action.add_argument("--model", required=True)
        action.add_argument("--model-port", type=int, default=8080)
    check.add_argument("--intake-bin", type=Path, required=True)
    loop.add_argument("--context-intake-bin", type=Path,
                      help="also measure requested orders while the delivery queue is idle")
    work.add_argument("--require-ready-slot", action="store_true",
                      help="before claiming, check the warm one-slot, 4096-token llama.cpp profile")
    args = parser.parse_args()
    credential = os.environ.get("NOGRA_WORKER_TOKEN", "")
    if not credential.isascii() or not credential.isalnum() or len(credential) < 32:
        raise ValueError("set NOGRA_WORKER_TOKEN to a random alphanumeric secret (32+ characters)")
    if args.action == "work-loop":
        from extract import model_slot
        # Enrollment protects the slot between polls, including while a buyer holds a reservation.
        with model_slot(args.model_port):
            return run_command(args, credential)
    return run_command(args, credential)


def run_command(args, credential):
    if args.action == "serve":
        with closing(connect(args.database)) as db:
            db.executescript(SCHEMA + context_channel.SCHEMA)
        handler = handler_for(args.database, credential, settled_recipient=args.settled_recipient,
                              intake_bin=args.intake_bin.resolve(), capacity_window=args.capacity_window_seconds,
                              capacity_profile=args.capacity_profile_sha256, text_inference=args.text_inference)
        with ThreadingHTTPServer(("127.0.0.1", args.port), handler) as server:
            server.serve_forever()
    elif args.action == "work-loop":
        stop_requested = False

        def finish_poll(signum, frame):
            nonlocal stop_requested
            stop_requested = True

        signal.signal(signal.SIGTERM, finish_poll)
        signal.signal(signal.SIGINT, finish_poll)
        work_loop(args.port, credential, args.model, args.model_port, lambda: stop_requested,
                  context_intake_bin=args.context_intake_bin.resolve(strict=True) if args.context_intake_bin else None,
                  publish=args.publish_capacity)
    elif args.action == "reserve-inference":
        print(reserve_inference(args.port, credential, args.order_id, args.model_port))
    elif args.action == "work-inference-once":
        print(work_inference_once(args.port, credential, args.model_port))
    elif args.action == "check-inference-quotes":
        if args.watch:
            watch_inference_quotes(args.port, credential, args.model_port)
        else:
            print(check_inference_quote(args.port, credential, args.model_port))
    elif args.action == "check-once":
        outcome = check_once(args.port, credential, args.model, args.model_port, args.intake_bin.resolve(strict=True))
        print(outcome)
        if outcome == "context_unavailable":
            sys.exit(1)
    else:
        outcome = work_once(args.port, credential, args.model, args.model_port,
                            require_ready_slot=args.require_ready_slot)
        print(outcome)
        if outcome not in ("checkpointed", "idle", "model_busy"):
            sys.exit(1)


if __name__ == "__main__":
    try:
        main()
    except (OSError, sqlite3.Error, ValueError, http.client.HTTPException):
        sys.exit("Worker channel unavailable or configuration invalid.")
