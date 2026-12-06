import unittest

from publish import should_collect


class RefreshTests(unittest.TestCase):
    def test_consumed_quote_leaves_time_for_replacement(self):
        self.assertTrue(should_collect([], 100))
        confirmed = [{"status": "verified", "valid_until_ms": 130000, "finished_unix_s": 100}]
        self.assertFalse(should_collect(confirmed, 114))
        self.assertTrue(should_collect(confirmed, 115))
        self.assertTrue(should_collect(confirmed, 131))

    def test_repeated_outages_back_off_without_replacing_market_expiry(self):
        record = {"status": "unavailable", "finished_unix_s": 100}
        for count, delay in [(1, 15), (2, 30), (3, 60), (4, 120), (10, 120)]:
            history = [record] * count
            self.assertFalse(should_collect(history, 100 + delay - 1))
            self.assertTrue(should_collect(history, 100 + delay))
        recovered = [record] * 4 + [{"status": "verified", "valid_until_ms": 145000}]
        self.assertFalse(should_collect(recovered, 120))
        self.assertTrue(should_collect(recovered, 131))
