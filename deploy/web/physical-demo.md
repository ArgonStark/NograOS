# Fixed public Guard review on a NograOS worker

The economic tour can submit one fixed compute-offer scenario to a NograOS worker. The protocol is `nograos-fixed-demo-v1`. The visitor selects a synthetic offer. The local measured model reviews that option and the server computes the authoritative Guard disposition independently. A completed result records the approved worker revision, measured token counts, Guard disposition and a result digest. The public route cannot order compute, send data to a supplier, call a wallet, trade, read private device state or invoke a paid AI provider.

## Stage the two sides

Use a new private SQLite path and a dedicated private credential. Set `NOGRA_PUBLIC_DEMO_WORKER_TOKEN` to the same 32-byte random hexadecimal credential on the queue host and authorized worker through their owner-only environment. Set `worker_revision` to the inspected full commit of the worker's installed runtime and validate its physical source separately. The API conveys the configured release and measured worker reply. It does not attest physical hardware independently.

```sh
python3 -B runtime/public_physical_demo.py --revision "$worker_revision" --port 18890 serve --database "$demo_db" --origin https://nograos.com
```

Keep the queue on loopback. On the physical OS, use the same pre-enrolled, worker-initiated, strict-host-key SSH tunnel pattern as the private inference lane. Forward an unused loopback port on that worker to TCP `127.0.0.1:18890` on the queue host. Start the fixed worker against the installed owner's measured loopback model, with the existing private `NOGRA_AGENT_GGUF` and `NOGRA_AGENT_MODEL_PORT` configuration loaded.

```sh
PYTHONPATH=workers/local python3 -B runtime/public_physical_demo.py --revision "$worker_revision" --port "$local_forward_port" worker
```

A current pinned `nogra-local` model and nonempty verified usage are required for completion. A lost worker or lease never automatically re-runs the job. Stop the worker and confirm readiness expires. The public request window permits one global active job, and new admissions are at least 120 seconds apart, including after server restart. Stopping the demo stack does not change order, wallet, inference quote or A2A services.

## Public boundary and verification

Run the local tests and verify a run on the chosen physical device before exposing any route. Point Caddy only at the optional snippet and validate the staged config. Publish no `/internal/demo/*` route. Keep the existing catch-all APIs, paid buyer, directory and static release routes unchanged. The result capability is sent in the Authorization header. The web client holds it in memory and requests do not cache results.

```sh
PYTHONPATH=runtime python3 -B -m unittest -v test_public_physical_demo
```

A GET to `/api/demo/status` advertises only unavailable, busy, cooldown or ready. The same-origin POST to `/api/demo/workflows` accepts exactly `{"scenario":"compute-risk","offer":"mesh"}` with `mesh`, `premium`, or `bargain`. Follow the returned `id` and `read_token` to `/api/demo/workflows/<id>`. A result must include a valid revision, SHA-256, token usage and the expected Guard decision for that offer. A request without the original result token receives 404. The browser asks for a real run only after an explicit click. When a live result is absent, any retained Treasury or KVM evidence remains clearly recorded.

After enabling on staging, check health and existing buyer-private routes. Verify at least one approved preview and two denied options against the same physical worker source, quota expiry, wrong-origin and oversized body rejection, an invalid capability receiving 404, and public `/internal/demo/poll` and `/internal/demo/complete` remaining inaccessible. Capture sanitized traces without tokens or private network details. If rollout is not wanted, leave the snippet unimported.
