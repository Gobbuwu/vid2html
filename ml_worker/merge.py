"""Puts the text of many keyframes together, so that each line is listed once.

Keyframes of a scrolled page or a panned whiteboard overlap, and most of the text repeats from one to the next.
This module finds how far the text moved between two keyframes, and collects the lines in documents: a document
is one text in its own coordinates, and every keyframe that shows a part of it is a view with an offset and a scale.

It uses tables.py and the standard library only, and equal input gives equal output.
"""

from __future__ import annotations

import re
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from difflib import SequenceMatcher
from functools import lru_cache
from statistics import median

from tables import find_tables

# An editor repeats up to this many lines at its top, such as the head of the function that is scrolled.
STICKY = 5

Box = tuple[float, float, float, float]  # x, y, width, height


CODE = re.compile(r"[{}();=<>\[\]]|=>|::|^(?:#|//|import |from |def |class |const |let |return )|[\"'],$")


@dataclass
class Line:
    """A line of text as the OCR read it on one keyframe, in pixels of the screen."""

    text: str
    x: float
    y: float
    w: float
    h: float
    confidence: float = 1.0
    cut: bool = False  # something covers its start or end
    key: str = field(init=False)

    def __post_init__(self) -> None:
        self.key = make_key(self.text)

    @property
    def cy(self) -> float:
        return self.y + self.h / 2


@dataclass
class Frame:
    """The text of one keyframe. `hidden` are places where a camera picture may cover the text."""

    keyframe: int
    time: float
    lines: list[Line]
    hidden: list[Box] = field(default_factory=list)
    panes: list[list[Line]] = field(default_factory=list)  # filled in by merge(), as the next
    bars: set[int] = field(default_factory=set)  # ids of the lines in a menu bar or a status bar


@dataclass
class View:
    """A place in the document times `scale`, plus x and y, is the place on the screen."""

    keyframe: int
    time: float
    x: float
    y: float
    scale: float
    area: Box  # what the view shows, in the document
    hidden: list[Box]


@dataclass
class DocLine:
    """A line of a document, in the document's coordinates."""

    x: float
    y: float
    w: float
    h: float
    key: str
    readings: list[Line] = field(default_factory=list)
    seen: set[int] = field(default_factory=set)  # keyframes
    pinned: bool = True  # never seen below the first rows of a pane
    start: float | None = None  # in a flow: when it was added and removed, if that was seen
    end: float | None = None
    rows: int = 1  # in a flow: how many rows below the line above it stands
    cell: tuple[int, int] | None = None  # in a table: its row and its column; the first line of a table is in row 0

    @property
    def cy(self) -> float:
        return self.y + self.h / 2


@dataclass
class Document:
    lines: list[DocLine] = field(default_factory=list)
    views: list[View] = field(default_factory=list)
    fixed: bool = False
    flow: bool = False  # lines in one column, such as code; see "Code that somebody edits"


@dataclass
class Match:
    x: float
    y: float
    scale: float
    pairs: list[tuple[Line, DocLine]]


def make_key(text: str) -> str:
    """The text without its spaces, which the OCR reads differently each time."""
    return re.sub(r"\s+", "", text)


@lru_cache(maxsize=200_000)
def alike(a: str, b: str) -> bool:
    """True if two readings may be of the same text: misread characters, or an end that was covered."""
    if a == b:
        return True
    short, long = sorted((a, b), key=len)
    if len(short) >= 3 and (long.startswith(short) or long.endswith(short)):
        return True
    if len(short) < 4 or len(short) < 0.7 * len(long):
        return False
    m = SequenceMatcher(None, a, b, autojunk=False)
    return m.quick_ratio() >= 0.85 and m.ratio() >= 0.85


def join_rows(lines: list[Line]) -> list[Line]:
    """Joins the pieces of a line that the OCR found one by one, if at most about two spaces lie between them."""
    out: list[Line] = []
    for line in sorted(lines, key=lambda v: (v.x, v.y)):
        for left in reversed(out):
            h = min(left.h, line.h)
            gap = line.x - (left.x + left.w)
            if abs(left.cy - line.cy) < 0.35 * h and -0.6 * h < gap < 1.1 * h and max(left.h, line.h) < 1.5 * h:
                y = min(left.y, line.y)
                joined = Line(
                    f"{left.text} {line.text}", left.x, y, line.x + line.w - left.x,
                    max(left.y + left.h, line.y + line.h) - y, min(left.confidence, line.confidence), left.cut or line.cut)
                out[out.index(left)] = joined
                break
        else:
            out.append(line)
    return sorted(out, key=lambda v: (v.y, v.x))


def split_bars(lines: list[Line]) -> tuple[list[Line], list[Line]]:
    """Takes a menu bar and a status bar off: the first and the last row, if it has pieces all over the width."""
    bars: list[Line] = []
    if len(lines) >= 10:
        left, _, width, _ = _extent(lines)
        for first in (min(lines, key=lambda p: p.cy), max(lines, key=lambda p: p.cy)):
            row = [p for p in lines if abs(p.cy - first.cy) < 0.5 * first.h]
            if len(row) >= 3 and _extent(row)[2] > 0.6 * width:
                bars += row
    ids = {id(p) for p in bars}
    return [p for p in lines if id(p) not in ids], bars


def split_tables(lines: list[Line]) -> tuple[list[list[Line]], list[Line]]:
    """Takes the tables out, which split_columns() would cut between their columns."""
    joined = join_rows(lines)
    tables = [[joined[i] for i in sorted(t.cells)] for t in find_tables(joined)]
    if not tables:
        return [], lines
    ids = {id(p) for t in tables for p in t}
    kept = {id(p) for p in joined if id(p) not in ids}
    return tables, [p for p in joined if id(p) in kept]


