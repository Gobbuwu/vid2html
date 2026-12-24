"""Finds tables in the text of a screen: cells that stand in the same rows and in the same columns.

Texts that stand side by side, such as cards, two columns of a page or the names at the end of a film, have lines at equal
heights too, and reading them row by row would mix them. So lines that follow each other closely are one cell. Where the
rows of a table are that close, one of its columns has to tell that it is a table, by the figures in it.

It uses the standard library only, and equal input gives equal output.
"""

from __future__ import annotations

import re
from collections import defaultdict
from dataclasses import dataclass
from typing import Protocol, Sequence

# What tells a line of code. Brackets alone do not: a cell can have them too.
CODE = re.compile(r"[{};=]|::|^//|[\"'],$|[(\[]$|^[)\]]")


class Placed(Protocol):
    """A piece of text with its place."""

    x: float
    y: float
    w: float
    h: float
    key: str

    @property
    def cy(self) -> float: ...


@dataclass
class Table:
    """The number of the row and of the column for the index of each line that belongs to it."""

    cells: dict[int, tuple[int, int]]
    rows: int
    columns: int


class _Groups:
    """Sets of numbers that are joined pair by pair."""

    def __init__(self, n: int) -> None:
        self.parent = list(range(n))

    def of(self, i: int) -> int:
        while self.parent[i] != i:
            self.parent[i] = self.parent[self.parent[i]]
            i = self.parent[i]
        return i

    def join(self, i: int, j: int) -> None:
        a, b = sorted((self.of(i), self.of(j)))
        self.parent[b] = a


@dataclass
class _Cell:
    """Lines right below each other."""

    lines: list[int]
    x: float
    y: float
    w: float
    h: float  # of one line
    first: float  # the middle of the first line
    cy: float


def _in_row(a: _Cell, b: _Cell) -> bool:
    near = 0.35 * min(a.h, b.h)
    return max(a.h, b.h) < 1.6 * min(a.h, b.h) and (abs(a.first - b.first) < near or abs(a.cy - b.cy) < near)


def _aligned(a: _Cell | Placed, b: _Cell | Placed) -> bool:
    """True for the same left edge, the same middle or the same right edge."""
    near = 0.5 * min(a.h, b.h)
    return abs(a.x - b.x) < near or abs(a.x + a.w - b.x - b.w) < near or abs(a.x + a.w / 2 - b.x - b.w / 2) < near


def _cells(lines: Sequence[Placed], some: list[int], joined: bool) -> list[_Cell]:
    """Each line as a cell, or with `joined`, all lines of one text as a cell."""
    out: list[_Cell] = []
    for i in sorted(some, key=lambda i: (lines[i].cy, lines[i].x)):
        p = lines[i]
        above = None
        if joined:
            above = next((c for c in reversed(out) if -0.4 * p.h < p.y - lines[c.lines[-1]].y - lines[c.lines[-1]].h < 0.6 * min(p.h, c.h)
                          and max(p.h, c.h) < 1.35 * min(p.h, c.h) and _aligned(lines[c.lines[-1]], p)), None)
        if above is None:
            out.append(_Cell([i], p.x, p.y, p.w, p.h, p.cy, p.cy))
        else:
            c = above
            c.lines.append(i)
            c.x, c.w = min(c.x, p.x), max(c.x + c.w, p.x + p.w) - min(c.x, p.x)
            c.cy = (c.y + p.y + p.h) / 2
    return sorted(out, key=lambda c: (c.first, c.x))


def find_tables(lines: Sequence[Placed]) -> list[Table]:
    """The tables, from the top to the bottom."""
    out: list[Table] = []
    rest = list(range(len(lines)))
    for joined in (False, True):
        for t in _grids(lines, _cells(lines, rest, joined), dense=not joined):
            out.append(t)
        taken = {i for t in out for i in t.cells}
        rest = [i for i in rest if i not in taken]
    return sorted(out, key=lambda t: min((lines[i].y, lines[i].x) for i in t.cells))


