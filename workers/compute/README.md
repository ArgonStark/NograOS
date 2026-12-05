## Fixed compute lease probe

Build and run this local probe as a regular user with access to the host
hypervisor. The Linux backend uses x86-64 KVM. The experimental Apple Silicon
backend uses Hypervisor.framework.

```sh
python3 workers/compute/build.py
python3 workers/compute/probe.py 17
```

The probe accepts one unsigned 32-bit seed. The host starts a device-free
guest with one vCPU and a 16 KiB guest memory region. The guest runs the
compiled sum workload. It receives no network interface, storage or shared
files. The host applies a one-second process CPU limit and a three-second
wall limit. It exits when the probe closes the request pipe.

The JSON result contains the manifest digest, checked arithmetic result,
process CPU time and elapsed wall time. A timeout, missing backend or invalid
result returns a nonzero exit status with a reason. No marketplace capacity
is published by this command. Treat a result as local execution evidence
only. Before offering a lease, verify this probe on the actual worker and
integrate admission, expiry, accounting and recovery with the marketplace.

### Observed local results

On Debian 13 x86-64 with KVM, seeds `0`, `17` and `4294967295` produced
`8388608`, `8388625` and `8388607`. Process CPU time was 4.7–6.3 ms and
wall time was 39–71 ms for these three runs. With a short or mismatched
request, the native host exited without a result. Holding an incomplete
request open caused the configured three-second alarm to terminate the host.
The Apple Silicon binary built, but this workload timed out on the tested
host. These observations apply to the fixed workload and measured hosts.