def split_columns(lines: list[Line]) -> list[list[Line]]:
    """Separates texts that stand side by side, such as a side bar and an editor: where a gap runs down between them
    that nearly no line crosses. The lines that do cross it, such as a menu above both, are a part of their own."""
    if len(lines) < 10:
        return [lines]
    gap = 0.5 * median(p.h for p in lines)
    best: tuple[int, float, float] | None = None
    ends = sorted(p.x + p.w for p in lines)
    for i, p in enumerate(sorted(lines, key=lambda p: p.x)):
        x = p.x - gap
        left = sum(e <= x for e in ends)
        crossing = i - left  # starts before the gap, but ends after it
        if left < 5 or len(lines) - i < 5 or crossing > 0.12 * len(lines):
            continue
        score = crossing, ends[left - 1] - x, x
        if (best is None or score < best) and _side_by_side([q for q in lines if q.x + q.w <= x], [q for q in lines if q.x > x]):
            best = score
    if best is None:
        return [lines]
    x = best[2]
    across = [p for p in lines if p.x <= x < p.x + p.w]
    # The rest of a row that crosses, such as one more menu at its end, belongs to it.
    ids = {id(p) for p in lines if any(abs(p.cy - q.cy) < 0.3 * q.h for q in across if _is_edge(q, lines))} | {id(p) for p in across}
    rest = [p for p in lines if id(p) not in ids]
    parts = [[p for p in rest if p.x < x], [p for p in rest if p.x > x]]
    return [c for part in parts if part for c in split_columns(part)] + ([[p for p in lines if id(p) in ids]] if ids else [])


def _side_by_side(left: list[Line], right: list[Line]) -> bool:
    """False for the closing brackets of code, which also stand left of the rest, but have nothing beside them."""
    beside = sum(any(min(a.y + a.h, b.y + b.h) > max(a.y, b.y) for b in right) for a in left)
    return beside >= 0.5 * len(left)


def _is_edge(line: Line, lines: list[Line]) -> bool:
    """True for a line in the first or the last row."""
    others = [p.cy for p in lines if abs(p.cy - line.cy) > 0.5 * line.h]
    return all(line.cy < y for y in others) or all(line.cy > y for y in others)


def _split_rows(lines: list[Line]) -> list[list[Line]]:
    """Cuts a column where more than about two rows are empty."""
    out: list[list[Line]] = []
    bottom = 0.0
    for p in sorted(lines, key=lambda p: p.y):
        if not out or p.y - bottom > 1.9 * p.h:
            out.append([])
        out[-1].append(p)
        bottom = max(bottom, p.y + p.h)
    return out


def split_panes(columns: list[list[Line]]) -> list[list[Line]]:
    """Lines that stand below each other are one pane, the largest first. Small pieces, such as the labels of a diagram, share one."""
    panes: list[list[Line]] = []
    rest: list[Line] = []
    loose: list[list[Line]] = []
    for lines in columns:
        for part in _split_rows(lines):
            (panes if is_column(part) else loose).append(part)
    for lines in loose:
        parent = list(range(len(lines)))

        def root(i: int) -> int:
            while parent[i] != i:
                parent[i] = parent[parent[i]]
                i = parent[i]
            return i

        for i, a in enumerate(lines):
            for j in range(i):
                b = lines[j]
                h = max(a.h, b.h)
                across = min(a.x + a.w, b.x + b.w) - max(a.x, b.x)
                down = max(a.y, b.y) - min(a.y + a.h, b.y + b.h)
                if across > -2.5 * h and down < 2.0 * h:  # a closing bracket stands left of what it closes
                    parent[root(i)] = root(j)
        groups: dict[int, list[Line]] = defaultdict(list)
        for i, line in enumerate(lines):
            groups[root(i)].append(line)
        for g in groups.values():
            if len(g) >= 8:
                panes.append(g)
            else:
                rest += g
    panes.sort(key=lambda g: -len(g))
    return panes + ([sorted(rest, key=lambda v: (v.y, v.x))] if rest else [])


def _votes(pairs: list[tuple[Line, DocLine]], scale: float) -> tuple[float, float, float]:
    """The offset that most of the pairs agree on, and the weight of these pairs. Rare and long texts count more."""
    of_line = Counter(id(p) for p, _ in pairs)
    of_doc = Counter(id(d) for _, d in pairs)
    votes = [(p.x - d.x * scale, p.cy - d.cy * scale, min(len(p.key), 20) / (of_line[id(p)] * of_doc[id(d)]), p.h) for p, d in pairs]
    best = (0.0, 0.0, 0.0)
    for x, y, _, h in votes:
        near = [v for v in votes if abs(v[0] - x) < 0.8 * h and abs(v[1] - y) < 0.4 * h]
        weight = sum(v[2] for v in near)
        if weight > best[2] + 1e-9:
            best = (median(v[0] for v in near), median(v[1] for v in near), weight)
    return best


def _same_place(line: Line, d: DocLine, x: float, y: float, scale: float) -> bool:
    """True if both are in the same row and most of the shorter one lies within the longer one."""
    if abs(d.cy * scale + y - line.cy) > 0.45 * min(line.h, d.h * scale):
        return False
    left, width = d.x * scale + x, d.w * scale
    return min(left + width, line.x + line.w) - max(left, line.x) > 0.5 * min(width, line.w)


def _pair(lines: list[Line], doc: Document, m: Match) -> None:
    """Fills in the lines that the document has at this offset already."""
    taken = {id(d) for _, d in m.pairs}
    done = {id(p) for p, _ in m.pairs}
    for p in lines:
        if id(p) in done:
            continue
        at = [d for d in doc.lines if id(d) not in taken and _same_place(p, d, m.x, m.y, m.scale) and alike(p.key, d.key)]
        if at:
            d = min(at, key=lambda d: (d.key != p.key, -len(d.key)))
            taken.add(id(d))
            m.pairs.append((p, d))


