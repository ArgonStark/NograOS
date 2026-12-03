# Hedera x402 payment adapter

## Mainnet capability check

An unauthenticated GET to [Blocky402 mainnet /supported](https://api.blocky402.com/supported) returned HTTP 200 on 2026-12-03 at 21:53:14 Tehran time (18:23:14 UTC). The response advertised x402 v2, scheme `exact`, network `hedera:mainnet`, fee payer `0.0.10571514`, the same account as the sole `hedera:*` signer, and the `bazaar` extension.

This verifies public capability discovery. The [API reference](https://blocky402.com/docs/api-reference/) documents an `X-Api-Key` for hosted mainnet. Hosted verify and settle access, supported assets in practice, and consensus settlement remain pending. The [networks page](https://blocky402.com/docs/networks/) lists native HBAR and HTS tokens. The [Hedera reference demo](https://github.com/hedera-dev/x402-inference-pay-per-request-poc) uses testnet.
