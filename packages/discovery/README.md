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

## Assess suppliers offline

Pass a saved search CLI JSON file to the assessment command. To reproduce the report with a synthetic two-listing fixture shaped like the search output, run these commands from the repository root:

```sh
node packages/discovery/assess-cli.ts packages/discovery/fixtures/supplier-shortlist.json
node --test packages/discovery/search.test.ts packages/discovery/assessment.test.ts
```

Each UAID has a list of incompatible advertised terms and checks that need follow-up. Explicit evidence-extraction and document-extraction labels indicate relevant capabilities. Endpoints remain advertised strings. The shortlist supplies no measured response time, so `response_time_ms` is null.

The report compares declared settlement terms with native HBAR (`0.0.0`) on `hedera:mainnet`. It preserves a zero USDC price and reads the settlement asset separately from the optional `payment.asset` field, populated from a broker listing's explicit x402 `paymentToken`. Older shortlists without this field produce an unknown asset. Ambiguous or unfamiliar labels require review. The command reports a local-worker decision because these listings provide no independent supplier verification. [Order contract](../../contracts/order-v1.md)
