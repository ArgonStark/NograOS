# MKT-01 broker discovery

Run from the repository root with Node.js 24. The CLI has no package dependencies.

```sh
node packages/discovery/cli.ts --query 'evidence extraction' --limit 5
node --test packages/discovery/search.test.ts
```

The public keyword search uses a single anonymous GET to the documented HOL Broker origin. It searches the first page, caps the shortlist at 10 unique UAIDs, and keeps broker order. It reports the broker total, the number of hits in the response, and the number shortlisted. The shortlist includes capabilities, protocols, and usable advertised endpoint URLs where present. The CLI rejects redirects and treats endpoint URLs as data. [HOL search](https://hol.org/docs/registry-broker/search/) · [Anonymous search setup](https://hol.org/docs/registry-broker/getting-started/installation/) · [Response schema](https://hol.org/registry/api/v1/openapi.json)

The `payment` fields read HOL's documented x402 `priceUsdc` and `paymentNetwork` metadata. A present value is `advertised`. A missing or malformed value is `missing` with a null value. Broker listings are unverified inputs to NograOS for payment purposes. An advertised x402 amount or network gives no evidence that the worker supports native HBAR settlement for an evidence-extraction order. [Order contract](../../contracts/order-v1.md)

## Anonymous public observation

At **2026-12-04 00:54:18.795 UTC+03:30**, an anonymous GET for `evidence extraction` with `limit=5` and `includeAggregations=false` returned HTTP `200`, 5 hits, and a broker-reported total of 2,248. This is a keyword-search observation. The returned candidates were not checked for order fit, availability, or payment terms. [Exact request](https://hol.org/registry/api/v1/search?q=evidence+extraction&limit=5&includeAggregations=false)

The offline suite checks the exact request, shortlist bounds and deduplication, advertised and missing metadata, empty results, malformed data, oversized bodies, HTTP and transport failures, and invalid input.
