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

Use `view DATABASE LEASE_ID` as the read-only Mission Control and judging adapter. It reads one SQLite snapshot and exposes approved caps, timestamps, state, estimates and the canonical proof for a completed native run. It omits the input seed, command, file paths and host metadata. Recompute the digest from the compact, sorted-key, UTF-8 JSON serialization of `native.proof`. Keep the QA journal available to inspect the request hash and original quote.

Run acceptance without the KVM device. The compiled fixture participates in the same pipe protocol using constant, synthetic arithmetic and timing. The tests also exercise competing starts, acknowledgement loss, missing proof, deadline and backend failures, exact copied-image execution, and read-only views.

```sh
PYTHONPATH=runtime python3 -B -m unittest test_compute_lease test_compute_native_lease -v
```
