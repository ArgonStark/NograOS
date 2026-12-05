"""Send one explicit owner query to the public English Wikipedia search API."""
import http.client
import json
from pathlib import Path
import subprocess
import sys
import unicodedata
from urllib.parse import urlencode


HOST = "en.wikipedia.org"
SOURCE = "English Wikipedia"
USER_AGENT = "NograOS/0.1 (https://github.com/ArgonStark/NograOS/issues)"
QUERY_BYTES = 200
TITLE_BYTES = 512
MAX_RESPONSE_BYTES = 64 * 1024
LIMIT = 5
IO_TIMEOUT_S = 5
WALL_TIMEOUT_S = 8


def visible_text(text, limit):
    # Persian joiners and emoji joiners are text. Disallow controls and display overrides.
    return (isinstance(text, str) and 0 < len(text) <= limit and bool(text.strip())
            and all(char in "\u200c\u200d" or unicodedata.category(char) not in {"Cc", "Cf", "Cs", "Zl", "Zp"}
                    for char in text)
            and len(text.encode("utf-8")) <= limit)


def query_text(query):
    if not visible_text(query, QUERY_BYTES):
        raise ValueError(f"Provide an explicit Wikipedia query of 1–{QUERY_BYTES} UTF-8 bytes without control characters.")
    return query.strip()


def unavailable(reason, **details):
    return {"status": "unavailable", "results": None, "reason": reason, **details}


def fetch_results(query):
    params = urlencode({"action": "query", "list": "search", "srsearch": query, "srnamespace": 0,
                        "srlimit": LIMIT, "srinfo": "", "srprop": "", "format": "json", "formatversion": 2})
    connection = http.client.HTTPSConnection(HOST, timeout=IO_TIMEOUT_S)
    try:
        connection.request("GET", "/w/api.php?" + params,
                           headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
        response = connection.getresponse()
        if 300 <= response.status < 400:
            return unavailable("redirect_rejected", http_status=response.status)
        if response.status != 200:
            return unavailable("http_error", http_status=response.status)
        media_type = response.headers.get_content_type()
        if media_type != "application/json":
            return unavailable("malformed_response")
        raw = response.read(MAX_RESPONSE_BYTES + 1)
    except TimeoutError:
        return unavailable("timeout")
    except (OSError, http.client.HTTPException, ValueError):
        return unavailable("transport_error")
    finally:
        connection.close()

    try:
        if len(raw) > MAX_RESPONSE_BYTES:
            return unavailable("malformed_response")
        data = json.loads(raw.decode("utf-8"))
        if isinstance(data, dict) and "error" in data:
            return unavailable("api_error")
        rows = data["query"]["search"]
        if not isinstance(rows, list) or len(rows) > LIMIT:
            return unavailable("malformed_response")
        results = []
        for row in rows:
            title, page_id, namespace = row["title"], row["pageid"], row["ns"]
            if (not visible_text(title, TITLE_BYTES) or type(page_id) is not int or not 1 <= page_id < 2**53
                    or type(namespace) is not int or namespace != 0):
                return unavailable("malformed_response")
            results.append({"title": title, "url": f"https://{HOST}/w/index.php?curid={page_id}"})
        return {"status": "listed" if results else "empty", "results": results}
    except (KeyError, TypeError, ValueError, RecursionError):
        return unavailable("malformed_response")


def search(query):
    # A short local child keeps DNS, TLS and slow response bodies within one wall deadline.
    # Pass the query on stdin and isolate the environment from model settings and proxies.
    term = query_text(query)
    try:
        helper = subprocess.run([sys.executable, "-I", "-B", str(Path(__file__).resolve())],
                                input=term.encode("utf-8"), capture_output=True, timeout=WALL_TIMEOUT_S,
                                cwd="/", env={})
    except subprocess.TimeoutExpired:
        result = unavailable("timeout")
    except OSError:
        result = unavailable("runtime_unavailable")
    else:
        try:
            if helper.returncode or len(helper.stdout) > MAX_RESPONSE_BYTES:
                raise ValueError("Invalid helper report.")
            result = json.loads(helper.stdout.decode("utf-8"))
            if not isinstance(result, dict) or result.get("status") not in ("listed", "empty", "unavailable"):
                raise ValueError("Invalid helper status.")
        except (ValueError, RecursionError):
            result = unavailable("helper_error")
    return {**result, "source": SOURCE}


if __name__ == "__main__":
    term = query_text(sys.stdin.buffer.read(QUERY_BYTES + 1).decode("utf-8"))
    print(json.dumps(fetch_results(term), ensure_ascii=True))
