"""python -m unittest discover -s ml_worker"""

import unittest

import cv2
import numpy as np

from merge import Line
from states import count_shapes, find_states, join_states

LIGHT = (250, 250, 250), (170, 170, 170), (30, 30, 30)  # background, pale line, text
DARK = (24, 24, 27), (82, 82, 91), (230, 230, 230)
BLUE = (37, 99, 235)


def blank(color=LIGHT[0], width=1280, height=720):
    return np.full((height, width, 3), color, np.uint8)


def write(image, text, x, y, color=LIGHT[2], h=20):
    """Writes a text at its top left corner, and gives it back as the OCR would."""
    size = h / 30
    (w, _), _ = cv2.getTextSize(text, cv2.FONT_HERSHEY_SIMPLEX, size, 1)
    cv2.putText(image, text, (x, y + round(0.8 * h)), cv2.FONT_HERSHEY_SIMPLEX, size, color, 1, cv2.LINE_AA)
    return Line(text, float(x), float(y), float(w), float(h))


def checkbox(image, state, x, y, theme=LIGHT, side=20):
    if state == "unchecked":
        cv2.rectangle(image, (x, y), (x + side - 1, y + side - 1), theme[1], 1)
        return
    cv2.rectangle(image, (x, y), (x + side - 1, y + side - 1), BLUE, -1)
    at = lambda *points: np.array([[x + px * side, y + py * side] for px, py in points], np.int32)
    if state == "checked":
        cv2.polylines(image, [at((0.22, 0.52), (0.42, 0.72), (0.78, 0.3))], False, (255, 255, 255), 2, cv2.LINE_AA)
    elif state == "mixed":
        cv2.line(image, *map(tuple, at((0.25, 0.5), (0.75, 0.5)).tolist()), (255, 255, 255), 2)
    elif state == "letter":
        cv2.putText(image, "B", (x + 5, y + side - 5), cv2.FONT_HERSHEY_SIMPLEX, 0.4, (255, 255, 255), 1, cv2.LINE_AA)


def select(image, x, y, w, h, handles=True):
    """A frame such as Excalidraw draws around a selected shape."""
    cv2.rectangle(image, (x, y), (x + w, y + h), (105, 101, 219), 1)
    for cx, cy in ((x, y), (x + w, y), (x, y + h), (x + w, y + h)) if handles else ():
        cv2.rectangle(image, (cx - 5, cy - 5), (cx + 5, cy + 5), (255, 255, 255), -1)
        cv2.rectangle(image, (cx - 5, cy - 5), (cx + 5, cy + 5), (105, 101, 219), 1)


def found(image, lines, code=()):
    return [(s.state, s.label, s.column) for s in find_states(image, lines, {id(p) for p in code})]


class Checkboxes(unittest.TestCase):
    def test_table_in_both_themes(self):
        want = {"View boards": ("checked", "checked", "checked"), "Edit tasks": ("unchecked", "mixed", "checked"), "Manage users": ("unchecked", "unchecked", "checked")}
        for theme in (LIGHT, DARK):
            image = blank(theme[0])
            lines = [write(image, name, x, 100, theme[2]) for name, x in (("Viewer", 372), ("Editor", 572), ("Admin", 772))]
            for i, (label, states) in enumerate(want.items()):
                y = 150 + 50 * i
                lines.append(write(image, label, 100, y, theme[2]))
                for x, state in zip((400, 600, 800), states):
                    checkbox(image, state, x, y, theme)
            self.assertEqual(found(image, lines), [(s, label, c) for label, states in want.items() for s, c in zip(states, ("Viewer", "Editor", "Admin"))])

    def test_list_with_the_text_at_the_right(self):
        image = blank()
        lines = []
        for i, (label, state) in enumerate((("Write tests", "checked"), ("Deploy", "unchecked"))):
            checkbox(image, state, 100, 100 + 40 * i)
            lines.append(write(image, label, 130, 100 + 40 * i))
        self.assertEqual(found(image, lines), [("checked", "Write tests", None), ("unchecked", "Deploy", None)])

    def test_other_squares(self):
        image = blank()
        lines = []
        for i, state in enumerate(("letter", "color", "unchecked")):  # an icon, a color, and one empty square
            checkbox(image, state, 100, 100 + 40 * i)
            lines.append(write(image, f"Item {i}", 130, 100 + 40 * i))
        self.assertEqual(found(image, lines), [])

    def test_what_only_looks_empty(self):
        image = blank()
        checkbox(image, "checked", 100, 60)
        lines = [write(image, "Real", 130, 60)]
        # The cells of a ruled grid, whose lines go on beyond each square.
        for k in range(5):
            cv2.line(image, (100 + 20 * k, 120), (100 + 20 * k, 200), LIGHT[1], 1)
            cv2.line(image, (100, 120 + 20 * k), (180, 120 + 20 * k), LIGHT[1], 1)
        lines += [write(image, f"Row {k}", 190, 120 + 20 * k, h=16) for k in range(4)]
        # A letter within a word.
        checkbox(image, "unchecked", 160, 260)
        lines += [Line("TUTORIALS", 100, 258, 180, 24)]
        self.assertEqual(found(image, lines), [("checked", "Real", None)])

    def test_the_arrow_of_a_list_to_choose_from_is_no_tick(self):
        image = blank()
        cv2.rectangle(image, (100, 100), (119, 119), BLUE, -1)
        cv2.polylines(image, [np.array([[104, 107], [110, 113], [116, 107]], np.int32)], False, (255, 255, 255), 2, cv2.LINE_AA)
        self.assertEqual(found(image, [write(image, "Options", 130, 100)]), [])

    def test_a_dash_alone_is_an_icon(self):
        image = blank()
        checkbox(image, "mixed", 100, 100)
        self.assertEqual(found(image, [write(image, "Zoom out", 130, 100)]), [])

    def test_a_box_belongs_to_the_text_at_its_right(self):
        image, lines = blank(), []
        for i, (left, right) in enumerate((("Bars", "Groups"), ("Margins", "Layout"))):
            checkbox(image, "checked", 300, 100 + 40 * i)
            lines += [write(image, left, 150, 100 + 40 * i), write(image, right, 330, 100 + 40 * i)]
        checkbox(image, "checked", 120, 100)
        self.assertEqual(found(image, lines), [("checked", "Bars", None), ("checked", "Groups", None), ("checked", "Layout", None)])

    def test_no_text(self):
        image = blank()
        checkbox(image, "checked", 100, 100)
        self.assertEqual(found(image, []), [])


