# Staging fixed compute lease

The local interface concerns one fixed `compute.sum32.v1` workload. The [producer observation](../contracts/examples/compute-lease/observation.json) wraps the JSON emitted by [probe #142](https://github.com/ArgonStark/NograOS/pull/142) with the operator's capture time and seed. The values in this example are synthetic. Supply the separate [owner policy](../contracts/examples/compute-lease/owner-policy.json) from a trusted local file. The projection pins the probe revision and manifest, checks the arithmetic result and resource bounds, and publishes one expiring read-only offer.

The [consumer request](../contracts/examples/compute-lease/lease-request.json) pins the offer, service, manifest, owner-approved profile and a spending ceiling. Only an unsigned 32-bit seed is workload input. The request names one lease ID and a deadline in integer Unix milliseconds. Offer ID is the lowercase SHA-256 of the UTF-8 compact JSON object `{"observation": ...,"policy": ...}` with keys sorted recursively. The operator recomputes it from the original trusted observation and policy at reservation. Extra fields, an altered profile or multiple slots fail validation.

The sample measures 5,500,000 ns of worker CPU time. At the example's owner rate of 1000 tinybar per CPU second, the estimated cost is 6 tinybar, rounded up. Guard compares the cost of the full one-second CPU limit, 1000 tinybar, with both the owner and request ceilings before reserving. The estimate and hard exposure follow the lease ID. Realized cost stays null in this staging interface.

## Reproduce the lifecycle

From the repository root with Python 3.9 or later, use a disposable journal and the example clock.

```sh
fixture=contracts/examples/compute-lease
work=$(mktemp -d)
database="$work/compute.sqlite3"
lease=compute-demo-001

python3 -B runtime/compute_lease.py --fixture-now-ms 1796463900000 offer "$fixture/observation.json" "$fixture/owner-policy.json"
python3 -B runtime/compute_lease.py --fixture-now-ms 1796463900001 reserve "$database" "$fixture/observation.json" "$fixture/owner-policy.json" "$fixture/lease-request.json"
python3 -B runtime/compute_lease.py --fixture-now-ms 1796463900003 start "$database" "$lease"
python3 -B runtime/compute_lease.py --fixture-now-ms 1796463900004 start "$database" "$lease"
python3 -B runtime/compute_lease.py --fixture-now-ms 1796463900105 finish "$database" "$fixture/completion.json"
python3 -B runtime/compute_lease.py --fixture-now-ms 1796463960000 status "$database" "$lease"
python3 -B -m unittest discover -s runtime -p test_compute_lease.py -v
```

The offer command uses the measurement and owner policy alone. `eligible` means the fixture is current and within the owner limit. Reservation separately checks the active slot and the remaining time. One SQLite journal has one active reservation or running lease at a time, and each offer can be reserved once. Repeat the original request and trusted offer inputs to read the same lease after restart or expiry. A changed request for its lease ID returns `lease_conflict`.

The start and completion commands use the original journal. Only the transaction that changes `reserved` to `running` returns `start_authorized: true`. The start deadline is exclusive at offer expiry, and Guard also requires the full three-second run to fit the request deadline. The [completion envelope](../contracts/examples/compute-lease/completion.json) binds a fixed probe result to the lease, offer and seed. Completion must arrive before the recorded run deadline. It verifies the original profile, correct result and bounded CPU and wall time, then writes the result and completion time atomically. An identical completion can be replayed after its deadline.

An abandoned reservation expires before it can start. `disconnect DATABASE LEASE_ID` records a worker disconnect. `recover DATABASE LEASE_ID` records a missing completion after the run deadline as `worker_lost`. These states prevent a second start, including when a process dies after committing start and before receiving its acknowledgement. `status` reads the last recorded state without writes. Exit 0 returns an offer that meets policy or the recorded lease state. Exit 1 reports a rejection or an expired or lost start/finish. Exit 2 reports CLI usage or a local file or database failure.

The ledger distinguishes the initial estimate, the estimate computed from a completed measurement at the same owner rate, and the unknown realized cost. Use `lease_id` to match those fields to the result and timestamps. The staged journal contains no payment references or realized revenue. The implementation records lifecycle transitions while the test supplies a completion fixture.

### Guard transcript

| Step | Evidence |
|---|---|
| Offer | Sample CPU 5,500,000 ns, rate 1000 tinybar per CPU second, expiry `1796463930000` |
| Reserve under two 1000 tinybar ceilings | `approved`, estimated cost 6, maximum exposure 1000 |
| Reserve with a 6 tinybar request ceiling in a fresh journal | `request_cost_ceiling`, zero leases |
| First start and exact retry | `running`, start authorized once |
| Valid completion | `completed`, result 8388625, metered estimate 6, realized cost `null` |
| Missing completion at the run deadline | `worker_lost`, future start authorization false |

## Discovery and Mission Control

The existing catalog in [contracts/services.json](../contracts/services.json) supplies the A2A directory and the Market view. A later catalog entry can describe the fixed local profile and verified manifest. A private, read-only operator preview can project the same offer ID, freshness, resource caps and estimate, with the reserved/running state obtained from the journal. Keep the chosen lease's timeline, seed and result inside the private [Mission Control snapshot surface](serve.py). For later accounting, attach separately verified cost evidence to the lease ID.

The next integration gate is an operator-controlled worker bridge that consumes a single successful start decision, invokes the pinned native probe on the authorized host and submits its validated completion. Lead's Debian KVM measurements and wall limit are documented in [PR #142](https://github.com/ArgonStark/NograOS/pull/142). Rehearse expiry and acknowledgement loss with that bridge before offering external compute capacity.
