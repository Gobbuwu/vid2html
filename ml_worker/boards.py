"""Finds shots in which someone writes on a board while the camera sees both, and the pictures of the finished board.

Stage 1 lists a camera picture inside a 2D shot as an inset. A presenter in the corner is a small one. If it covers
nearly the whole picture for long, the writing is in the same picture as the person: the OCR cannot read it, so the
page needs a picture. The rules look at pixels only, so the same video gives the same pictures.
"""

from __future__ import annotations

import re
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass

import cv2
import numpy as np

Box = tuple[float, float, float, float]  # x, y, width, height
Span = tuple[float, float]  # seconds

WHOLE = 0.7  # share of the picture that an inset covers if person and board are one camera picture
PART = 0.2  # ... and later on, while the person stands still
LONG = 20.0  # seconds that WHOLE has to last; a full-screen camera clip in a slide show is shorter
GAP = 20.0  # seconds without an inset that do not end the board; Stage 1 looks at windows of 5 seconds

WIDTH = 960  # strokes are looked for in a picture of this width
STROKE = 15  # a stroke is thinner than this
CONTRAST = 40
MIN_INK = 0.005  # share of the picture that strokes cover; less is a word or two, or the outline of the person
WIPED = 0.25  # share of the strokes that go away for good when a board is wiped, or the camera moves
SAME = 0.9  # ... and that two pictures have in common if one of them is enough


def spans(insets: list[dict], width: int, height: int) -> list[Span]:
    """When a 2D shot shows a board with a person in front of it. `insets` are those of the shot in telemetry.json."""
    share = lambda i: i["box"]["width"] * i["box"]["height"] / (width * height)
    out: list[list[float]] = []
    whole: list[float] = []  # seconds of WHOLE in each of `out`
    for i in sorted((i for i in insets if share(i) >= PART), key=lambda i: i["start"]):
        if not out or i["start"] - out[-1][1] > GAP:
            out.append([i["start"], i["end"]])
            whole.append(0.0)
        out[-1][1] = max(out[-1][1], i["end"])
        whole[-1] += i["end"] - i["start"] if share(i) >= WHOLE else 0.0
    return [(start, end) for (start, end), seconds in zip(out, whole) if seconds >= LONG]


def is_print(text: str, confidence: float) -> bool:
    """A line that the OCR read without doubt, such as a printed name. Of handwriting it is unsure, or sees odd signs."""
    return confidence >= 0.97 and re.fullmatch(r"[^\W\d_]{2,}(?:[ .,:'’&-]+[^\W\d_]+)*[.]?", text) is not None


def printed(pictures: list[list[tuple[str, float]]]) -> list[set[int]]:
    """
    Which lines of each picture of a board stay text: printed ones, and the few words of the handwriting that were read
    without doubt. Each once, where it is first seen. Of a word that the person covers in part ("GENA" for "GENAI"),
    the OCR is also sure, so a line goes if a longer or shorter form of it was read more often.
    """
    letters = lambda text: "".join(c for c in text.casefold() if c.isalnum())
    count = Counter(key for lines in pictures for key in {letters(text) for text, _ in lines})
    is_part = lambda key: any(len(o) > 2 and n > count[key] and o != key and (key in o or o in key) for o, n in count.items())
    known: set[str] = set()
    out: list[set[int]] = []
    for lines in pictures:
        out.append(set())
        for i, (text, confidence) in enumerate(lines):
            key = letters(text)
            if key not in known and is_print(text, confidence) and not is_part(key):
                known.add(key)
                out[-1].add(i)
    return out


def strokes(image: np.ndarray) -> np.ndarray:
    """1 where something thin is lighter or darker than what is around it. `image` is RGB."""
    height = round(image.shape[0] * WIDTH / image.shape[1])
    small = cv2.resize(image, (WIDTH, height), interpolation=cv2.INTER_AREA)
    kernel = np.ones((STROKE, STROKE), np.uint8)
    light = cv2.morphologyEx(small.max(axis=2), cv2.MORPH_TOPHAT, kernel)  # colored pens on black
    dark = cv2.morphologyEx(small.min(axis=2), cv2.MORPH_BLACKHAT, kernel)  # colored pens on white
    return ((light > CONTRAST) | (dark > CONTRAST)).astype(np.uint8)


def near(mask: np.ndarray) -> np.ndarray:
    return cv2.dilate(mask, np.ones((5, 5), np.uint8))


@dataclass
class Board:
    first: int  # the first picture that shows this writing
    best: int  # the one that shows it finished


def finished(count: int, picture: Callable[[int], np.ndarray]) -> list[Board]:
    """The boards on `count` pictures in the order of time: one for each time that the writing was wiped, and the last."""
    if count == 0:
        return []
    seen = [strokes(picture(i)) for i in range(count)]
    # The person moves and the writing does not.
    around = [near(s) for s in seen]
    ink = [s & (around[i - 1] if i > 0 else 0 * s) | s & (around[i + 1] if i + 1 < count else 0 * s) for i, s in enumerate(seen)]
    del seen, around
    amount = [int(m.sum()) for m in ink]
    least = MIN_INK * ink[0].size

    later = np.zeros_like(ink[0])
    ends = {count - 1}
    for i in range(count - 1, -1, -1):
        gone = int((ink[i] & (1 - near(later))).sum())
        if i < count - 1 and gone >= max(least, WIPED * amount[i]):
            ends.add(i)
        later |= ink[i]

    out: list[Board] = []
    first = 0
    for end in sorted(ends):
        most = max(amount[first:end + 1])
        if most >= least:
            # The last one, unless the person hides a part of it there.
            best = max(i for i in range(first, end + 1) if amount[i] >= SAME * most)
            out.append(Board(first, best))
        first = end + 1
    # While a board is being wiped, a picture can show a part of what the one before shows.
    kept: list[Board] = []
    for b in out:
        if kept and int((ink[b.best] & near(ink[kept[-1].best])).sum()) >= SAME * amount[b.best]:
            continue
        kept.append(b)
    return kept
