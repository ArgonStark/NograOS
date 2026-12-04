# NograOS A2A service directory

The `list-available-services` skill reads the public catalog from `contracts/services.json` at startup. Its single JSON data part contains the complete catalog, including each service's `public_invoke_enabled` and `purchase_enabled` values. Both services currently have both flags set to `false`. [Canonical service catalog](../../contracts/services.json)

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

## Caddy handoff

For deployment, set `NOGRA_PUBLIC_ORIGIN` to the HTTPS origin clients will use. Start the service from this package with `npm start -- --public-origin "$NOGRA_PUBLIC_ORIGIN"`. The process listens on `127.0.0.1:8767` and the card advertises the configured origin plus `/a2a/v1`.

Inside the Mission Control site block, add this handler before the static file fallback. Its two exact paths preserve the URI forwarded upstream. [Existing site configuration](../../deploy/web/Caddyfile) · [Caddy path matchers](https://caddyserver.com/docs/caddyfile/matchers#path)

```caddyfile
@a2aDirectory path /.well-known/agent-card.json /a2a/v1
handle @a2aDirectory {
    reverse_proxy 127.0.0.1:8767
}
```

After deployment, run `npm run smoke -- "$NOGRA_PUBLIC_ORIGIN"` from an external client with the package installed. This checks both published URLs before the address is used for discovery.
