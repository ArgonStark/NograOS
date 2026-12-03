# Evidence extraction demo

Read `contracts/service-profile/profile.json` for the capability, purchase flag, required fields and limits. Resolve `sample_order` and `contract` relative to the profile file. The sample order is at `contracts/service-profile/order.json`. Its matching delivery example is under `output.example` in the profile.

The sample's `max_amount_atomic` is the buyer's ceiling in tinybar and `delivery_window_secs` is the requested window from first submission. The local intake evaluates those inputs and returns an admission snapshot. Delivery produces one row per document in input order. [Order contract](../order-v1.md)

The profile uses NograOS field names for repository discovery. HOL's public broker has a separate search interface for indexed listings. [HOL search documentation](https://hol.org/docs/registry-broker/search/)

From the repository root, run the contract and worker checks with Python 3.9+. Run the intake integration test with Cargo and the locked dependencies cached locally.

```sh
python3 -m unittest discover -s contracts/service-profile
cargo test --offline --locked -p nogra-intake --test intake service_profile_sample_is_accepted_for_a_demo_quote
```
