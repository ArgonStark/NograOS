# NograOS A2A service directory

The `list-available-services` skill reads the public catalog from `contracts/services.json` at startup. Its single JSON data part contains the complete catalog, including each service's `public_invoke_enabled` and `purchase_enabled` values. All entries currently have both flags set to `false`. [Canonical service catalog](../../contracts/services.json)

The evidence-extraction row also advertises its HTTP quote pilot, per-order bearer format, unsigned challenge conditions and [buyer instructions](../../contracts/order-v1.md#public-price-quote). The directory's only A2A method for buyers still lists services. A buyer can take the terms to the separate HTTP endpoint to request a price. CSV conversion and general text inference run locally.

Use `list marketplace offers` in the same `SendMessage` request to discover the separate commerce endpoints. Its JSON data part contains `buyer_guide` and `offers` with the network and `offer_url`. Read that URL to check live availability, prices and payment terms. Availability of a listing is determined by its offer endpoint. This discovery response does not place an order.

## Run locally

From the repository root, use Node.js 24+ and npm.

```sh
cd packages/a2a-service-directory
npm ci
npm test
npm start
```

In a second terminal in the same package, run `npm run smoke`. The client discovers the card at `http://127.0.0.1:8767/.well-known/agent-card.json` and uses the advertised interface to read the current catalog. Expected output for this revision is shown below.

```text
evidence-extraction purchase_enabled=false
csv-to-records purchase_enabled=false
text-inference purchase_enabled=false
```

The card declares the `JSONRPC` binding and protocol version `1.0`. POST to `/a2a/v1` with `A2A-Version: 1.0` and `Content-Type: application/json`. The request body is limited to 16 KiB. A minimal request follows.

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "SendMessage",
  "params": {
    "message": {
      "messageId": "catalog-query-1",
      "role": "ROLE_USER",
      "parts": [{"text": "list available services"}]
    }
  }
}
```

Read `result.message.parts[0].data.services` for the entries. A purchase command returns `error.code: -32004`. Push notification requests return `-32003`. The listener implements these calls using the official A2A SDK. [A2A 1.0 Agent Card and JSON-RPC binding](https://a2a-protocol.org/v1.0.0/specification/) · [TypeScript SDK](https://github.com/a2aproject/a2a-js)

## Discover a hosted inference checkout

Send the same A2A envelope with the text `list marketplace offers` to the interface advertised by the [public Agent Card](https://nograos.com/.well-known/agent-card.json). In `result.message.parts[0].data.offers`, select the `hosted-text-inference` row on `hedera:mainnet`. GET its `offer_url` for current per-model availability and prices. Its `openapi_url` and `buyer_guide_url` describe private invoicing, claim and result recovery. The buyer's wallet authorizes the transfer separately. [OpenAPI](https://nograos.com/market/inference-openapi.json) · [Buyer guide](https://nograos.com/market/inference-api.md)

## Deploy the directory

The [public site configuration](../../deploy/web/Caddyfile) forwards exactly the Agent Card
and JSON-RPC paths to the loopback listener. The [deployment instructions](../../deploy/web/README.md#read-only-a2a-directory)
cover the independent service, verification and rollback. `npm run smoke -- https://nograos.com`
checks the SDK reply against the checked-in catalog, both availability flags, purchase rejection
and Agent Card cache revalidation.
