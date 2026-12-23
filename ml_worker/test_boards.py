"""python -m unittest discover -s ml_worker"""

import unittest

import cv2
import numpy as np

from boards import finished, is_print, printed, spans

W, H = 1280, 720


def inset(start, end, width=W, height=H):
    return {"start": start, "end": end, "box": {"x": 0, "y": 0, "width": width, "height": height}}


def scene(words, person_x=None, back=(15, 15, 15), pen=(240, 240, 120), name="word", down=0):
    """A board with this many words on it, and someone who may stand in front of it."""
    image = np.full((H, W, 3), back, np.uint8)
    for n in range(words):
        cv2.putText(image, f"{name}{n}", (40 + 300 * (n % 4), 90 + down + 110 * (n // 4)), cv2.FONT_HERSHEY_SCRIPT_SIMPLEX, 2, pen, 3, cv2.LINE_AA)
    if person_x is not None:
        cv2.rectangle(image, (person_x, 60), (person_x + 280, H), (90, 60, 50), -1)
    return image


def boards(pictures):
    return [(b.first, b.best) for b in finished(len(pictures), pictures.__getitem__)]


class Spans(unittest.TestCase):
    def test_a_camera_picture_that_fills_the_screen_for_long(self):
        self.assertEqual(spans([inset(0, 170), inset(180, 415), inset(425, 500, 700, 500)], W, H), [(0, 500)])

    def test_a_presenter_in_the_corner_is_none(self):
        self.assertEqual(spans([inset(0, 600, 480, 270)], W, H), [])

    def test_a_short_clip_is_none(self):
        self.assertEqual(spans([inset(10, 17)], W, H), [])

    def test_a_long_break_ends_it(self):
        self.assertEqual(spans([inset(0, 60), inset(200, 260)], W, H), [(0, 60), (200, 260)])


class Finished(unittest.TestCase):
    def test_the_last_picture_that_nobody_covers(self):
        self.assertEqual(boards([scene(2, 700), scene(6, 100), scene(12, 900), scene(16), scene(16, 400)]), [(0, 3)])

    def test_dark_pens_on_white(self):
        pictures = [scene(n, x, (245, 245, 245), (20, 20, 160)) for n, x in ((4, 700), (10, 100), (16, None), (16, 500))]
        self.assertEqual(boards(pictures), [(0, 2)])

    def test_a_wiped_board_gives_two(self):
        after = {"name": "Zig", "down": 55}
        self.assertEqual(boards([scene(8, 900), scene(16), scene(16), scene(0), scene(5, 900, **after), scene(8, **after), scene(8, **after)]), [(0, 2), (3, 6)])

    def test_a_board_that_is_wiped_in_parts_gives_the_full_one(self):
        self.assertEqual(boards([scene(16), scene(16), scene(8), scene(4)]), [(0, 1)])

    def test_an_empty_board_gives_none(self):
        self.assertEqual(boards([scene(0, 100), scene(0, 500), scene(0, 800)]), [])
        self.assertEqual(boards([]), [])


class Print(unittest.TestCase):
    def test_printed_names_stay_and_handwriting_goes(self):
        for text in ("Jeff Crume", "Distinguished Engineer", "IBM"):
            self.assertTrue(is_print(text, 0.99), text)
        for text, confidence in (("Jeff Crume", 0.8), ("A1->ML", 0.99), ("□", 0.99), ("x", 0.99), ("1950", 0.99)):
            self.assertFalse(is_print(text, confidence), text)

    def test_a_word_of_the_board_is_text_once_and_a_covered_one_never(self):
        name, word, cut, whole, odd = ("Jeff Crume", 0.99), ("LLM", 0.98), ("GENA", 0.98), ("GENAI", 0.9), ("a", 0.9)
        self.assertEqual(printed([[name, odd], [odd, word], [cut, word, whole], [whole, odd], [whole, word]]), [{0}, {1}, set(), set(), set()])


if __name__ == "__main__":
    unittest.main()
