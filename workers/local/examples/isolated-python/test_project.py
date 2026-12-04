import unittest

from project import total


class TotalTests(unittest.TestCase):
    def test_empty_and_nonempty(self):
        self.assertEqual(total([]), 0)
        self.assertEqual(total([2, 3]), 5)
