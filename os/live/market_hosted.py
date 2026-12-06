"""Read admitted NograOS Mainnet inference offers from the public marketplace."""
from dataclasses import dataclass
import re
import time

from market_sellers import PRICE, matches, read_market_json


BASE = "https://nograos.com/api/mainnet/inference"
OFFER_URL = BASE + "/offer"
QUOTE_URLS = {"x402": BASE + "/quotes", "hedera_native_transfer": BASE + "/direct/quotes"}
MODEL = re.compile(r"[A-Za-z0-9._+~-]+/[A-Za-z0-9._:+~-]+", re.ASCII)
ACCOUNT = re.compile(r"0\.0\.[1-9][0-9]{0,18}", re.ASCII)


@dataclass(frozen=True)
class HostedOffer:
    model: str
    tinybar: int
    recipient: str
    fee_payer: str | None
    max_bytes: int
    max_tokens: int
    expires: int

    @property
    def hbar(self):
        return f"{self.tinybar // 100_000_000}.{self.tinybar % 100_000_000:08d}"


def integer_in(value, low, high):
    return type(value) is int and low <= value <= high


def parse_offers(data, now):
    if (not isinstance(data, dict) or not integer_in(data.get("version"), 1, 1)
            or data.get("seller") != "NograOS" or data.get("network") != "hedera:mainnet"
            or data.get("asset") != "0.0.0" or data.get("service_id") != "text-inference"
            or data.get("prompt_processing") != "external" or not isinstance(data.get("models"), list)
            or len(data["models"]) > 1024):
        raise ValueError("Invalid Mainnet inference offer.")
    channel = data.get("payment_channel", "x402")
    if not isinstance(channel, str) or channel not in QUOTE_URLS or data.get("quote_url") != QUOTE_URLS[channel]:
        raise ValueError("Unrecognized Mainnet quote service.")
    offers = []
    seen = set()
    for row in data["models"]:
        if not isinstance(row, dict):
            raise ValueError("Invalid model terms.")
        model = row.get("model")
        amount, recipient, fee_payer = row.get("amount_atomic"), row.get("recipient"), row.get("fee_payer")
        limit, tokens, expires = row.get("max_prompt_bytes"), row.get("max_output_tokens"), row.get("price_valid_until_unix_s")
        if (not matches(MODEL, model) or len(model) > 169 or model in seen
                or type(row.get("available")) is not bool or row.get("payment_channel", channel) != channel
                or not matches(PRICE, amount) or int(amount) > 2**63 - 1 or not matches(ACCOUNT, recipient)
                or "fee_payer" not in row or (channel == "hedera_native_transfer" and fee_payer is not None)
                or (channel == "x402" and (not matches(ACCOUNT, fee_payer) or fee_payer == recipient))
                or not integer_in(limit, 1, 8192) or not integer_in(tokens, 1, 256)
                or not integer_in(expires, 1 if row["available"] else 0, 2**53 - 1)):
            raise ValueError("Invalid model terms.")
        seen.add(model)
        if row["available"] and now < expires <= now + 900:
            offers.append(HostedOffer(model, int(amount), recipient, fee_payer, limit, tokens, expires))
    return tuple(offers)


def read_hosted_offers(*, opener=None):
    data = read_market_json(OFFER_URL, opener=opener, max_bytes=1024 * 1024)
    return parse_offers(data, int(time.time()))
