import unittest
from sector_history import delta


class SectorTest(unittest.TestCase):
    def test_otm_zero_carry_delta(self):
        self.assertAlmostEqual(delta(100, 90, 3.589108116), -0.265394, places=5)
        self.assertIsNone(delta(100, 100, 3))
        self.assertIsNone(delta(100, 90, 0))
        self.assertAlmostEqual(delta(100, 110, 4.29201094, True), 0.353254, places=5)
        self.assertIsNone(delta(100, 90, 2, True))
