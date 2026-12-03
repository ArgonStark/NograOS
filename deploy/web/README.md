# Public Mission Control demo

Build the frontend with the commands below. Publish the contents of `dist/` under `/srv/nograos/current` and load the site in the [Caddyfile](Caddyfile). The web root contains only static frontend assets.

    cd apps/mission-control
    npm ci
    npm run build

The production hostname is `nograos.com`. Caddy obtains and renews its certificate and redirects HTTP to HTTPS. For local testing, set `NOGRA_SITE=http://127.0.0.1:8080` and `NOGRA_WEB_ROOT` to the absolute path of the frontend build before running Caddy.

`GET /healthz` reports the status of the web demo. The public order API returns HTTP 503 until the public runtime is deployed. The built-in samples work offline after the page loads.
