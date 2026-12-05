"""Send an owner-approved text review to a public A2A 1.0 JSON-RPC endpoint."""

from contextlib import closing
import http.client
import ipaddress
import json
import re
import socket
import ssl
from threading import Timer
from urllib.parse import urlsplit
from uuid import uuid4

from agent_terminal import unique_object


MAX_REPLY = 64 * 1024
MAX_TEXT = 8192
TIMEOUT = 15
HOST = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}")
PATH = re.compile(r"/[A-Za-z0-9/._~-]{0,255}")


def endpoint_parts(endpoint):
    if not isinstance(endpoint, str) or not endpoint.isascii() or len(endpoint) > 1024:
        raise ValueError("Enter a public A2A HTTPS endpoint.")
    try:
        parts = urlsplit(endpoint)
    except ValueError:
        raise ValueError("Enter a public A2A HTTPS endpoint.") from None
    name = parts.hostname
    if (parts.scheme != "https" or not name or not HOST.fullmatch(name) or parts.netloc != name
            or not PATH.fullmatch(parts.path) or "//" in parts.path or any(part in ("..", ".") for part in parts.path.split("/"))
            or endpoint != f"https://{name}{parts.path}"):
        raise ValueError("Enter a public A2A HTTPS host and path without query or credentials.")
    return name, parts.path


def public_address(host, resolve=socket.getaddrinfo):
    records = resolve(host, 443, type=socket.SOCK_STREAM)
    addresses = [ipaddress.ip_address(info[4][0]) for info in records]
    if not addresses or any(not address.is_global or address.is_multicast for address in addresses):
        raise ValueError("The external agent must resolve to a public address.")
    return str(addresses[0])


class PublicHttps(http.client.HTTPSConnection):
    def __init__(self, host):
        super().__init__(host, timeout=TIMEOUT, context=ssl.create_default_context())

    def connect(self):
        address = public_address(self.host)
        sock = socket.create_connection((address, 443), self.timeout)
        try:
            self.sock = self._context.wrap_socket(sock, server_hostname=self.host)
        except (OSError, ValueError):
            sock.close()
            raise


def interrupt(sock):
    if sock is not None:
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass


def build_request(text):
    if not isinstance(text, str) or not text.strip() or len(text.encode()) > MAX_TEXT:
        raise ValueError("The approved A2A message must contain up to 8192 UTF-8 bytes.")
    message_id = str(uuid4())
    body = {"jsonrpc": "2.0", "id": message_id, "method": "SendMessage", "params": {
        "message": {"messageId": message_id, "role": "ROLE_USER", "parts": [{"text": text}]},
        "configuration": {"acceptedOutputModes": ["text/plain"], "historyLength": 0, "returnImmediately": False},
    }}
    return message_id, json.dumps(body, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()


def review(endpoint, message_id, body, *, connection=PublicHttps):
    host, path = endpoint_parts(endpoint)
    try:
        with closing(connection(host)) as client:
            client.request("POST", path, body, {
                "Content-Type": "application/json", "Accept": "application/json", "A2A-Version": "1.0",
            })
            timer = Timer(TIMEOUT, interrupt, args=(client.sock,))
            timer.daemon = True
            timer.start()
            try:
                with closing(client.getresponse()) as response:
                    media = response.getheader("Content-Type", "").split(";", 1)[0].strip().lower()
                    if response.status != 200 or media not in ("application/json", "application/a2a+json"):
                        raise ValueError()
                    raw = response.read(MAX_REPLY + 1)
                    if len(raw) > MAX_REPLY:
                        raise ValueError()
            finally:
                timer.cancel()
        envelope = json.loads(raw, object_pairs_hook=unique_object)
        if envelope["jsonrpc"] != "2.0" or envelope["id"] != message_id or "error" in envelope:
            raise ValueError()
        result = envelope["result"]
        if set(result) == {"message"}:
            reply = result["message"]
        elif set(result) == {"task"} and result["task"]["status"]["state"] == "TASK_STATE_COMPLETED":
            reply = result["task"]["status"]["message"]
        else:
            raise ValueError()
        parts = reply["parts"]
        if reply["role"] not in ("ROLE_AGENT", 2) or not isinstance(parts, list) or not 1 <= len(parts) <= 8:
            raise ValueError()
        if any(set(part) != {"text"} or not isinstance(part["text"], str) for part in parts):
            raise ValueError()
        result = "\n".join(part["text"] for part in parts)
        if not result.strip() or len(result.encode()) > MAX_TEXT or "\0" in result:
            raise ValueError()
        return result
    except (OSError, ValueError, KeyError, TypeError, RecursionError, http.client.HTTPException):
        raise ValueError("The A2A agent did not return a bounded, completed text review.") from None
