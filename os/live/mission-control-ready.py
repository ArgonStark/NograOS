"""Check the launch URL and its persisted sample order before signalling boot readiness."""
import json
import time
from urllib.error import URLError
from urllib.request import urlopen


def check(origin):
    deadline = time.monotonic() + 15
    while True:
        try:
            with urlopen(origin + "/?order=sample-001", timeout=2) as page:
                if page.headers.get_content_type() != "text/html":
                    raise RuntimeError("Mission Control HTML unavailable")
            with urlopen(origin + "/api/orders/sample-001/snapshot", timeout=2) as reply:
                snapshot = json.load(reply)
            break
        except (URLError, TimeoutError):
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.25)
    if (snapshot.get("order_id") != "sample-001" or
            snapshot.get("mission_id") != "mission-sample-001" or
            snapshot.get("guard", {}).get("decision") != "approved"):
        raise RuntimeError("Unexpected boot order snapshot")


if __name__ == "__main__":
    check("http://127.0.0.1:8765")
    print("NOGRA_MISSION_CONTROL_READY")