def _grids(lines: Sequence[Placed], cells: list[_Cell], dense: bool) -> list[Table]:
    n = len(cells)
    right: dict[int, int] = {}  # the next cell in the row
    down: dict[int, list[int]] = defaultdict(list)
    for i, a in enumerate(cells):
        for j in range(i + 1, n):
            b = cells[j]
            if b.first - a.first > (4 if dense else 12) * a.h:
                break
            if b.y >= a.y + 0.8 * a.h and max(a.h, b.h) < 1.6 * min(a.h, b.h) and _aligned(a, b):
                down[i].append(j)
        row = [j for j in range(n) if j != i and cells[j].x >= a.x + a.w - 0.3 * a.h and _in_row(a, cells[j])]
        if row:
            right[i] = min(row, key=lambda j: cells[j].x)
    # Two cells side by side with two others side by side below them.
    joined = _Groups(n)
    used: set[int] = set()
    for a, b in right.items():
        for c in down.get(a, ()):
            d = right.get(c)
            if d is not None and d in down.get(b, ()):
                for j in (b, c, d):
                    joined.join(a, j)
                used |= {a, b, c, d}
    groups: dict[int, list[int]] = defaultdict(list)
    for i in sorted(used):
        groups[joined.of(i)].append(i)
    return [t for g in groups.values() if (t := _table(lines, cells, g, dense))]


def _columns(cells: list[_Cell], rows: int) -> list[tuple[float, float]]:
    """From where to where the columns go: some rows have text at each place in them, and hardly any between them."""
    ends = sorted([(c.x, 1) for c in cells] + [(c.x + c.w, -1) for c in cells])
    enough = max(2, 0.25 * rows)
    out: list[tuple[float, float]] = []
    count, start = 0, 0.0
    for x, step in ends:
        if step > 0 and count < enough <= count + 1:
            start = x
        elif step < 0 and count - 1 < enough <= count:
            out.append((start, x))
        count += step
    return out


def _table(lines: Sequence[Placed], everything: list[_Cell], group: list[int], dense: bool) -> Table | None:
    cells = [everything[i] for i in group]
    # Nearly all text in this place has to be in line with the rest. Otherwise other things stand there side by side.
    left, top = min(c.x for c in cells), min(c.first for c in cells)
    right, bottom = max(c.x + c.w for c in cells), max(c.first for c in cells)
    inside = [c for c in everything if left <= c.x + c.w / 2 <= right and top - 0.5 * c.h <= c.first <= bottom + 0.5 * c.h]
    if len(cells) < 0.75 * len(inside):
        return None
    rows: list[list[_Cell]] = []
    for c in inside:
        row = next((r for r in reversed(rows) if any(_in_row(o, c) for o in r)), None)
        if row:
            row.append(c)
        else:
            rows.append([c])
    spans = _columns(inside, len(rows))
    if len(spans) < 2 or len(rows) < (4 if dense or len(spans) == 2 else 3):
        return None
    if len(rows) < 5 and any(len(c.lines) >= 4 for c in inside):
        return None  # a paragraph with short texts at its sides

    def column_of(c: _Cell) -> int:
        return max(range(len(spans)), key=lambda k: (min(spans[k][1], c.x + c.w) - max(spans[k][0], c.x), -k))

    at = [(r, column_of(c), c) for r, row in enumerate(rows) for c in row]
    if len({(r, k) for r, k, _ in at}) < 0.6 * len(rows) * len(spans):
        return None
    keys = [[lines[c.lines[0]].key for _, j, c in at if j == k] for k in range(len(spans))]
    if any(sum(bool(CODE.search(key)) for key in column) >= 0.4 * len(column) for column in keys if column):
        return None
    if dense and not any(_has_figures(column, len(rows)) for column in keys):
        return None
    return Table({i: (r, k) for r, k, c in at for i in c.lines}, len(rows), len(spans))


def _has_figures(keys: list[str], rows: int) -> bool:
    """True for a column of amounts, dates, prices or the like. The head of the table is a word."""
    figures = [k for k in keys if sum(c.isdigit() for c in k) >= 0.3 * len(k)]
    if len(keys) < 0.6 * rows or len(figures) < 0.7 * len(keys):
        return False
    # The numbers of the lines of a file or of the items of a list count up.
    numbers = [int(m[1]) for k in figures if (m := re.fullmatch(r"(\d{1,4})[.):]?", k))]
    return len(numbers) < 0.7 * len(figures) or any(b <= a for a, b in zip(numbers, numbers[1:]))
