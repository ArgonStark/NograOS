import json
from pathlib import Path
import tempfile
import unittest

from capacity import OS_HEADROOM_BYTES, PEAK_RSS_BYTES, measure


class CapacityTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        root = Path(work.name)
        self.proc, self.mount = root / "proc", root / "cg"
        (self.proc / "self").mkdir(parents=True)
        self.parent = self.mount / "slice"
        self.child = self.parent / "worker"
        self.child.mkdir(parents=True)
        (self.proc / "self/cgroup").write_text("0::/slice/worker\n")
        (self.proc / "self/mountinfo").write_text("12 11 0:27 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n")
        for group in (self.mount, self.parent, self.child):
            (group / "cgroup.controllers").write_text("cpu memory\n")
            (group / "cgroup.subtree_control").write_text("memory\n")
        for group in (self.parent, self.child):
            (group / "memory.max").write_text("max\n")
            (group / "memory.high").write_text("max\n")
        self.host(8 * 1024**3)

    def host(self, available):
        (self.proc / "meminfo").write_text(f"MemTotal:  8388608 kB\nMemAvailable:  {available // 1024} kB\n")

    def probe(self, **kw):
        return measure(self.proc, self.mount, system=kw.get("system", "Linux"), arch="x86_64")

    def test_exact_profile_and_headroom_threshold(self):
        benchmark = Path(__file__).parent / "benchmarks/i5-1135g7-qwen35-2b.json"
        self.assertEqual(PEAK_RSS_BYTES, json.loads(benchmark.read_text())["peak_rss_kib"] * 1024)
        threshold = PEAK_RSS_BYTES + OS_HEADROOM_BYTES
        self.host(threshold)
        result = self.probe()
        self.assertEqual((result["reason"], result["slots"], result["context_tokens"]),
                         ("measured_profile_fits", 1, 4096))
        self.assertIsNone(result["cgroup_headroom_bytes"])
        self.host(threshold - 1024)
        self.assertEqual(self.probe()["reason"], "insufficient_host_memory")

    def test_ancestor_and_sibling_usage_can_bind_more_than_leaf_budget(self):
        (self.parent / "memory.max").write_text(str(4 * 1024**3))
        (self.parent / "memory.current").write_text(str(3 * 1024**3))
        (self.child / "memory.high").write_text(str(3 * 1024**3))
        (self.child / "memory.current").write_text("0")
        result = self.probe()
        self.assertEqual((result["cgroup_headroom_bytes"], result["allocatable_bytes"]),
                         (1024**3, 1024**3 - OS_HEADROOM_BYTES))
        self.assertEqual((result["reason"], result["slots"]), ("insufficient_cgroup_memory", 0))

    def test_soft_throttle_and_over_limit_usage_are_conservative(self):
        (self.child / "memory.high").write_text("1000")
        (self.child / "memory.current").write_text("1001")
        self.assertEqual(self.probe()["allocatable_bytes"], 0)

    def test_parent_still_applies_when_memory_controller_not_delegated_to_leaf(self):
        (self.parent / "cgroup.subtree_control").write_text("cpu")
        (self.parent / "memory.max").write_text("10000")
        (self.parent / "memory.current").write_text("5000")
        for name in ("memory.max", "memory.high"):
            (self.child / name).unlink()
        self.assertEqual(self.probe()["cgroup_headroom_bytes"], 5000)

    def test_missing_or_malformed_numeric_data_cannot_offer_a_slot(self):
        (self.child / "memory.max").write_text("1024")
        self.assertEqual(self.probe()["reason"], "memory_measurement_unavailable")
        (self.child / "memory.current").write_text("-8")
        self.assertEqual(self.probe()["reason"], "invalid_memory_measurement")
        (self.proc / "meminfo").write_text("MemFree: 99999999 kB\n")
        self.assertEqual(self.probe()["reason"], "host_memory_unavailable")

    def test_unknown_platform_and_hierarchy_are_reported_without_private_paths(self):
        self.assertEqual(self.probe(system="Darwin")["slots"], 0)
        for member in ("0::/../hidden", "4:memory:/worker"):
            (self.proc / "self/cgroup").write_text(member)
            report = self.probe()
            self.assertEqual(report["slots"], 0)
            self.assertNotIn("hidden", json.dumps(report))
        (self.proc / "self/cgroup").write_text("0::/\n")
        (self.mount / "memory.max").write_text("max")
        self.assertEqual(self.probe()["reason"], "cgroup_hierarchy_incomplete")

    def test_unrestricted_root_membership_uses_host_memory(self):
        (self.proc / "self/cgroup").write_text("0::/\n")
        result = self.probe()
        self.assertEqual(result["slots"], 1)
        self.assertEqual(result["allocatable_bytes"], result["host_available_bytes"] - OS_HEADROOM_BYTES)

    def test_mount_exposing_a_subtree_cannot_prove_ancestor_slack(self):
        (self.proc / "self/mountinfo").write_text("12 11 0:27 /slice /sys/fs/cgroup rw - cgroup2 cgroup rw\n")
        self.assertEqual(self.probe()["reason"], "cgroup_hierarchy_incomplete")


if __name__ == "__main__":
    unittest.main()
