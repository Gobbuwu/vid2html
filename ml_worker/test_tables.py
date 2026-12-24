"""python -m unittest discover -s ml_worker"""

import random
import unittest

from merge import Frame, Line, best_reading, merge
from tables import find_tables

W, H = 11, 20  # a character, a line


def grid(rows, xs, pitch=50, top=100, right=()):
    """The cells of a table; those of the columns in `right` end at their x. A cell may have several lines."""
    out = []
    for r, row in enumerate(rows):
        for c, (text, x) in enumerate(zip(row, xs)):
            for i, line in enumerate(text.split("\n") if text else ()):
                w = len(line) * W
                out.append(Line(line, x - w if c in right else x, top + r * pitch + i * 24, w, H))
    return out


def rows_of(lines):
    """The tables as rows of cells."""
    out = []
    for t in find_tables(lines):
        cells = [[""] * t.columns for _ in range(t.rows)]
        for i, (r, c) in t.cells.items():
            cells[r][c] = f"{cells[r][c]}\n{lines[i].text}".strip()
        out.append(cells)
    return out


PRICES = [["Plan", "Price", "Seats"], ["Free", "$0", "1"], ["Team", "$12", "5"], ["Business", "$49", "25"], ["Enterprise", "$199", "500"]]


class Tables(unittest.TestCase):
    def test_rows_and_columns_in_any_order_of_the_lines(self):
        lines = grid(PRICES, (100, 400, 700))
        random.Random(1).shuffle(lines)
        self.assertEqual(rows_of(lines), [PRICES])

    def test_close_rows_need_a_column_of_figures(self):
        self.assertEqual(rows_of(grid(PRICES, (100, 500, 800), pitch=26, right=(1, 2))), [PRICES])
        names = [[f"{a}na", f"{a}el", f"{a}om"] for a in "ABCDEFG"]  # the names at the end of a film
        self.assertEqual(rows_of(grid(names, (100, 500, 900), pitch=26)), [])

    def test_a_cell_keeps_its_lines_together(self):
        rows = [["Name", "What it does", "State"], ["Sheets", "Reads and writes\nyour spreadsheets", "Added"], ["Mail", "Sends mail", "Added"], ["Chat", "Answers in\nyour channels", "Add"]]
        self.assertEqual(rows_of(grid(rows, (100, 300, 700), pitch=90)), [rows])

    def test_a_missing_cell_leaves_its_place_empty(self):
        rows = [list(r) for r in PRICES]
        rows[2][1] = ""
        self.assertEqual(rows_of(grid(rows, (100, 400, 700))), [rows])

    def test_two_columns(self):
        rows = [["Status", "In progress"], ["Assignee", "Maya Chen"], ["Created by", "Liam Walker"], ["Due date", "October 20"]]
        self.assertEqual(rows_of(grid(rows, (100, 400))), [rows])
        self.assertEqual(rows_of(grid(rows[:3], (100, 400))), [])  # may be by chance

    def test_other_texts_side_by_side(self):
        prose = [[f"the {n} line of a text", f"and the {n} line of another"] for n in ("first", "second", "third", "fourth", "fifth", "sixth")]
        self.assertEqual(rows_of(grid(prose, (100, 500), pitch=26)), [])
        numbered = [[str(41 + i), f"some words of line {i}"] for i in range(8)]
        self.assertEqual(rows_of(grid(numbered, (100, 160), pitch=26)), [])
        code = [[f"file-{i}.ts", f"const a{i} = call({i});"] for i in range(8)]
        self.assertEqual(rows_of(grid(code, (100, 400))), [])
        # A list with another distance between its lines.
        mixed = grid([[f"Entry {i}"] for i in range(12)], (100,), pitch=37) + grid([[f"Paragraph {i}"] for i in range(9)], (400,), pitch=50)
        self.assertEqual(rows_of(mixed), [])

    def test_nothing(self):
        self.assertEqual(find_tables([]), [])


class TablesOfDocuments(unittest.TestCase):
    def test_are_read_row_by_row(self):
        side = [Line(f"Menu entry {i}", 10, 90 + 37 * i, 130, H) for i in range(9)]
        lines = grid(PRICES + [["Agency", "$299", "900"], ["School", "$5", "40"]], (300, 600, 900))
        docs = merge([Frame(0, 0.0, side + lines), Frame(1, 3.0, side + lines)])
        doc = next(d for d in docs if any(line.cell for line in d.lines))
        cells = [(line.cell, best_reading(line)[0]) for line in doc.lines if line.cell]
        self.assertEqual(cells[:6], [((0, 0), "Plan"), ((0, 1), "Price"), ((0, 2), "Seats"), ((1, 0), "Free"), ((1, 1), "$0"), ((1, 2), "1")])
        self.assertEqual(len(cells), 21)
        self.assertFalse(any("Menu" in text for _, text in cells))

    def test_grow_while_the_page_scrolls(self):
        rows = [["Coin", "Amount", "Value"], *([f"{chr(65 + i) * 4} token", f"{17 * i + 3},{100 + i}", f"${31 * i + 7}.50"] for i in range(16))]
        whole = grid(rows, (300, 600, 900))
        show = lambda at: [Line(p.text, p.x, p.y - at, p.w, p.h) for p in whole if 60 < p.y - at < 660]
        docs = merge([Frame(n, float(n), show(at)) for n, at in enumerate((0, 150, 300))])
        self.assertEqual(len(docs), 1)
        self.assertEqual([best_reading(d)[0] for d in docs[0].lines], [c for r in rows for c in r])
        self.assertEqual([d.cell for d in docs[0].lines], [(r, c) for r in range(17) for c in range(3)])


if __name__ == "__main__":
    unittest.main()