def find_match(lines: list[Line], doc: Document) -> Match | None:
    """Where `lines` belong in the document, or None if they are not a part of it."""
    by_key: dict[str, list[DocLine]] = defaultdict(list)
    for d in doc.lines:
        by_key[d.key].append(d)
    pairs = [(p, d) for p in lines if len(p.key) >= 2 for d in by_key.get(p.key, ())]
    if not pairs:
        return None
    ratios = sorted(p.w / d.w for p, d in pairs if len(p.key) >= 4)
    scale = ratios[len(ratios) // 2] if ratios else 1.0
    if abs(scale - 1) < 0.05:
        scale = 1.0
    x, y, _ = _votes(pairs, scale)

    match = Match(x, y, scale, [])
    _pair(lines, doc, match)
    matched = match.pairs
    if not matched:
        return None

    chars = sum(len(p.key) for p, _ in matched)
    distinct = {p.key for p, _ in matched}  # a list of search results repeats one text, which fits at many places
    enough = len(matched) >= 3 and chars >= 18 and (len(distinct) >= 3 or max(abs(x), abs(y)) < 3)
    if not enough and chars < 0.6 * max(sum(len(p.key) for p in lines), sum(len(d.key) for d in doc.lines)):
        return None
    # Where both have text, most of it has to be the same. Otherwise it is another text with some equal lines.
    top, bottom = min(d.y for d in doc.lines) * scale + y, max(d.y + d.h for d in doc.lines) * scale + y
    left, right = min(d.x for d in doc.lines) * scale + x, max(d.x + d.w for d in doc.lines) * scale + x
    shared = [p for p in lines if top <= p.cy <= bottom and p.x < right and p.x + p.w > left]
    if sum(len(p.key) for p in shared if p.key in by_key or any(p is q for q, _ in matched)) < 0.5 * sum(len(p.key) for p in shared):
        return None
    return match


def _extent(lines: list[Line]) -> Box:
    x, y = min(v.x for v in lines), min(v.y for v in lines)
    return x, y, max(v.x + v.w for v in lines) - x, max(v.y + v.h for v in lines) - y


def _to_doc(box: Box, m: Match) -> Box:
    return (box[0] - m.x) / m.scale, (box[1] - m.y) / m.scale, box[2] / m.scale, box[3] / m.scale


def _read(d: DocLine, line: Line, m: Match, keyframe: int) -> None:
    """Adds one more reading of a known line."""
    x, _, w, _ = _to_doc((line.x, line.y, line.w, line.h), m)
    known = d.readings[-1]
    if line.key != d.key and line.key.startswith(d.key) and not line.cut and not known.cut:
        d.readings.clear()  # someone goes on typing; the earlier text was never complete
    d.readings.append(line)
    d.seen.add(keyframe)
    if len(line.key) > len(d.key):
        d.x, d.w, d.key = x, w, line.key


def _align(lines: list[Line], old: list[DocLine], m: Match) -> list[tuple[Line, DocLine]]:
    """The most text that is the same in both, in the same order and with the same indents. Runs without a gap count more."""
    n = len(old) + 1
    best = [[0.0] * n for _ in range(len(lines) + 1)]
    here = [[0.0] * n for _ in range(len(lines) + 1)]  # with this pair as the last one
    for i, p in enumerate(lines, 1):
        for j, d in enumerate(old, 1):
            if abs(d.x * m.scale + m.x - p.x) < 0.8 * p.h and alike(p.key, d.key):
                run = 0.0
                if here[i - 1][j - 1] and abs((p.cy - lines[i - 2].cy) - (d.cy - old[j - 2].cy) * m.scale) < 0.4 * p.h:
                    run = here[i - 1][j - 1] + 4
                here[i][j] = min(len(p.key), 20) * (1.0 if p.key == d.key else 0.7) + max(best[i - 1][j - 1], run)
            best[i][j] = max(best[i - 1][j], best[i][j - 1], here[i][j])
    out: list[tuple[Line, DocLine]] = []
    i, j = len(lines), len(old)
    while i and j:
        if best[i][j] == best[i - 1][j]:
            i -= 1
        elif best[i][j] == best[i][j - 1]:
            j -= 1
        else:
            out.append((lines[i - 1], old[j - 1]))
            i, j = i - 1, j - 1
    return out[::-1]


def _follow_edit(lines: list[Line], doc: Document, m: Match) -> None:
    """Lines were added or removed in the middle: moves the parts of the document to where they are now."""
    paired = {id(p) for p, _ in m.pairs}
    left = {p.key for p in lines if id(p) not in paired and len(p.key) >= 2}
    known = {id(d) for _, d in m.pairs}
    old = sorted((d for d in doc.lines if lifetime(doc, d)[1] is None), key=lambda d: (d.cy, d.x))
    if not m.pairs or not any(d.key in left for d in old if id(d) not in known):
        return
    pairs = _align(sorted(lines, key=lambda p: (p.cy, p.x)), old, m)
    size = lambda some: sum(len(p.key) for p, _ in some)
    if len(pairs) < len(m.pairs) + 2 or size(pairs) < size(m.pairs) + 12:
        return
    moves = [(d.y, (p.cy - m.y) / m.scale - d.cy) for p, d in pairs]
    anchors = {id(d) for _, d in pairs}
    shown = {id(d) for d in old if doc.views[-1].keyframe in d.seen}
    gone = 0
    for d in sorted(doc.lines, key=lambda d: d.y):
        before = [v for v in moves if v[0] <= d.y]
        if id(d) in anchors or not before or len(before) == len(moves) or id(d) not in shown:
            gone = 0
            d.y += before[-1][1] if before else moves[0][1]
        else:  # removed: it is listed right after the line that was above it
            gone += 1
            d.y = before[-1][0] + before[-1][1] + 0.01 * gone * d.h
    m.pairs[:] = pairs
    _pair(lines, doc, m)


def _add(doc: Document, lines: list[Line], m: Match, frame: Frame) -> None:
    """Adds a view of the document with these lines, of which `m.pairs` are known."""
    if doc.views:
        _follow_edit(lines, doc, m)
    first = {id(p) for p in sorted(lines, key=lambda p: p.y)[:STICKY]}
    for p, d in m.pairs:
        _read(d, p, m, frame.keyframe)
        d.pinned = d.pinned and id(p) in first
    paired = {id(p) for p, _ in m.pairs}
    for p in lines:
        if id(p) not in paired:
            x, y, w, h = _to_doc((p.x, p.y, p.w, p.h), m)
            doc.lines.append(DocLine(x, y, w, h, p.key, [p], {frame.keyframe}, id(p) in first))
    area = _to_doc(_extent(lines), m)
    same = next((v for v in doc.views if v.keyframe == frame.keyframe), None)
    if same and abs(same.x - m.x) < 2 and abs(same.y - m.y) < 2:
        x, y = min(area[0], same.area[0]), min(area[1], same.area[1])
        same.area = (x, y, max(area[0] + area[2], same.area[0] + same.area[2]) - x, max(area[1] + area[3], same.area[1] + same.area[3]) - y)
        return
    doc.views.append(View(frame.keyframe, frame.time, m.x, m.y, m.scale, area, [_to_doc(b, m) for b in frame.hidden]))


def _absorb(doc: Document, other: Document, m: Match, n: Match) -> None:
    """Moves `other` into `doc`. The same lines are at `m` in the one and at `n` in the other."""
    scale = n.scale / m.scale
    x, y = (n.x - m.x) / m.scale, (n.y - m.y) / m.scale

    def move(b: Box) -> Box:
        return b[0] * scale + x, b[1] * scale + y, b[2] * scale, b[3] * scale

    for o in other.lines:
        o.x, o.y, o.w, o.h = move((o.x, o.y, o.w, o.h))
        here = Line("", o.x, o.y, o.w, o.h)
        d = next((d for d in doc.lines if _same_place(here, d, 0, 0, 1) and alike(o.key, d.key)), None)
        if d is None:
            doc.lines.append(o)
            continue
        d.readings += o.readings
        d.seen |= o.seen
        d.pinned = d.pinned and o.pinned
        if len(o.key) > len(d.key):
            d.x, d.w, d.key = o.x, o.w, o.key
    for v in other.views:
        doc.views.append(View(v.keyframe, v.time, v.x - x * v.scale / scale, v.y - y * v.scale / scale, v.scale / scale, move(v.area), [move(b) for b in v.hidden]))
    doc.views.sort(key=lambda v: v.keyframe)


def _place(docs: list[Document], frame: Frame, pane: list[Line]) -> tuple[list[Document], list[tuple[Document, Match]]]:
    """Adds a pane to the documents that it shows, or to a new one."""
    placed: list[tuple[Document, Match]] = []
    rest = pane
    while rest:
        found = [(doc, m) for doc in docs if (m := find_match(rest, doc))]
        if not found:
            break
        # The most text wins, then the document used last.
        doc, m = max(found, key=lambda f: (sum(len(p.key) for p, _ in f[1].pairs), f[0].views[-1].keyframe))
        for other, n in found:
            if other is not doc and _belong_together(m, n):
                _absorb(doc, other, m, n)  # so far, no keyframe had shown that they belong together
                docs = [d for d in docs if d is not other]
        m = find_match(rest, doc) or m
        # The new lines may be of another document that stands beside this one.
        known = {id(p) for p, _ in m.pairs}
        new = [p for p in rest if id(p) not in known]
        elsewhere = max((k for d in docs if d is not doc and (k := find_match(new, d))), key=lambda k: len(k.pairs), default=None) if new else None
        leave = {id(p) for p, _ in elsewhere.pairs} if elsewhere else set()
        _add(doc, [p for p in rest if id(p) not in leave], m, frame)
        placed.append((doc, m))
        rest = [p for p in rest if id(p) in leave]
    if rest:
        doc, m = placed[0] if placed else (Document(), Match(0, 0, 1, []))
        if not placed:
            docs = [*docs, doc]
            placed.append((doc, m))
        _add(doc, rest, Match(m.x, m.y, m.scale, []), frame)
    return docs, placed


def _belong_together(m: Match, n: Match) -> bool:
    """True if one pane shows both of two documents, one below the other or as the same lines."""
    a, b = [p for p, _ in m.pairs], [p for p, _ in n.pairs]
    ids = {id(p) for p in a}
    if sum(id(p) in ids for p in b) >= 0.6 * len(b):
        return len(b) >= 3
    (ax, ay, aw, ah), (bx, by, bw, bh) = _extent(a), _extent(b)
    return min(ax + aw, bx + bw) > max(ax, bx) and (by >= ay + ah - 2 or ay >= by + bh - 2) and abs(m.scale / n.scale - 1) < 0.05


def _build(frames: list[tuple[Frame, list[list[Line]]]]) -> list[Document]:
    docs: list[Document] = []
    for frame, panes in frames:
        placed: list[tuple[Document, Match]] = []
        for pane in panes:
            # A loose line within a pane that has its place already belongs to that.
            for doc, m in placed:
                view = next((v for v in doc.views if v.keyframe == frame.keyframe), None)
                if view is None:
                    continue  # absorbed by another document
                x, y, w, h = view.area
                inside = [p for p in pane if id(p) not in frame.bars and x * m.scale + m.x <= p.x <= (x + w) * m.scale + m.x and y * m.scale + m.y - 2 * p.h <= p.cy <= (y + h) * m.scale + m.y + 2 * p.h]
                if inside:
                    m = Match(m.x, m.y, m.scale, [])
                    _pair(inside, doc, m)
                    _add(doc, inside, m, frame)
                    gone = {id(p) for p in inside}
                    pane = [p for p in pane if id(p) not in gone]
            docs, new = _place(docs, frame, pane)
            placed += new
    return docs


# --- Code that somebody edits ------------------------------------------------------------------------------------
#
# Over minutes, lines are added and removed at many places, also where the screen does not show it. Positions then say
# little, but the order of the lines does. So a flow is an ordered list, and each keyframe is aligned with it as `diff`
# would do it: a line that is not there any more keeps its place in the list and gets an end time.


@dataclass
class Shown:
    """A part of a flow on one keyframe."""

    frame: Frame
    scale: float
    x: float
    lines: list[tuple[Line, DocLine]]


@dataclass
class Flow:
    lines: list[DocLine] = field(default_factory=list)
    shown: list[Shown] = field(default_factory=list)
    keys: Counter[str] = field(default_factory=Counter)


@dataclass
class Fit:
    scale: float
    x: float
    pairs: list[tuple[int, int]]  # index in the pane, index in the flow
    size: int


def is_column(pane: list[Line]) -> bool:
    """True for lines of code below each other, with nothing beside them."""
    if len(pane) < 8 or sum(bool(CODE.search(p.text)) for p in pane) < 0.4 * len(pane):
        return False
    rows = sorted(pane, key=lambda p: p.cy)
    return sum(b.cy - a.cy < 0.5 * min(a.h, b.h) for a, b in zip(rows, rows[1:])) <= 0.1 * len(pane)


def _fit(pane: list[Line], flow: Flow) -> Fit | None:
    """The best local alignment of the pane with the flow, or None if it shows another text."""
    common = {p.key for p in pane if p.key in flow.keys}
    if len(common) < 3 and sum(map(len, common)) < 0.4 * sum(len(p.key) for p in pane):
        return None
    by_key: dict[str, list[DocLine]] = defaultdict(list)
    for d in flow.lines:
        by_key[d.key].append(d)
    same = [(p, d) for p in pane for d in by_key.get(p.key, ()) if len(p.key) >= 4]
    if not same:
        return None
    scale = median(p.w / d.w for p, d in same)
    if abs(scale - 1) < 0.05:
        scale = 1.0
    h = median(p.h for p in pane)
    places = Counter(round((p.x - d.x * scale) / (0.5 * h)) for p, d in same)
    x = max(places, key=lambda v: (places[v], -abs(v))) * 0.5 * h
    x = median(p.x - d.x * scale for p, d in same if abs(p.x - d.x * scale - x) <= 0.5 * h)

    n = len(flow.lines)
    skip = [0.0 if d.end is not None else 3.0 for d in flow.lines]
    best, end = 0.0, (0, 0)
    last = flow.lines.index(flow.shown[-1].lines[0][1]) if flow.shown and flow.shown[-1].lines else 0
    table = [[0.0] * (n + 1)]
    for i, p in enumerate(pane, 1):
        above = table[-1]
        row = [0.0] * (n + 1)
        for j in range(1, n + 1):
            d = flow.lines[j - 1]
            v = max(0.0, above[j] - 2, row[j - 1] - skip[j - 1])
            if abs(d.x * scale + x - p.x) < 0.8 * p.h and (d.key == p.key or alike(p.key, d.key)):
                w = above[j - 1] + (min(len(p.key), 20) + 1) * (1.0 if p.key == d.key else 0.7) * (1.0 if d.end is None else 0.8)
                if w > v:
                    v = w
                    # Of two equal places, the one nearer to where the screen was before.
                    if w > best + 0.01 or (w > best - 0.01 and abs(j - last) < abs(end[1] - last)):
                        best, end = max(best, w), (i, j)
            row[j] = v
        table.append(row)
    pairs: list[tuple[int, int]] = []
    i, j = end
    while i and j and table[i][j] > 0:
        v = table[i][j]
        if v == table[i][j - 1] - skip[j - 1]:
            j -= 1
        elif v == table[i - 1][j] - 2:
            i -= 1
        else:
            pairs.append((i - 1, j - 1))
            i, j = i - 1, j - 1
    if not pairs:
        return None
    pairs.reverse()
    size = sum(len(pane[i].key) for i, _ in pairs)
    if size < 0.6 * sum(len(p.key) for p in pane) and (len({pane[i].key for i, _ in pairs}) < 3 or size < 18):
        return None
    # Where the flow goes on, the pane has to go on in the same way for the most part. Otherwise it is another version.
    before = sum(d.end is None for d in flow.lines[:pairs[0][1]])
    after = sum(d.end is None for d in flow.lines[pairs[-1][1] + 1:])
    overlap = pane[max(0, pairs[0][0] - before):pairs[-1][0] + 1 + after]
    return Fit(scale, x, pairs, size) if size >= 0.5 * sum(len(p.key) for p in overlap) else None


def _take(flow: Flow, frame: Frame, pane: list[Line], fit: Fit) -> None:
    """Brings the flow to what the pane shows."""
    pitch = _pitch(pane)
    lines = flow.lines
    out: list[DocLine] = []
    shown: list[tuple[Line, DocLine]] = []

    def new(i: int, start: float | None) -> DocLine:
        p = pane[i]
        rows = max(1, min(3, round((p.cy - pane[i - 1].cy) / pitch))) if i else 1
        d = DocLine((p.x - fit.x) / fit.scale, 0, p.w / fit.scale, p.h / fit.scale, p.key, [p], {frame.keyframe}, i < STICKY, start, None, rows)
        shown.append((p, d))
        return d

    def remove(some: list[DocLine]) -> None:
        for d in some:
            if d.end is None:
                d.end = frame.time

    (first, top), (final, bottom) = fit.pairs[0], fit.pairs[-1]
    # Above the first known line.
    known = [d for d in lines[:top] if d.end is None]
    head = range(first)
    if known:
        keys = {d.key for d in lines[:top]}
        while head and pane[head[0]].key in keys:
            head = head[1:]  # an editor repeats the start of the function at its top
        if len(head) == 1:
            head = head[1:]  # a line that is half scrolled out
        if head:
            remove(known[-len(head):])
    out += lines[:top]
    out += [new(i, frame.time if known else None) for i in head]
    # Between two known lines.
    for (i, j), after in zip(fit.pairs, [*fit.pairs[1:], None]):
        p, d = pane[i], lines[j]
        d.end = None
        if p.key.startswith(d.key) and p.key != d.key and not p.cut and not d.readings[-1].cut:
            d.readings.clear()  # someone goes on typing; the earlier text was never complete
        d.readings.append(p)
        d.seen.add(frame.keyframe)
        d.pinned = d.pinned and i < STICKY
        if len(p.key) > len(d.key):
            d.x, d.w, d.key = (p.x - fit.x) / fit.scale, p.w / fit.scale, p.key
        shown.append((p, d))
        out.append(d)
        if after is None:
            break
        old = lines[j + 1:after[1]]
        gone = [o for o in old if o.end is None]
        added = range(i + 1, after[0])
        # Where a line is missing but its row is still there, the OCR missed it or something covers it.
        if added or pane[after[0]].cy - p.cy < (len(gone) + 0.5) * pitch:
            remove(gone)
        out += old
        out += [new(k, frame.time) for k in added]
        if not old and not added:
            lines[after[1]].rows = max(1, min(3, round((pane[after[0]].cy - p.cy) / pitch)))
    # Below the last known line.
    rest = lines[bottom + 1:]
    known = [d for d in rest if d.end is None]
    tail = range(final + 1, len(pane))
    if known and len(tail) == 1:
        tail = tail[1:]
    if known and tail:
        remove(known[:len(tail)])
        dead = next((k for k, d in enumerate(rest) if d.end is None), len(rest))
        out += rest[:dead]
        rest = rest[dead:]
    out += [new(i, frame.time if known else None) for i in tail]
    flow.lines = out + rest
    flow.keys = Counter(d.key for d in flow.lines)
    flow.shown.append(Shown(frame, fit.scale, fit.x, shown))


def _pitch(pane: list[Line]) -> float:
    steps = [b.cy - a.cy for a, b in zip(pane, pane[1:]) if b.cy - a.cy > 0.5 * a.h]
    return sorted(steps)[len(steps) // 3] if steps else pane[0].h


def _join_flows(flows: list[Flow], flow: Flow, pane: list[Line], fit: Fit) -> None:
    """Appends another flow whose start this pane shows below what it shows of `flow`, or the other way round."""
    for below in (True, False):
        i, j = fit.pairs[-1 if below else 0]
        part = pane[i + 1:] if below else pane[:i]
        if len(part) < 3 or any(d.end is None for d in (flow.lines[j + 1:] if below else flow.lines[:j])):
            continue
        for other in flows:
            if other is flow or not (m := _fit(part, other)) or abs(m.scale / fit.scale - 1) > 0.05 or abs(m.x - fit.x) > part[0].h:
                continue
            here, there = m.pairs[0 if below else -1]
            loose = sum(d.end is None for d in (other.lines[:there] if below else other.lines[there + 1:]))
            if loose > (here if below else len(part) - 1 - here):
                continue  # it goes on in another way there
            flow.lines = flow.lines + other.lines if below else other.lines + flow.lines
            flow.keys += other.keys
            flow.shown = sorted(flow.shown + other.shown, key=lambda v: v.frame.keyframe)
            flows[:] = [f for f in flows if f is not other]
            break


def _build_flows(frames: list[tuple[Frame, list[list[Line]]]]) -> list[Document]:
    flows: list[Flow] = []
    for frame, panes in frames:
        for pane in panes:
            pane = sorted(pane, key=lambda p: (p.cy, p.x))
            found = [(f, m) for f in flows if (m := _fit(pane, f))]
            if found:
                flow, fit = max(found, key=lambda v: (v[1].size, v[0].shown[-1].frame.keyframe))
                _join_flows(flows, flow, pane, fit)
                _take(flow, frame, pane, _fit(pane, flow) or fit)
            else:
                flow = Flow()
                flows.append(flow)
                pitch = _pitch(pane)
                for i, p in enumerate(pane):
                    rows = max(1, min(3, round((p.cy - pane[i - 1].cy) / pitch))) if i else 1
                    flow.lines.append(DocLine(p.x, 0, p.w, p.h, p.key, [p], {frame.keyframe}, i < STICKY, None, None, rows))
                flow.keys = Counter(p.key for p in pane)
                flow.shown.append(Shown(frame, 1.0, 0.0, list(zip(pane, flow.lines))))
    return [_flow_document(f) for f in flows]


def _flow_document(flow: Flow) -> Document:
    """Gives the lines of a flow their positions, one below the other in the order of the list."""
    lines: list[DocLine] = []
    above: set[str] = set()
    for d in flow.lines:
        if d.pinned and len(d.key) >= 10 and d.key in above:
            continue  # repeated at the top of the editor
        if d.start is not None and d.end is not None and len(d.seen) == 1 and max(r.confidence for r in d.readings) < 0.9:
            continue  # misread once
        above.add(d.key)
        lines.append(d)
    first = flow.shown[0]
    pitch = _pitch([p for p, _ in first.lines]) / first.scale
    y = first.lines[0][0].y / first.scale
    for i, d in enumerate(lines):
        y += d.rows * pitch if i else 0
        d.y = y
    ids = {id(d) for d in lines}
    doc = Document(lines, [], flow=True)
    for v in flow.shown:
        pairs = [(p, d) for p, d in v.lines if id(d) in ids]
        if not pairs or (doc.views and doc.views[-1].keyframe == v.frame.keyframe):
            continue
        x, y = v.x, median(p.cy - d.cy * v.scale for p, d in pairs)
        m = Match(x, y, v.scale, [])
        doc.views.append(View(v.frame.keyframe, v.frame.time, x, y, v.scale, _to_doc(_extent([p for p, _ in pairs]), m), [_to_doc(b, m) for b in v.frame.hidden]))
    return doc


def _with_loose(column: list[Line], others: list[list[Line]], bars: set[int]) -> list[Line]:
    """Adds the lines that stand within a column of code, but apart from the rest of it, such as a last bracket."""
    x, y, w, h = _extent(column)
    size = median(p.h for p in column)
    out = list(column)
    for pane in others:
        for p in list(pane):
            if id(p) not in bars and x - 2.5 * size <= p.x <= x + w and y - size <= p.cy <= y + h + 3 * size and not any(abs(p.cy - q.cy) < 0.5 * size for q in out):
                out.append(p)
                pane.remove(p)
    return out


def _replaced(before: list[Line], after: list[Line]) -> bool:
    """True if a good part of the text went away and other text came. A slide that only gets more lines is not replaced."""

    def kept(p: Line, others: list[Line]) -> bool:
        return any(abs(p.x - d.x) < 3 and abs(p.cy - d.cy) < 3 and alike(p.key, d.key) for d in others)

    def size(some: list[Line]) -> int:
        return sum(len(p.key) for p in some)

    return all(size([p for p in a if not kept(p, b)]) >= 0.35 * size(a) for a, b in ((before, after), (after, before)))


def find_fixed(frames: list[Frame]) -> set[int]:
    """The ids of the lines that stay in place while other text of their pane moves."""
    stays: Counter[tuple[str, int, int]] = Counter()
    moves: Counter[tuple[str, int, int]] = Counter()

    def place(p: Line | DocLine) -> tuple[str, int, int]:
        return p.key[:8], round(p.x / 12), round(p.cy / 12)

    for a, b in zip(frames, frames[1:]):
        before = Document([DocLine(p.x, p.y, p.w, p.h, p.key) for p in a.lines])
        by_key: dict[str, list[DocLine]] = defaultdict(list)
        for d in before.lines:
            by_key[d.key].append(d)
        pairs = [(p, d) for p in b.lines if len(p.key) >= 2 for d in by_key.get(p.key, ())]
        still = {id(p) for p in b.lines for d in a.lines if abs(p.x - d.x) < 3 and abs(p.cy - d.cy) < 3 and alike(p.key, d.key)}
        moving = [(p, d) for p, d in pairs if id(p) not in still]
        x, y, _ = _votes(moving, 1.0)
        moved = {id(p): p for p, d in moving if abs(p.x - d.x - x) < 0.8 * p.h and abs(p.cy - d.cy - y) < 0.4 * p.h}
        scrolled = len(moved) >= 3 and sum(len(p.key) for p in moved.values()) >= 15
        # A few lines that somebody added look the same: the text above them stays, the text below moves.
        far = scrolled and max(abs(x), abs(y)) >= 5 * median(p.h for p in moved.values())
        if far:
            for p, d in pairs:
                if abs(p.x - d.x - x) < 0.8 * p.h and abs(p.cy - d.cy - y) < 0.4 * p.h:
                    moves[place(d)] += 1  # so it was not fixed there, even if it had stayed when lines were added below it
        for pane in b.panes:
            if scrolled and any(id(p) in moved for p in pane):
                if far:  # what stays within a moving pane is fixed
                    for p in pane:
                        if id(p) in moved:
                            moves[place(p)] += 1
                        # Closing brackets meet by chance. The head of a function that an editor keeps at its top is code.
                        elif id(p) in still and re.search(r"\w", p.key) and p.key[-1] not in "{([":
                            stays[place(p)] += 1
            elif is_column(pane) and sum(len(p.key) for p in pane if id(p) in still) < 0.3 * sum(len(p.key) for p in pane):
                for p in pane:  # another file was opened in this pane: what stays is around it
                    if id(p) in still and len(p.key) >= 4:
                        stays[place(p)] += 1

    # A tool bar next to a whiteboard comes and goes, but always at the same place, whatever the board shows.
    states: dict[tuple[str, int, int], set[int]] = defaultdict(set)
    state = 0
    for i, f in enumerate(frames):
        if i and _replaced(frames[i - 1].lines, f.lines):
            state += 1
        for pane in f.panes:
            if not is_column(pane):
                for p in pane:
                    states[place(p)].add(state)

    def fixed(p: Line) -> bool:
        key, x, y = place(p)
        near = [(key, x + i, y + j) for i in (-1, 0, 1) for j in (-1, 0, 1)]
        return sum(stays[n] for n in near) > sum(moves[n] for n in near) or len(set().union(*(states.get(n, ()) for n in near))) >= 4

    return {id(p) for f in frames for p in f.lines if id(p) in f.bars or fixed(p)}


def _build_fixed(frames: list[tuple[Frame, list[Line]]]) -> list[Document]:
    """What stands around the content, one document for each program or page. Its lines are told by their places."""
    docs: list[Document] = []
    for frame, lines in frames:
        if not lines:
            continue

        def pairs(doc: Document) -> list[tuple[Line, DocLine]]:
            out = []
            free = list(doc.lines)
            for p in lines:
                d = next((d for d in free if abs(d.cy - p.cy) < 0.5 * p.h and _same_place(p, d, 0, 0, 1) and alike(p.key, d.key)), None)
                if d:
                    free.remove(d)
                    out.append((p, d))
            return out

        found = max(((pairs(doc), i) for i, doc in enumerate(docs)), key=lambda v: (len(v[0]), v[1]), default=([], 0))
        if len(found[0]) >= 0.4 * len(lines):
            doc = docs[found[1]]
        else:
            doc = Document(fixed=True)
            docs.append(doc)
            found = ([], 0)
        views = doc.views
        doc.views = []  # nothing in it scrolls, so there is no edit to follow
        _add(doc, lines, Match(0, 0, 1, list(found[0])), frame)
        doc.views = views + doc.views
    for doc in docs:
        if len(doc.views) >= 10:  # icons that were read as letters now and then
            doc.lines = [d for d in doc.lines if len(d.seen) > 1 or (len(d.key) >= 4 and d.readings[0].confidence >= 0.95)]
    return docs


def merge(frames: list[Frame]) -> list[Document]:
    """The documents of keyframes in the order of time, by their first view."""
    for f in frames:
        tables, rest = split_tables(f.lines)
        inner, bars = split_bars(rest)
        bars = join_rows(bars)
        f.bars = {id(p) for p in bars}
        f.panes = tables + split_panes([join_rows(c) for c in split_columns(inner)] + [bars])
        f.lines = [p for pane in f.panes for p in pane]
    fixed = find_fixed(frames)
    code: list[tuple[Frame, list[list[Line]]]] = []
    other: list[tuple[Frame, list[list[Line]]]] = []
    for f in frames:
        panes = [rest for pane in f.panes if (rest := [p for p in pane if id(p) not in fixed])]
        columns = [p for p in panes if is_column(p)]
        others = [p for p in panes if not any(p is c for c in columns)]
        code.append((f, [_with_loose(c, others, f.bars) for c in columns]))
        other.append((f, [p for p in others if p]))
    flows = _build_flows(code)
    spatial = _build(other)
    scrolled = flows + spatial
    # An editor repeats the start of the current function at its top while the rest scrolls.
    known = {d.key for doc in flows for d in doc.lines if len(d.key) >= 10}
    docs = scrolled + _build_fixed([(f, [p for p in f.lines if id(p) in fixed and p.key not in known]) for f in frames])
    for doc in docs:
        if not doc.flow:
            _tidy(doc)
    # One or two characters by themselves, on one keyframe only, are an icon or a part of a picture.
    docs = [d for d in docs if sum(len(v.key) for v in d.lines) > (2 if len(d.views) == 1 and len(frames) > 1 else 0)]
    return sorted(docs, key=lambda d: (d.views[0].keyframe, d.fixed, d.lines[0].y))


def _tidy(doc: Document) -> None:
    """Drops lines that an editor repeats at its top and pieces of a line that is there as a whole, and sorts in reading order."""
    above: dict[str, float] = {}
    for d in doc.lines:
        above[d.key] = min(d.y, above.get(d.key, d.y))
    doc.lines = [d for d in doc.lines if not (d.pinned and len(d.key) >= 10 and above[d.key] < d.y - d.h)]
    doc.lines.sort(key=lambda d: -len(d.key))
    kept: list[DocLine] = []
    for d in doc.lines:
        here = Line("", d.x, d.y, d.w, d.h)
        whole = next((k for k in kept if len(k.key) > len(d.key) and d.key in k.key and _same_place(here, k, 0, 0, 1)), None)
        if whole:
            whole.seen |= d.seen
        else:
            kept.append(d)
    kept.sort(key=lambda d: d.cy)
    rows: list[list[DocLine]] = []
    for d in kept:
        if rows and d.cy - rows[-1][0].cy < 0.5 * min(d.h, rows[-1][0].h) and all(d.seen & o.seen for o in rows[-1]):
            rows[-1].append(d)
        else:
            rows.append([d])
    doc.lines = [d for row in rows for d in sorted(row, key=lambda d: d.x)]
    if not doc.fixed and not is_code(doc):
        _order_tables(doc)


def _order_tables(doc: Document) -> None:
    """Numbers the cells of the tables, and lists them row by row, each with all its lines."""
    lines = doc.lines
    for t in find_tables(lines):
        rows: dict[int, list[DocLine]] = defaultdict(list)
        for i, (r, _) in t.cells.items():
            rows[r].append(lines[i])
        # Texts that were at the same place one after the other may look like a table, but were never on the screen together.
        if sum(bool(d.seen & row[0].seen) for row in rows.values() for d in row) < 0.9 * len(t.cells):
            continue
        for i, cell in t.cells.items():
            lines[i].cell = cell
        first = min(t.cells)
        ids = {id(lines[i]) for i in t.cells}
        table = sorted((lines[i] for i in t.cells), key=lambda d: (d.cell, d.cy, d.x))
        doc.lines = [d for d in doc.lines if id(d) not in ids]
        at = next((k for k, d in enumerate(doc.lines) if any(d is o for o in lines[first + 1:])), len(doc.lines))
        doc.lines[at:at] = table


def best_reading(d: DocLine) -> tuple[str, float, bool]:
    """The text that was read most often and most surely, its confidence, and whether every reading was cut."""
    longest = max(len(r.key) for r in d.readings)
    some = [r for r in d.readings if not r.cut] or [r for r in d.readings if len(r.key) >= 0.95 * longest]
    known = {r.text for r in some}
    score: dict[str, float] = defaultdict(float)
    for r in [r for r in d.readings if r.text in known]:
        score[r.text] += r.confidence
    text = max(score, key=lambda t: (score[t], len(t), t))
    best = max((r for r in some if r.text == text), key=lambda r: r.confidence)
    # The first word may have been missed there, and read on another keyframe. Or the line was in two pieces for the most part.
    often = Counter(r.key for r in d.readings)
    more = [
        r for r in d.readings if r.confidence >= 0.8 and len(r.key) > len(best.key)
        and (r.key.endswith(best.key) or (r.key.startswith(best.key) and often[r.key] >= 2))]
    if more:
        fuller = max(more, key=lambda r: (r.confidence, len(r.key), r.text))
        return fuller.text, fuller.confidence, fuller.cut and best.cut
    return best.text, best.confidence, best.cut


def lifetime(doc: Document, d: DocLine) -> tuple[float | None, float | None]:
    """When the line appeared and went away, where a view shows its place without it. Otherwise None."""
    if doc.flow:
        return d.start, d.end

    def shows(v: View) -> bool:
        x, y, w, h = v.area
        if not (x <= d.x + 2 and d.x + d.w <= x + w + 2 and y + d.h <= d.cy <= y + h - d.h):  # at the edges a line may be half scrolled out, or below a sticky one
            return False
        return not any(b[0] < d.x + d.w and d.x < b[0] + b[2] and b[1] < d.y + d.h and d.y < b[1] + b[3] for b in v.hidden)

    at = [i for i, v in enumerate(doc.views) if v.keyframe in d.seen]
    if not at:
        return None, None
    before = [v for v in doc.views[:at[0]] if shows(v)]
    after = [v for v in doc.views[at[-1] + 1:] if shows(v)]
    least = 3 if doc.fixed else 1  # small letters in a tool bar are missed now and then
    return doc.views[at[0]].time if len(before) >= least else None, after[0].time if len(after) >= least else None


def is_code(doc: Document) -> bool:
    lines = [d for d in doc.lines if d.key]
    return len(lines) >= 4 and sum(bool(CODE.search(best_reading(d)[0])) for d in lines) >= 0.5 * len(lines)


def indents(doc: Document) -> list[int]:
    """Columns before each line of code, from the width of a character."""
    widths = [d.w / len(best_reading(d)[0]) for d in doc.lines if len(d.key) >= 8]
    if not widths:
        return [0] * len(doc.lines)
    left = min(d.x for d in doc.lines)
    return [round((d.x - left) / median(widths)) for d in doc.lines]