class Selections(unittest.TestCase):
    def scene(self, handles):
        image = blank()
        lines = []
        for x, text in ((200, "RBAC"), (500, "ABAC")):
            cv2.rectangle(image, (x, 300), (x + 180, 380), (30, 30, 30), 2)
            lines.append(write(image, text, x + 65, 330))
        select(image, 490, 290, 200, 100, handles)
        return image, lines

    def test_frame_with_handles(self):
        self.assertEqual(found(*self.scene(True)), [("selected", "ABAC", None)])

    def test_cells_of_a_table(self):
        image, lines = blank(), []
        for k in range(4):
            cv2.line(image, (100, 100 + 60 * k), (700, 100 + 60 * k), (105, 101, 219), 1)
            cv2.line(image, (100 + 200 * k, 100), (100 + 200 * k, 280), (105, 101, 219), 1)
        for x in range(4):
            for y in range(4):
                cv2.rectangle(image, (95 + 200 * x, 95 + 60 * y), (105 + 200 * x, 105 + 60 * y), (255, 255, 255), -1)
                cv2.rectangle(image, (95 + 200 * x, 95 + 60 * y), (105 + 200 * x, 105 + 60 * y), (105, 101, 219), 1)
        lines = [write(image, "Cell", 150 + 200 * x, 120 + 60 * y) for x in range(3) for y in range(3)]
        self.assertFalse([v for v in found(image, lines) if v[1] == "Cell"])

    def test_plain_frame(self):
        self.assertEqual(found(*self.scene(False)), [])


class Highlights(unittest.TestCase):
    ITEMS = "Overview", "Boards", "Members", "Settings"

    def menu(self, marked, theme=DARK):
        image = blank(theme[0])
        for i in marked:
            cv2.rectangle(image, (20, 92 + 40 * i), (260, 127 + 40 * i), (63, 63, 70), -1)
        return image, [write(image, t, 40, 100 + 40 * i, theme[2]) for i, t in enumerate(self.ITEMS)]

    def test_one_item(self):
        self.assertEqual(found(*self.menu([1])), [("highlighted", "Boards", None)])

    def test_none_or_several(self):
        for marked in ([], [0, 2], [0, 1, 2, 3]):
            self.assertEqual(found(*self.menu(marked)), [], marked)

    def test_code_has_none(self):
        image, lines = self.menu([1])  # the line of the cursor in an editor
        self.assertEqual(found(image, lines, lines), [])

    def test_head_of_a_table(self):
        image, lines = self.menu([0])
        lines += [write(image, t, x, 100, DARK[2]) for t, x in (("Role", 160), ("Email", 210))]
        self.assertEqual(found(image, lines), [])


class Diagrams(unittest.TestCase):
    def test_shapes_with_their_text_in_the_middle(self):
        image, lines = blank(), []
        for i, text in enumerate(("Client", "Service", "Database")):
            x = 100 + 300 * i
            cv2.rectangle(image, (x, 300), (x + 200, 400), (30, 30, 30), 2)
            line = write(image, text, x, 340)
            image[338:362, x + 4:x + 196] = LIGHT[0]
            lines.append(write(image, text, round(x + 100 - line.w / 2), 340))
        self.assertEqual(count_shapes(image, lines), 3)

    def test_cards_and_buttons(self):
        image, lines = blank(), []
        for i, text in enumerate(("To do", "Doing", "Done")):
            x = 100 + 300 * i
            cv2.rectangle(image, (x, 300), (x + 240, 420), (30, 30, 30), 1)
            lines.append(write(image, text, x + 12, 312))
            cv2.rectangle(image, (x, 500), (x + 100, 528), (30, 30, 30), 1)
            lines.append(write(image, "Save", x + 28, 504))
        self.assertEqual(count_shapes(image, lines), 0)


class Join(unittest.TestCase):
    def test_once_with_all_keyframes(self):
        image, lines = Highlights().menu([1])
        other, _ = Highlights().menu([2])
        a, b = (find_states(i, lines, set()) for i in (image, other))
        joined = join_states([(0, a), (2, find_states(image, lines, set())), (3, b)])
        self.assertEqual([(s.label, s.keyframes) for s in joined], [("Boards", [0, 2]), ("Members", [3])])


if __name__ == "__main__":
    unittest.main()
