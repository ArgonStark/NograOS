# NograOS MCP service directory

A read-only [MCP](https://modelcontextprotocol.io/docs/getting-started/intro) view of the public service catalog in [`contracts/services.json`](../../contracts/services.json), the same file the [A2A directory](../a2a-service-directory/README.md) serves. It exists so an MCP client can list the services and read one service's details. It does not quote, pay or invoke anything, and it advertises no tool that would.

## Tools

| Tool | What it does |
|---|---|
| `list_services` | Every service with `id`, `description`, `status`, `public_invoke_enabled` and `purchase_enabled`, exactly as the catalog says. |
| `get_service_details` | The full catalog entry of one service by `id` (a lowercase id of at most 64 characters), including its HTTP quote contract when it has one. An unknown or malformed id is an error result, never a file read. |

Both are marked `readOnlyHint`. `tools/list` returns exactly these two. The SDK reports `tools.listChanged` as true by default; this stateless server never sends a change notification.

## Run

Node.js 24 or newer, from this folder.

```sh
npm ci
npm test
npm start            # prints http://127.0.0.1:8768/mcp
```

The listener binds `127.0.0.1` and takes `POST /mcp` only: JSON bodies up to 16 KiB, JSON responses (no stream, no session). Any other method returns 405, another path 404, another media type 415, an oversized or malformed body 413 or 400, and a `Host` other than `127.0.0.1:PORT` or `--public-host` 403. Put it behind the HTTPS front end like the A2A directory and pass the public host name with `--public-host`.

A client discovers it with the standard handshake:

```json
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
```

## Same service, same name, same state

`npm test` starts this server and the A2A directory, reads the catalog through the official MCP client and through an A2A `SendMessage`, and asserts that both return the catalog's `id`, `status`, `public_invoke_enabled` and `purchase_enabled` unchanged and equal to each other. Install the A2A package first (`npm ci --prefix ../a2a-service-directory`). Every service has `purchase_enabled: false` today, so no path advertises a purchase. If a flag changes in the catalog, all three views change together.

## Not covered

No purchase, quote request or result tool. A buyer takes the quote terms from `get_service_details` to the HTTP endpoint it names. HOL registration and the ENS `agent-endpoint[mcp]` record are separate: the record is written by the name owner and must not be set until this server is deployed at a public HTTPS URL.

## Origin allowlist

A request that carries an `Origin` header must match an explicit `--allow-origin https://host[:port]` (repeatable, exact string match, HTTPS only). A different, malformed or `null` origin gets HTTP 403 before any MCP dispatch. Requests without `Origin` (agents, command-line clients) and the allowed HTTPS origin still work. `Host` is checked first. With no `--allow-origin`, every request that carries an `Origin` is refused.

The allowlist only validates `Origin`. The endpoint does not answer `OPTIONS` or send CORS headers, so this flag alone does not open cross-origin access from a browser. The server is read-only and is not deployed publicly.
