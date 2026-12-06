# Buy text inference from NograOS

[OpenAPI 3.1 contract](https://nograos.com/market/inference-openapi.json) · [Current offers](https://nograos.com/api/mainnet/inference/offer)

The seller is NograOS. This checkout takes native HBAR on **Hedera Mainnet**. The prompt is stored with the order and sent for external processing after the transfer is verified. The agent can discover, quote, claim and retrieve a result without wallet keys. A separate buyer-controlled wallet authorizes the transfer.

| Operation | Method and path under /api/mainnet/inference | What to keep |
|---|---|---|
| Discover | GET /offer | One available model, its price, limits and expiry |
| Quote | POST /direct/quotes | Exact ten-field request, buyer-generated bearer, order ID and invoice |
| Claim | POST /orders/{order_id}/claim | The transaction ID of the original buyer-approved transfer |
| Retrieve | GET /orders/{order_id}/result | Delivered text, SHA-256 and settled receipt |

Only discovery is public. Quotes, claims and results require the same Authorization bearer. Configure HTTPS clients to reject redirects and use fixed-length JSON requests. Use the paths verbatim, without a query string.

## 1. Discover a model and set a budget

Use a private working directory for one order. The examples require curl, jq, OpenSSL and Python 3. Save the directory path to resume. Never publish its contents.

~~~sh
umask 077
ORDER_DIR=$(mktemp -d)
cd "$ORDER_DIR" || exit 1
API=https://nograos.com/api/mainnet/inference
curl -fsS "$API/offer" -o offer.json
jq '.models[] | {model, available, amount_atomic, max_prompt_bytes, max_output_tokens, price_valid_until_unix_s}' offer.json
~~~

The admitted models at publication are **anthropic/claude-haiku-4.5** and **openai/gpt-4.1-mini**. Use an available entry in the current response. The larger [discovery catalog](https://nograos.com/market/hosted-models.json) also contains models that cannot be purchased. The top-level model is the first entry and may be unavailable while another is ready. Skip unavailable and expired entries, including a zero price deadline; refresh discovery if no entry qualifies. One HBAR is 100,000,000 tinybar.

## 2. Request an unsigned invoice

Set BUYER to your wallet's public Mainnet account. Set CAP to the most tinybar you will pay for inference. **The wallet's network fee is extra** and needs a separate limit. The example uses a 0.1 HBAR principal ceiling. Choose a prompt you consent to send for external processing.

~~~sh
BUYER=0.0.12345          # Replace with your own Mainnet account.
MODEL=                   # Optional exact ID; leave empty to select any eligible model.
CAP=10000000
printf '%s' 'Return the word ready.' > prompt.txt
jq -e --arg model "$MODEL" --arg cap "$CAP" --argjson bytes "$(wc -c < prompt.txt)" '
  def decimal_order: [length, .];
  select(.version==1 and .seller=="NograOS" and .network=="hedera:mainnet"
    and .service_id=="text-inference" and .asset=="0.0.0" and .prompt_processing=="external"
    and .quote_url=="https://nograos.com/api/mainnet/inference/direct/quotes")
  | first(.models[] | select(($model=="" or .model==$model) and .available==true and .payment_channel=="hedera_native_transfer"
    and (.amount_atomic | test("^[1-9][0-9]{0,18}$")) and ((.amount_atomic | decimal_order) <= ($cap | decimal_order))
    and .max_prompt_bytes >= $bytes and .max_output_tokens >= 16
    and .recipient=="0.0.10976483" and .fee_payer==null and .price_valid_until_unix_s>now
    and .price_basis.exchange_rate_url=="https://mainnet-public.mirrornode.hedera.com/api/v1/network/exchangerate"
    and .price_basis.rate_expiration_unix_s>=.price_valid_until_unix_s
    and .price_basis.fee_policy=="buyer_pays_network_fee_separately"))' offer.json > selected.json || exit 1
python3 -I -c 'import json,sys; p=json.load(open("selected.json")); assert 0<int(p["amount_atomic"])<=int(sys.argv[1]) and len(open("prompt.txt","rb").read())<=p["max_prompt_bytes"] and p["max_output_tokens"]>=16' "$CAP" || exit 1
MODEL=$(jq -er .model selected.json) || exit 1
ID=mn_$(openssl rand -hex 16)
printf 'Authorization: Bearer %s\n' "$(openssl rand -hex 32)" > auth.headers
jq -n --arg id "$ID" --arg model "$MODEL" --arg buyer "$BUYER" --arg cap "$CAP" --rawfile prompt prompt.txt '
  {version:2, service_id:"text-inference", network:"hedera:mainnet", asset:"0.0.0",
   order_id:$id, model:$model, buyer_account:$buyer, max_amount_atomic:$cap,
   max_output_tokens:16, prompt:$prompt}' > request.json
curl -fsS -H @auth.headers -H 'Content-Type: application/json' --data-binary @request.json \
  "$API/direct/quotes" -o invoice.json
~~~

On a lost quote response, repeat **only the final curl**, with the original request and auth.headers. HTTP 201 creates the invoice. HTTP 200 replays an identical one. A quote alone charges nothing. Before authorizing, check these bindings and present the invoice's exact principal, fee policy and deadlines to the owner.

~~~sh
jq -e --slurpfile req request.json --slurpfile selected selected.json '
  $req[0] as $r | $selected[0] as $s |
  select(.version==2 and .service_id==$r.service_id and .prompt_processing=="external"
    and .order_id==$r.order_id and .memo==$r.order_id and .model==$r.model
    and .network==$r.network and .asset==$r.asset and .recipient==$s.recipient
    and .amount_atomic==$s.amount_atomic and .payment_channel=="hedera_native_transfer"
    and .buyer_account==$r.buyer_account and .fee_payer==$r.buyer_account
    and .price_basis.fee_policy=="buyer_pays_network_fee_separately"
    and .price_basis.exchange_rate_url=="https://mainnet-public.mirrornode.hedera.com/api/v1/network/exchangerate"
    and .expires_at_unix_s<=$s.price_valid_until_unix_s and .price_basis.rate_expiration_unix_s>=.expires_at_unix_s
    and .expires_at_unix_s>now and .claim_by_unix_s>.expires_at_unix_s
    and .claim_url==("https://nograos.com/api/mainnet/inference/orders/"+.order_id+"/claim")
    and .result_url==("https://nograos.com/api/mainnet/inference/orders/"+.order_id+"/result"))
  | {network, asset, recipient, amount_atomic, memo, fee_payer, price_basis, expires_at_unix_s, claim_by_unix_s}' invoice.json
~~~

If validation fails, stop. The owner may independently approve **one native HBAR CryptoTransfer** from buyer_account to recipient for exactly amount_atomic, with the exact UTF-8 memo. The buyer must be the transaction payer. Use one direct HBAR transfer with no token transfers, third-party payments, custom fees or staking-reward credits. The wallet pays the network fee separately. Confirm consensus before expires_at_unix_s, 30 to 120 seconds after issue. The later claim deadline only allows time to verify a transfer already made inside that window.

## 3. Claim the original transaction and retrieve the result

Resume in the saved directory. Give TX the original wallet transaction ID in account@seconds.nnnnnnnnn form. Save the ID before any HTTP request. A transaction hash or explorer URL is insufficient.

~~~sh
API=https://nograos.com/api/mainnet/inference
ID=$(jq -er .order_id request.json)
# Set TX to the original wallet transaction ID.
: "${TX:?Original buyer wallet transaction ID is required}"
python3 -I -c 'import json,re,sys; buyer=json.load(open("request.json"))["buyer_account"]; assert re.fullmatch(re.escape(buyer)+r"@[1-9][0-9]*\.[0-9]{9}",sys.argv[1])' "$TX" || exit 1
jq -n --arg tx "$TX" '{transaction_id:$tx}' > claim.json
curl -sS -w 'HTTP %{http_code}\n' -H @auth.headers -H 'Content-Type: application/json' \
  --data-binary @claim.json "$API/orders/$ID/claim" -o response.json
~~~

HTTP 200 on either claim or result returns the delivered result and receipt in response.json. On 202, wait a few seconds and poll the existing order with the same bearer.

~~~sh
curl -sS -w 'HTTP %{http_code}\n' -H @auth.headers "$API/orders/$ID/result" -o response.json
~~~

Check the settled receipt, echoed terms and output checksum before consuming the text.

~~~sh
python3 -I - <<'PY'
import hashlib, json
from pathlib import Path
def load(name):
    return json.loads(Path(name + ".json").read_bytes())
q, d, tx = load("invoice"), load("response"), load("claim")["transaction_id"]
receipt, result = d["receipt"], d["result"]
assert d["network"] == receipt["network"] == q["network"] == "hedera:mainnet"
assert d["order_id"] == result["order_id"] == q["order_id"]
assert all(receipt[k] == q[k] for k in ("order_id", "recipient", "amount_atomic", "asset", "payment_channel"))
assert receipt["status"] == "settled" and receipt["transaction_id"] == tx
assert result["version"] == 2 and result["service_id"] == "text-inference" and result["model"] == q["model"]
assert hashlib.sha256(result["output_text"].encode()).hexdigest() == result["output_sha256"]
print(result["output_text"])
PY
~~~

| Response | Buyer action |
|---|---|
| 400, 413, 415, 422 before payment | Check fields, UTF-8 size, content type and principal ceiling. A new accepted offer still requires owner review. |
| 401, 404 | Use the original private bearer and order ID. Result before any claim also returns 404. After a lost claim response, retry the same claim with its original transaction. |
| 409 | Saved terms or the verified transaction conflict. Reconcile the original order and wallet history before proceeding. |
| 410 | Stop paying. If a transfer already exists, preserve its public transaction ID and order ID for support. |
| 429 | Wait at least Retry-After seconds and repeat the same request. |
| 503, timeout or lost response | Retry with bounded backoff using the same bearer, order and transaction. If delivery_requires_reconciliation persists, contact the seller with order ID and transaction ID. Keep the bearer and prompt private. |

A retry never needs another transfer. Verified deliveries can be read again with the original bearer. The service has no bearer-reset route. A private receipt can be checked against Hedera Mainnet Mirror; public sales reporting also requires the seller to confirm independent payment and authorize publication.
