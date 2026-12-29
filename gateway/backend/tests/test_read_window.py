import random
import unittest
from types import SimpleNamespace

from app.plc.utils import compute_read_window, decode_tag_value


def tag(name, type_, offset, bit=0):
    return SimpleNamespace(name=name, type=type_, offset=offset, bit=bit)


class ComputeReadWindowTest(unittest.TestCase):
    def test_starts_at_lowest_tag_offset(self):
        tags = [tag("speed", "REAL", 1004), tag("status", "BOOL", 1026)]
        start, length = compute_read_window(tags)
        self.assertEqual(start, 1004)
        self.assertEqual(length, 1027 - 1004)  # BOOL zajmuje jeden bajt

    def test_single_tag_covers_its_own_size(self):
        start, length = compute_read_window([tag("speed", "REAL", 24)])
        self.assertEqual((start, length), (24, 4))

    def test_start_is_never_negative(self):
        start, _ = compute_read_window([tag("a", "REAL", 0), tag("b", "BOOL", 8)])
        self.assertEqual(start, 0)

    def test_string_tag_extends_window_like_before(self):
        tags = [tag("s", "STRING", 10), tag("v", "REAL", 0)]
        start, length = compute_read_window(tags)
        self.assertEqual(start, 0)
        self.assertEqual(start + length, 266)  # 256 + offset STRING

    def test_empty_tags_rejected(self):
        with self.assertRaises(ValueError):
            compute_read_window([])


class WindowedDecodeEquivalenceTest(unittest.TestCase):
    """Odczyt okna + przesunięcie offsetu musi dać to samo co odczyt od 0."""

    def test_same_values_as_full_read_from_zero(self):
        rng = random.Random(7)
        plc = bytearray(rng.randrange(256) for _ in range(2000))
        tags = [
            tag("speed", "REAL", 1004),
            tag("status", "BOOL", 1026),
            tag("scrap", "BOOL", 1026, bit=3),
        ]
        old_raw = bytearray(plc[0:max(t.offset for t in tags) + 4])
        old = {t.name: decode_tag_value(old_raw, t.offset, t.type, t.bit) for t in tags}

        start, length = compute_read_window(tags)
        new_raw = bytearray(plc[start:start + length])
        new = {
            t.name: decode_tag_value(new_raw, t.offset - start, t.type, t.bit)
            for t in tags
        }
        self.assertEqual(old, new)
        self.assertNotIn(None, new.values())


if __name__ == "__main__":
    unittest.main()
