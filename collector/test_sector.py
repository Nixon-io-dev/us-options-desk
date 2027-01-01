import unittest
from sector_history import delta, solve_total_std


class SectorTest(unittest.TestCase):
    def test_otm_zero_carry_delta(self):
        self.assertAlmostEqual(delta(100, 90, 3.589108116), -0.265394, places=5)
        self.assertIsNone(delta(100, 100, 3))
        self.assertIsNone(delta(100, 90, 0))
        self.assertAlmostEqual(delta(100, 110, 4.29201094, True), 0.353254, places=5)
        self.assertIsNone(delta(100, 90, 2, True))

    def test_carry_adjusted_delta(self):
        d_zero = delta(100, 95, 2.5, call=False, carry=0.0)
        d_pos = delta(100, 95, 2.5, call=False, carry=0.01)
        self.assertIsNotNone(d_zero)
        self.assertIsNotNone(d_pos)
        # Positive forward carry shifts forward price higher, making the same put further OTM (smaller |delta|).
        self.assertLess(abs(d_pos), abs(d_zero))
        self.assertGreater(solve_total_std(100, 95, 2.5, call=False, carry=0.01), 0.0)
