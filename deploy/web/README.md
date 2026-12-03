# Public Mission Control demo

Build the frontend with the commands below. Publish the contents of `dist/` under `/srv/nograos/current` and load the site in the [Caddyfile](Caddyfile). The web root contains static frontend assets and the public demo contract files.

    cd apps/mission-control
    npm ci
    npm run build

Clients can start at `/contracts/service-profile/profile.json`. Its relative links resolve to `/contracts/service-profile/order.json` and `/contracts/order-v1.md`. The contract links to `/contracts/examples/order.json` and `/contracts/examples/result.json`. Each build copies these five files from the repository's `contracts/` directory.

After building, run `python3 deploy/web/test_public_contracts.py` from the repository root to verify the files over local HTTP.

The production hostname is `nograos.com`. Caddy obtains and renews its certificate and redirects HTTP to HTTPS. For local testing, set `NOGRA_SITE=http://127.0.0.1:8080` and `NOGRA_WEB_ROOT` to the absolute path of the frontend build before running Caddy.

`GET /healthz` reports the status of the web demo. The public order API returns HTTP 503 until the public runtime is deployed. The built-in samples work offline after the page loads.
