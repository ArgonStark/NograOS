"""Read the public NograOS seller directory without credentials or redirects."""
from dataclasses import dataclass
import json
import re
import time
import unicodedata
from urllib.request import HTTPRedirectHandler, Request, build_opener


CATALOG = "https://nograos.com/api/sellers/v1/catalog"
MAX_BYTES = 128 * 1024
MAX_LISTINGS = 50
TIMEOUT = 8
DIGEST = re.compile(r"[a-f0-9]{64}", re.ASCII)
SELLER = re.compile(r"ed25519:[a-f0-9]{64}", re.ASCII)
SERVICE = re.compile(r"[a-z][a-z0-9-]{1,63}", re.ASCII)
PRICE = re.compile(r"[1-9][0-9]{0,18}", re.ASCII)
MEDIA_TYPES = {"application/json", "text/plain", "text/csv"}
CAPABILITIES = {"agent-service", "data", "inference", "compute"}
PROTOCOLS = {"a2a:1.0", "http:json"}
NETWORKS = {"hedera:testnet": "Hedera Testnet", "hedera:mainnet": "Hedera Mainnet"}
LISTING_FIELDS = frozenset({
    "submission_id", "seller_id", "service_id", "revision", "name", "description", "capability", "protocol",
    "input_media_type", "output_media_type", "billing", "review_status", "funding_status", "delivery_status",
    "purchase_enabled", "public_invoke_enabled",
})
BILLING_FIELDS = frozenset({"network", "asset", "unit", "price_atomic", "recipient_verified"})


@dataclass(frozen=True)
class SellerListing:
    submission_id: str
    seller_id: str
    service_id: str
    revision: int
    name: str
    description: str
    capability: str
    protocol: str
    price_tinybar: str
    network: str


@dataclass(frozen=True)
class SellerPage:
    listings: tuple[SellerListing, ...]
    next_after: str | None


class NoCatalogRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def bounded_text(value, byte_limit):
    return (isinstance(value, str) and value == value.strip() and bool(value)
            and all(unicodedata.category(char) not in {"Cc", "Cs"} for char in value)
            and len(value.encode("utf-8")) <= byte_limit)


def matches(pattern, value):
    return isinstance(value, str) and bool(pattern.fullmatch(value))


def one_of(allowed, value):
    return isinstance(value, str) and value in allowed


def parse_listing(row):
    if (not isinstance(row, dict) or set(row) != LISTING_FIELDS
            or row["review_status"] != "pending_review" or row["funding_status"] != "payments_disabled"
            or row["delivery_status"] != "unverified" or row["purchase_enabled"] is not False
            or row["public_invoke_enabled"] is not False):
        raise ValueError("Unexpected seller listing status.")
    if (not matches(DIGEST, row["submission_id"]) or not matches(SELLER, row["seller_id"])
            or not matches(SERVICE, row["service_id"]) or type(row["revision"]) is not int
            or not 1 <= row["revision"] <= 1_000_000
            or not bounded_text(row["name"], 96) or not bounded_text(row["description"], 512)
            or not one_of(CAPABILITIES, row["capability"]) or not one_of(PROTOCOLS, row["protocol"])
            or not one_of(MEDIA_TYPES, row["input_media_type"]) or not one_of(MEDIA_TYPES, row["output_media_type"])):
        raise ValueError("Malformed seller listing.")
    billing = row["billing"]
    if (not isinstance(billing, dict) or set(billing) != BILLING_FIELDS
            or not one_of(NETWORKS, billing["network"]) or billing["asset"] != "0.0.0" or billing["unit"] != "tinybar"
            or billing["recipient_verified"] is not False or not matches(PRICE, billing["price_atomic"])
            or int(billing["price_atomic"]) > 2**63 - 1):
        raise ValueError("Malformed seller billing.")
    return SellerListing(
        row["submission_id"], row["seller_id"], row["service_id"], row["revision"], row["name"], row["description"],
        row["capability"], row["protocol"], billing["price_atomic"], billing["network"],
    )


def parse_directory(document):
    if (not isinstance(document, dict) or set(document) != {"version", "listings", "next_after"}
            or type(document["version"]) is not int or document["version"] != 1
            or not isinstance(document["listings"], list) or len(document["listings"]) > MAX_LISTINGS):
        raise ValueError("Malformed seller directory.")
    cursor = document["next_after"]
    if cursor is not None and not matches(DIGEST, cursor):
        raise ValueError("Malformed seller directory cursor.")
    listings = tuple(parse_listing(row) for row in document["listings"])
    ids = [row.submission_id for row in listings]
    services = {(row.seller_id, row.service_id) for row in listings}
    next_is_last = cursor is None or (len(ids) == MAX_LISTINGS and cursor == ids[-1])
    if ids != sorted(set(ids)) or len(services) != len(listings) or not next_is_last:
        raise ValueError("Inconsistent seller directory page.")
    return SellerPage(listings, cursor)


def unique_pairs(values):
    result = {}
    for key, value in values:
        if key in result:
            raise ValueError("Duplicate seller directory field.")
        result[key] = value
    return result


def read_market_json(url, *, opener=None, max_bytes=MAX_BYTES):
    request = Request(url, headers={"Accept": "application/json"}, method="GET")
    opener = build_opener(NoCatalogRedirect()) if opener is None else opener
    deadline = time.monotonic() + TIMEOUT
    data = bytearray()
    with opener.open(request, timeout=TIMEOUT) as response:
        if (response.status != 200 or response.geturl() != url
                or response.headers.get_content_type() != "application/json"):
            raise ValueError("Unexpected market response.")
        while True:
            if time.monotonic() >= deadline:
                raise TimeoutError("Market request timed out.")
            chunk = response.read1(min(8192, max_bytes + 1 - len(data)))
            if not chunk:
                break
            data.extend(chunk)
            if len(data) > max_bytes:
                raise ValueError("Market request response too large.")
    if time.monotonic() >= deadline:
        raise TimeoutError("Market request timed out.")
    return json.loads(data.decode("utf-8"), object_pairs_hook=unique_pairs)


def read_public_directory(after=None, *, opener=None):
    if after is not None and not matches(DIGEST, after):
        raise ValueError("Malformed seller directory cursor.")
    url = CATALOG if after is None else f"{CATALOG}?after={after}"
    page = parse_directory(read_market_json(url, opener=opener))
    if after is not None and (page.next_after == after or any(row.submission_id <= after for row in page.listings)):
        raise ValueError("Repeated seller directory cursor.")
    return page
