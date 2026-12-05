# Private native compute lease QA

The [staging lease](compute-lease.md) reserves one fixed, device-free `compute.sum32.v1` run. The private runner consumes the start decision and records the approved binary digest in the same SQLite transaction. It passes the fixed manifest digest and the stored unsigned 32-bit seed over the [probe's native wire](https://github.com/ArgonStark/NograOS/pull/142). The checked image is launched from its own read-only file descriptor on the staging filesystem with an empty environment. The KVM host supplies the CPU and wall limits. The runner also bounds the owner pipe, the exact 12-byte reply and its monotonic wait.

The native host file is named `compute-vm` beside the pinned `manifest.json`. Supply its SHA-256 from the operator's reviewed #142 build. Keep the staging directory and journal private to the operator. The loader compares bytes with that trusted pin and launches a private copy on the same filesystem. The lease input carries only the fixed service, manifest binding and seed.

A result and its proof commit together. The proof digest covers the exact canonical JSON proof, including lease, offer, request hash, manifest and binary digests, the original and execution deadlines, and the checked report. The output distinguishes the reserve estimate, the estimate from measured CPU time and null realized cost.

## Debian/KVM rehearsal for Lead

Run as the regular QA user on Linux x86-64 with Python 3.9 or later, a C compiler and existing permission to use KVM. Use the reviewed bridge checkout and choose an operator-owned temporary location on a filesystem that permits executables. The calibration probe establishes the observation before the single leased execution. Review the implied CPU price and the two ceilings in the offer. The example uses seed 17 and a QA rate and ceiling of 1000 tinybar.

```sh
set -eu
umask 077
qa=$(mktemp -d)
git fetch origin pull/142/head
git worktree add --detach "$qa/native-source" 939d57cd416d95d4d7153e52e16472c047417af9
backend="$qa/native-source/workers/compute"
python3 -B "$backend/build.py"
sha256sum "$backend/compute-vm" > "$qa/approved-binary.sha256"
read -r binary_pin ignored_path < "$qa/approved-binary.sha256"
python3 -B "$backend/probe.py" 17 > "$qa/observed-report.json"
cp contracts/examples/compute-lease/owner-policy.json "$qa/owner-policy.json"
python3 -B - "$qa" <<'PY'
import json
from pathlib import Path
import sys
import time

root = Path(sys.argv[1])
report = json.loads((root / "observed-report.json").read_bytes())
observation = {"version": 1, "scope": "staging_fixture",
               "probe_revision": "939d57cd416d95d4d7153e52e16472c047417af9",
               "observed_at_unix_ms": time.time_ns() // 1_000_000, "seed": 17, "report": report}
(root / "observation.json").write_text(json.dumps(observation) + "\n")
PY
python3 -B runtime/compute_lease.py offer "$qa/observation.json" "$qa/owner-policy.json" > "$qa/offer.json"
python3 -B - "$qa" <<'PY'
import json
from pathlib import Path
import sys

root = Path(sys.argv[1])
offer = json.loads((root / "offer.json").read_bytes())
request = {"version": 1, "scope": "staging_fixture", "lease_id": "compute-debian-qa",
           "offer_id": offer["offer_id"], "service": offer["service"],
           "manifest_sha256": offer["manifest_sha256"], "seed": 17, "max_cost_tinybar": "1000",
           "deadline_unix_ms": offer["expires_at_unix_ms"] + offer["wall_limit_ms"]}
(root / "request.json").write_text(json.dumps(request) + "\n")
PY
db="$qa/leases.sqlite3"
python3 -B runtime/compute_lease.py reserve "$db" "$qa/observation.json" "$qa/owner-policy.json" "$qa/request.json"
python3 -B runtime/compute_native_lease.py run "$db" compute-debian-qa --probe-dir "$backend" --binary-sha256 "$binary_pin"
python3 -B runtime/compute_native_lease.py view "$db" compute-debian-qa
```

The expected result for seed 17 is 8388625. The view reports `completed`, a proof digest and null realized cost. CPU and elapsed time come from that run, so estimates may vary from the fixture in the test. The scope of this journal is private QA.

## Recovery and evidence

Repeat `run` with the same lease and binary pin after a lost response. An acknowledged or unacknowledged committed result returns the same proof. A live running lease returns its current state. After a crash without a committed proof, `recover DATABASE LEASE_ID` records `worker_lost` once the original run deadline has passed. A changed pin fails closed. A missing or mismatched artifact is detected before consumption, so an operator can retry a still-current reservation with the reviewed files. A backend failure after consumption is terminal, including a KVM rejection from the native host.

Use `view DATABASE LEASE_ID` as a private source for the operator report. It reads one SQLite snapshot and emits approved caps, timestamps, state, estimates and the canonical proof for a completed native run. Keep both the raw view and QA journal private. The arithmetic result in `native.proof` reveals the seed for this fixed workload.

## Project a private archive into the operator report

After the physical rehearsal above, take the snapshot with the original lease ID and use the binary pin from the reviewed build. Capture only the successfully generated JSON and add its provenance locally. Use `source: "fixture"` for the protocol test or any synthetic run. Use `source: "kvm_operator_archive"` when the operator recorded the view from the physical KVM run.

```sh
set -eu
umask 077
lease_id=compute-debian-qa
python3 -B runtime/compute_native_lease.py view "$db" "$lease_id" > "$qa/native-view.json"
python3 -B - "$qa" "$lease_id" "$binary_pin" <<'PY'
import json
from pathlib import Path
import sys
import time

root = Path(sys.argv[1])
entry = {
    "source": "kvm_operator_archive",
    "lease_id": sys.argv[2],
    "approved_binary_sha256": sys.argv[3],
    "observed_at_unix_ms": time.time_ns() // 1_000_000,
    "view": json.loads((root / "native-view.json").read_bytes()),
}
(root / "compute-archive.json").write_text(json.dumps({"version": 1, "leases": [entry]}) + "\n", encoding="utf-8")
PY
node runtime/market-operator-readiness.mjs --compute-evidence "$qa/compute-archive.json"
```

The optional version 1 archive accepts up to five lease views in a local regular file of at most 16 KiB. Repeat the entry shape for multiple leases. The owner supplies each expected lease ID and approved binary pin independently of the view. Duplicate lease or offer identities fail closed. Add `--evidence` separately for the existing three services when needed. [Market operator report](../deploy/web/market-operator-readiness.md)

The `compute` section is for the private owner view. Match entries to the private archive by one-based `index`. Display the declared source, archived state, proof integrity, replay disposition, fixed resource limits, measured CPU and wall time, reserved and metered estimates, and null realized cost. Keep identities, hashes, proof bytes, the result that implies its seed, and any host or process details outside the UI. The file or journal itself stays on the operator's side. The report neither accepts requests from a browser nor grants a start decision.

| Report | Interpretation |
| --- | --- |
| `committed_native_proof` and `saved_result_only` | Canonical proof digest matches the archived view, pinned identities and original run deadline. Only the original saved result can be replayed. An on-time completed result remains readable after offer expiry. |
| `capacity_expired` | A saved reservation has passed its start window, or expiry is already journaled. The read-only report preserves the last recorded state. |
| `run_deadline_elapsed` or `worker_lost` | A running archive crossed its deadline and needs recovery in the original journal, or the journal already records a terminal loss. Neither state starts another run. |
| `proof_expired`, `proof_digest_mismatch`, `lease_identity_mismatch` or `binary_pin_mismatch` | Proof cannot be used. `proof_expired` means completion fell at or past the original exclusive run deadline. The report suppresses timing, estimates and a positive replay claim for the affected entry. |
| `missing` | No Compute archive was supplied, or it contained no lease views. |

The digest check recomputes compact, sorted-key, UTF-8 JSON from `native.proof`. It checks consistency of the saved archive, which carries the source declared by its operator. Direct KVM verification still belongs to the physical rehearsal. A matching archived proof grants no capacity or purchase authority, and its CPU-metered price remains an estimate. Exit 1 from the combined report signals rejected Compute evidence or an existing service error. The other service entries remain available.

## Private two-device buyer/seller path

The seller exposes the same lease and native runner through one restricted SSH forced command under a regular seller account with KVM permission. Keep the dedicated journal and its directory private to that account, separate from the local QA journal. The private config carries `version: 1`, `scope: "staging_fixture"`, absolute paths for `database`, `observation`, `owner_policy` and `probe_dir`, the reviewed executable's `binary_sha256` and the `buyers` allowlist. Calibrate the observation and pin the probe as above. Refresh the observation when its offer expires. The installation provides both CLI commands. It leaves SSH and account setup to the operator.

```text
# seller ~/.ssh/authorized_keys (one line per buyer key)
restrict,command="/usr/local/bin/nogra-compute-seller --buyer buyer-a /home/seller/compute/seller.json" ssh-ed25519 AAAA... buyer-a
```

Assign each key its own buyer identity. Keep the buyer key specific to this SSH path. Any command supplied by the buyer is refused with `exec_channel_refused`. The client sends a bounded request on stdin and disables agent use, forwarding and TTY. Pin the seller host key in a dedicated known_hosts file and verify the KVM binary checksum with the seller operator through a separate trusted channel.

```sh
compute() {
    nogra-compute --host seller@seller.lan --identity "$HOME/.ssh/nogra_compute" \
      --known-hosts "$HOME/.config/nograos/seller_known_hosts" --buyer-id buyer-a "$@"
}
umask 077
compute offer > offer.json
compute order --offer-file offer.json --order-id order-1 --seed 17 --max-cost-tinybar 1000 \
  --binary-sha256 "$binary_pin"
compute result --offer-file offer.json --order-id order-1 --seed 17 --max-cost-tinybar 1000 \
  --binary-sha256 "$binary_pin"
```

For a source checkout, use `python3 -B runtime/compute_market_buyer.py` and `python3 -B runtime/compute_market_seller.py` with the same arguments. For a test with seed 17 use a fresh eligible offer and retain its original file. Repeat `order` with the same arguments after a lost response. Use `result` to poll without starting a run.

A lease ID is derived from the authenticated buyer and order ID. Other buyer keys cannot look up that lease. The buyer verifies the requested seed, offer, execution limits, binary checksum, proof digest, timings and cost estimates from the saved offer and approved order. An exact retry returns the saved result even after the seller refreshes its observation. A changed order returns `lease_conflict`. An expired offer cannot start a new lease. The SSH session authenticates the parties. The binding digest verifies the envelope's integrity. This fixed Compute path records an estimate and leaves `realized_cost_tinybar` at null.

```sh
PYTHONPATH=runtime python3 -B -m unittest test_compute_market -v
```

## Gate a future isolated CPU/RAM offer

Keep the fixed `compute.sum32.v1` result in private QA until the owner reviews a separate rental profile. Pin vCPU count, RAM, CPU-time and wall-clock ceilings and enforce those limits on the host. Prove hard termination, VM and storage cleanup on completion, timeout, cancellation and restart. Keep guest networking and devices off unless explicitly reviewed for a new profile. Validate provider permission to rent the resource and operate the isolated worker, apply least privilege to the hypervisor identity and check tenant isolation. Prove that a replay cannot run again or bill twice. Settle or recognize realized cost only through a separately approved payment and receipt flow. This archive does not open a public service or broaden the fixed workload.

Run acceptance without the KVM device. The compiled fixture participates in the same pipe protocol using constant, synthetic arithmetic and timing. The tests also exercise competing starts, acknowledgement loss, missing proof, deadline and backend failures, exact copied-image execution, and read-only views.

```sh
PYTHONPATH=runtime python3 -B -m unittest test_compute_lease test_compute_native_lease test_compute_operator_evidence -v
node --test runtime/market-operator-readiness.test.mjs
```
