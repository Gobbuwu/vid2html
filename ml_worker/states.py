"""Finds what the text of a screen does not say: ticked boxes, selected and highlighted items, and boxes of diagrams.

It measures pixels with fixed rules and uses no model, so equal input gives equal output. It rather misses a state
than claims a wrong one: a shape has to be seen in full, so one that a camera picture covers does not count, and a
state without a text to name it is left out.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from statistics import median

import cv2
import numpy as np

from merge import Box, Line

CHECKBOX = 12, 44  # pixels of the side
HANDLE = 4, 18
PALE = 12  # contrast of a pale outline, such as an empty checkbox, against its background
CLEAR = 28  # contrast of a drawn line; video coding leaves weaker noise around it


@dataclass
class State:
    state: str  # checked, mixed, unchecked, selected or highlighted
    label: str
    box: Box
    column: str | None = None  # the head of the column, in a table of checkboxes
    row: int = 0  # place of the label, to sort by
    keyframes: list[int] = field(default_factory=list)


def share(a: Box, b: Box) -> float:
    """How much of `a` lies within `b`."""
    w = min(a[0] + a[2], b[0] + b[2]) - max(a[0], b[0])
    h = min(a[1] + a[3], b[1] + b[3]) - max(a[1], b[1])
    return w * h / (a[2] * a[3]) if w > 0 and h > 0 else 0.0


def ink_of(image: np.ndarray, size: int, contrast: int) -> np.ndarray:
    """Where a picture differs from its background: from the median of the pixels around, `size` pixels wide."""
    around = np.dstack([cv2.medianBlur(np.ascontiguousarray(image[:, :, c]), size) for c in range(3)])
    return (cv2.absdiff(image, around).max(axis=2) > contrast).astype(np.uint8)


def distance(a: np.ndarray, b: np.ndarray) -> float:
    return float(np.abs(np.asarray(a, dtype=np.float64) - np.asarray(b, dtype=np.float64)).max())


def color_of(pixels: np.ndarray) -> np.ndarray:
    return np.median(pixels.reshape(-1, 3), axis=0)


# --- Checkboxes ------------------------------------------------------------------------------------------------


def mark_in(glyph: np.ndarray) -> str | None:
    """`checked` for a tick, `mixed` for a bar, None for anything else. `glyph` is what stands inside of the box."""
    count, labels, stats, _ = cv2.connectedComponentsWithStats(glyph, connectivity=8)
    if count < 2:
        return None
    k = 1 + int(stats[1:, cv2.CC_STAT_AREA].argmax())
    if stats[k, cv2.CC_STAT_AREA] < 0.85 * glyph.sum():
        return None  # several parts: a letter or an icon
    x, y, w, h = (int(v) for v in stats[k, :4])
    side = glyph.shape[0]
    part = labels[y:y + h, x:x + w] == k
    if w >= 0.45 * side and h <= 0.35 * side and part.mean() > 0.7 and abs(y + h / 2 - side / 2) < 0.15 * side:
        return "mixed"
    if w < 0.4 * side or h < 0.3 * side or not 0.9 < w / h < 2.2:
        return None
    # A tick goes down to a corner in its left half, and from there up to its highest point at the right end.
    rows = np.arange(h)[:, None]
    middle = (part * rows).sum(axis=0) / np.maximum(1, part.sum(axis=0))
    corner = int(middle.argmax())
    steps = np.diff(middle)
    falls, rises = steps[:corner], steps[corner:]
    if not 0.1 * w <= corner <= 0.6 * w or part.sum(axis=0).max() > 0.75 * h:
        return None
    if (falls < -0.6).any() or (rises > 0.6).any() or middle[0] > middle[corner] - 0.1 * h:
        return None
    if middle[0] - middle[-1] < 0.1 * h:
        return None  # both arms end at one height: the arrow of a list to choose from
    return "checked" if middle[-1] < 0.35 * h and middle[-1] < middle[0] else None


def read_checkbox(image: np.ndarray, box: tuple[int, int, int, int]) -> str | None:
    """The state of the square in this place, or None if it is something else, such as an icon or a color."""
    x, y, w, h = box
    edge = max(2, round(0.14 * w))
    inner = image[y + edge:y + h - edge, x + edge:x + w - edge].astype(np.int16)
    outside = [image[max(0, y - 4):max(1, y - 2), x:x + w], image[y + h + 2:y + h + 4, x:x + w]]
    ground = color_of(np.concatenate([p.reshape(-1, 3) for p in outside]))
    fill = color_of(inner)
    away = np.abs(inner - fill).max(axis=2)
    glyph = (away > max(40.0, 0.5 * float(np.percentile(away, 98)))).astype(np.uint8)
    rows, columns = np.indices(glyph.shape)
    rows, columns = np.minimum(rows, rows[::-1]), np.minimum(columns, columns[:, ::-1])
    glyph[rows + columns < 0.25 * glyph.shape[0]] = 0  # what is outside of round corners
    if glyph.mean() >= 0.02:
        return mark_in(glyph)
    # Nothing in it: an empty box has the color of its surroundings, or nearly so, and a line around it.
    return "unchecked" if distance(fill, ground) < 24 and away.max() < 40 and is_drawn(image, box, fill) else None


def is_drawn(image: np.ndarray, box: tuple[int, int, int, int], fill: np.ndarray) -> bool:
    """True if one line of one color runs around an empty square and ends at its corners. The lines of a grid, such as a
    table or a ruled paper, run on, and the blurred edges in a photo have many colors."""
    x, y, w, h = box
    height, width = image.shape[:2]
    out = max(3, round(0.35 * w))
    if x < out or y < out or x + w + out > width or y + h + out > height:
        return False
    part = image[y - out:y + h + out, x - out:x + w + out].astype(np.int16)
    away = np.abs(part - fill).max(axis=2)
    k, band = max(2, round(0.25 * w)), max(3, round(0.2 * w))
    sides = []  # each side as the upper one: rows from outside to inside, and the picture goes on at both ends
    for turn in range(4):
        side, pixels = np.rot90(away, turn), np.rot90(part, turn)
        length = side.shape[1] - 2 * out
        row = out - 1 + int(np.median(side[out - 1:out + band, out + k:out + length - k], axis=1).argmax())
        sides.append((side[row], pixels[row], length))
    middles = [np.median(pixels[out + k:out + length - k], axis=0) for _, pixels, length in sides]
    contrast = min(float(np.median(line[out + k:out + length - k])) for line, _, length in sides)
    if contrast < PALE or max(distance(a, b) for a in middles for b in middles) > max(24.0, 0.65 * contrast):
        return False
    if any((line[out + k:out + length - k] > 0.5 * contrast).mean() < 0.9 for line, _, length in sides):
        return False
    ends = [end for line, _, length in sides for end in (line[:out - 2], line[out + length + 2:])]
    return sum(float(np.median(end)) > 0.5 * contrast for end in ends) <= 1


def find_squares(image: np.ndarray) -> list[tuple[int, int, int, int]]:
    """Squares with a side on each of their four sides, filled or not."""
    out: list[tuple[int, int, int, int]] = []
    # Coding noise sticks to a dark box at the low contrast that a pale one needs.
    inks = [ink_of(image, 61, contrast) for contrast in (PALE, CLEAR)]
    for ink, c in ((ink, c) for ink in inks for c in cv2.findContours(ink, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)[0]):
        x, y, w, h = cv2.boundingRect(c)
        if not (CHECKBOX[0] <= min(w, h) and max(w, h) <= CHECKBOX[1] and abs(w - h) <= max(2, 0.12 * max(w, h))):
            continue
        part, k = ink[y:y + h, x:x + w], max(2, round(0.25 * w))  # without the corners, which may be round
        band = max(2, round(0.12 * w))
        sides = (part[:band, k:-k].any(axis=0), part[-band:, k:-k].any(axis=0), part[k:-k, :band].any(axis=1), part[k:-k, -band:].any(axis=1))
        if min(float(s.mean()) for s in sides) >= 0.9 and not any(share((x, y, w, h), b) > 0.5 for b in out):
            out.append((x, y, w, h))
    return out


def words_over(line: Line, centers: list[float]) -> dict[int, str]:
    """The words of one line that stands over several columns, by the number of the column."""
    over = [i for i, c in enumerate(centers) if line.x - 0.5 * line.h <= c <= line.x + line.w + 0.5 * line.h]
    if len(over) <= 1:
        return {i: line.text for i in over if abs(line.x + line.w / 2 - centers[i]) < 0.5 * line.w}
    words = line.text.split()
    return dict(zip(over, words)) if len(words) == len(over) else {}


def groups_of(values: list[float], gap: float) -> list[float]:
    """The middles of groups of numbers that lie close together."""
    out: list[list[float]] = []
    for v in sorted(values):
        if out and v - out[-1][-1] <= gap:
            out[-1].append(v)
        else:
            out.append([v])
    return [sum(g) / len(g) for g in out]


def in_text(box: tuple[int, int, int, int], lines: list[Line]) -> bool:
    """True for an O or another round letter: text goes on at both sides of it."""
    x, y, w, h = box
    return any(p.x < x - 0.8 * w and p.x + p.w > x + 1.3 * w and p.y < y + h / 2 < p.y + p.h and p.h < 2.5 * h for p in lines)


def find_checkboxes(image: np.ndarray, lines: list[Line]) -> list[State]:
    found = [(b, s) for b in find_squares(image) if (s := read_checkbox(image, b)) and not (s == "unchecked" and in_text(b, lines))]
    # A dash or a stripe in a square is a mark only where there are other boxes: icons and logos have them too.
    if not any(s != "mixed" for _, s in found):
        return []
    out: list[State] = []
    sizes = [b[2] for b, s in found if s == "checked"]
    for size in groups_of([float(b[2]) for b, _ in found], 2):
        some = [(b, s) for b, s in found if abs(b[2] - size) <= 3]
        # Without a mark in any of them, empty squares may be anything.
        if not any(abs(v - size) <= 3 for v in sizes) and sum(s == "unchecked" for _, s in some) < 3:
            continue
        centers = groups_of([b[0] + b[2] / 2 for b, _ in some], 0.4 * size)
        columns = [[(b, s) for b, s in some if abs(b[0] + b[2] / 2 - c) <= 0.6 * size] for c in centers]
        heads: dict[int, str] = {}
        if len(centers) > 1:
            top = min(b[1] for b, _ in some)
            above = [p for p in lines if p.y + p.h <= top + 0.6 * size and p.y > top - 6 * size]
            for p in sorted(above, key=lambda p: -p.y):
                for i, word in words_over(p, centers).items():
                    heads.setdefault(i, word)
        for i, column in enumerate(columns):
            for b, s in column:
                cy = b[1] + b[3] / 2
                row = [p for p in lines if abs(p.cy - cy) < 0.6 * max(p.h, b[3])]
                right = min((p for p in row if 0 <= p.x - b[0] - b[2] < 1.6 * size), key=lambda p: p.x, default=None)
                left = max((p for p in row if p.x + p.w <= b[0]), key=lambda p: p.x, default=None)
                # In a table, a row has several boxes, and its name is at the left of all of them.
                is_cell = heads and left and (right is None or (i > 0 and any(abs(o[1] - b[1]) < 0.5 * size for o, _ in columns[i - 1])))
                name = left if is_cell else right
                if name is None or (s == "unchecked" and is_cell and len(column) < 2):
                    continue
                out.append(State(s, name.text, tuple(map(float, b)), heads.get(i) if is_cell else None, round(name.cy)))
    # One empty square beside a text is no proof; a list or a table of them is.
    if all(s.state == "unchecked" for s in out) and len(out) < 3:
        return []
    return sorted(out, key=lambda s: (s.row, s.box[0]))


# --- Selected shapes -------------------------------------------------------------------------------------------


def find_handles(ink: np.ndarray) -> list[tuple[float, float, float]]:
    """Middle and size of small squares and circles, such as the handles at the corners of a selection."""
    out: list[tuple[float, float, float]] = []

    def add(x: int, y: int, w: int, h: int, area: float, line: int) -> None:
        if HANDLE[0] <= min(w, h) and max(w, h) + 2 * line <= HANDLE[1] and abs(w - h) <= 2 and area >= 0.7 * w * h:
            out.append((x + (w - 1) / 2, y + (h - 1) / 2, max(w, h) + 2 * line))

    # Hollow: a small hole in the ink. Solid: what is left when all thin lines are taken away.
    count, _, stats, _ = cv2.connectedComponentsWithStats(1 - ink, connectivity=4)
    for x, y, w, h, area in stats[1:count].tolist():
        add(x, y, w, h, area, 1)
    solid = cv2.morphologyEx(ink, cv2.MORPH_OPEN, np.ones((5, 5), np.uint8))
    count, _, stats, _ = cv2.connectedComponentsWithStats(solid, connectivity=8)
    for x, y, w, h, area in stats[1:count].tolist():
        add(x, y, w, h, area, 0)
    return out


def find_selections(image: np.ndarray) -> list[Box]:
    """Frames of thin lines with a handle on each corner, as drawing programs put them around what is selected."""
    ink = ink_of(image, 31, CLEAR)
    handles = find_handles(ink)
    height, width = ink.shape

    def line(a: tuple[float, float, float], b: tuple[float, float, float], across: bool) -> bool:
        """True if a line joins two handles."""
        half = max(a[2], b[2]) / 2 + 1
        (x0, y0), (x1, y1) = (a[0], a[1]), (b[0], b[1])
        if across:
            y = round((y0 + y1) / 2)
            band = ink[max(0, y - 2):y + 3, round(x0 + half):round(x1 - half)]
        else:
            x = round((x0 + x1) / 2)
            band = ink[round(y0 + half):round(y1 - half), max(0, x - 2):x + 3].T
        return band.size > 0 and float(band.any(axis=0).mean()) >= 0.9

    def is_corner(p: tuple[float, float, float], right: bool, below: bool) -> bool:
        """True if no line goes on beyond this corner, as those of a table do."""
        half = p[2] / 2 + 2
        x, y = round(p[0]), round(p[1])
        reach = max(6, round(p[2]))
        beside = ink[max(0, y - 1):y + 2, round(x + half):round(x + half) + reach] if right else ink[max(0, y - 1):y + 2, max(0, round(x - half) - reach):max(0, round(x - half))]
        under = ink[round(y + half):round(y + half) + reach, max(0, x - 1):x + 2] if below else ink[max(0, round(y - half) - reach):max(0, round(y - half)), max(0, x - 1):x + 2]
        return all(part.size == 0 or float(part.any(axis=axis).mean()) < 0.8 for part, axis in ((beside, 0), (under, 1)))

    def near(x: float, y: float) -> tuple[float, float, float] | None:
        return next((p for p in handles if abs(p[0] - x) <= 3 and abs(p[1] - y) <= 3), None)

    out: list[Box] = []
    for a in handles:
        for b in handles:
            if b[0] - a[0] < 24 or abs(a[1] - b[1]) > 3 or abs(a[2] - b[2]) > 3 or not line(a, b, True):
                continue
            for c in handles:
                if c[1] - a[1] < 24 or abs(a[0] - c[0]) > 3 or abs(a[2] - c[2]) > 3:
                    continue
                d = near(b[0], c[1])
                if d is None or not (line(a, c, False) and line(b, d, False) and line(c, d, True)):
                    continue
                if not (is_corner(a, False, False) and is_corner(b, True, False) and is_corner(c, False, True) and is_corner(d, True, True)):
                    continue
                box = (a[0], a[1], b[0] - a[0], c[1] - a[1])
                if box[2] * box[3] < 0.6 * width * height and not any(share(box, o) > 0.9 and share(o, box) > 0.9 for o in out):
                    out.append(box)
    return out


def text_in(box: Box, lines: list[Line]) -> str:
    """The text inside of a box. Lines right below each other are one text; others are set apart by a comma."""
    inside = sorted((p for p in lines if share((p.x, p.y, p.w, p.h), box) > 0.6), key=lambda p: (p.y, p.x))
    texts: list[list[Line]] = []
    for p in inside:
        for t in texts:
            q = t[-1]
            if 0 < p.cy - q.cy < 2.2 * q.h and abs((p.x + p.w / 2) - (q.x + q.w / 2)) < max(p.w, q.w) / 2:
                t.append(p)
                break
        else:
            texts.append([p])
    return ", ".join(" ".join(p.text for p in t) for t in texts) if len(inside) <= 12 else ""


# --- Highlighted items of a list -------------------------------------------------------------------------------


def find_highlights(image: np.ndarray, lines: list[Line], code: set[int]) -> list[State]:
    """The one item of a list, such as a menu or a side bar, that stands on another color than all the others."""
    width = image.shape[1]
    out: list[State] = []
    usable = [p for p in lines if id(p) not in code and p.h >= 8 and re.search(r"\w\w", p.text)]
    left = sorted(usable, key=lambda p: (p.x, p.y))
    done: set[int] = set()
    for first in left:
        if id(first) in done:
            continue
        column = sorted((p for p in left if id(p) not in done and abs(p.x - first.x) <= 4 and abs(p.h - first.h) <= 0.4 * first.h), key=lambda p: p.y)
        done |= {id(p) for p in column}
        while len(column) >= 3:
            # A run of items at equal distances.
            pitch = column[1].cy - column[0].cy
            end = 2
            while end < len(column) and abs(column[end].cy - column[end - 1].cy - pitch) <= 0.15 * pitch:
                end += 1
            run = column[:end]
            if len(run) < 3 or not 1.2 * first.h <= pitch <= 5 * first.h:
                column = column[1:]
                continue
            column = column[end:]
            colors = []
            for p in run:
                y0, y1 = round(p.y + 0.15 * p.h), round(p.y + 0.85 * p.h)
                x0 = round(p.x + p.w + 0.4 * p.h)
                strip = image[y0:y1, x0:min(width, x0 + max(4, round(0.5 * p.h)))]
                behind = image[y0:y1, round(p.x):round(p.x + p.w)]  # characters cover less than half of it
                a, b = (color_of(s) if s.size else None for s in (strip, behind))
                colors.append(a if a is not None and b is not None and distance(a, b) < 8 else None)
            if any(c is None for c in colors):
                continue  # covered, or a mark behind the text only
            usual = np.median(np.stack(colors), axis=0)
            others = [i for i, c in enumerate(colors) if distance(c, usual) >= 8]
            if len(others) != 1 or max(distance(c, usual) for i, c in enumerate(colors) if i not in others) > 4:
                continue
            p = run[others[0]]
            beside = [q for q in lines if q is not p and abs(q.cy - p.cy) < 0.5 * p.h]
            if len(beside) >= 2:
                continue  # the head of a table
            out.append(State("highlighted", p.text, (p.x, p.y, p.w, p.h)))
    return out


# --- Diagrams --------------------------------------------------------------------------------------------------


def count_shapes(image: np.ndarray, lines: list[Line]) -> int:
    """How many large shapes have a text in their middle. Buttons are too low, and cards have their text at the left."""
    edges = np.zeros(image.shape[:2], np.uint8)
    for c in range(3):
        edges |= cv2.Canny(np.ascontiguousarray(image[:, :, c]), 40, 100)
    walls = cv2.dilate(edges, np.ones((3, 3), np.uint8))
    count, _, stats, _ = cv2.connectedComponentsWithStats((walls == 0).astype(np.uint8), connectivity=4)
    found: list[Box] = []
    for x, y, w, h, area in stats[1:count].tolist():
        box = (float(x), float(y), float(w), float(h))
        if w < 48 or h < 32 or w * h > 0.2 * walls.size or area < 0.6 * w * h:
            continue
        inside = [p for p in lines if share((p.x, p.y, p.w, p.h), box) > 0.9]
        if not inside or len(inside) > 5:
            continue
        top, bottom = min(p.y for p in inside), max(p.y + p.h for p in inside)
        if h < 2.2 * median(p.h for p in inside) or abs((top + bottom) / 2 - y - h / 2) > 0.15 * h:
            continue
        if all(abs(p.x + p.w / 2 - x - w / 2) < 0.1 * w for p in inside) and not any(share(box, b) > 0.7 for b in found):
            found.append(box)
    return len(found)


# --- All of it -------------------------------------------------------------------------------------------------


def find_states(image: np.ndarray, lines: list[Line], code: set[int]) -> list[State]:
    """The states on one keyframe. `lines` as the OCR gave them, `code` the ids of those that are code."""
    out = find_checkboxes(image, lines)
    for box in find_selections(image):
        if re.search(r"\w\w", text := text_in(box, lines)):
            out.append(State("selected", text, box))
    return out + find_highlights(image, lines, code)


def join_states(per_keyframe: list[tuple[int, list[State]]]) -> list[State]:
    """Lists each state once, with all the keyframes that show it."""
    known: dict[tuple, State] = {}
    for keyframe, found in per_keyframe:
        seen: dict[tuple, int] = {}
        for s in found:
            key = s.state, s.label, s.column
            seen[key] = seen.get(key, 0) + 1  # two rows of a table can have the same name
            first = known.setdefault((*key, seen[key]), s)
            first.keyframes.append(keyframe)
    return list(known.values())
