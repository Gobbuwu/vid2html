"""Keeps the results of the slow steps of run.py on disk, so that a run that was stopped goes on where it was."""

from __future__ import annotations

import json
import os
import shutil
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any


def _plain(value: Any) -> Any:
    return value.item()  # a number of NumPy


def _write(file: Path, mode: str, data: bytes) -> None:
    """The data is on the disk when it returns, so a crash of the computer does not lose it."""
    with file.open(mode) as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())


class Checkpoint:
    """
    One folder for one job. `key` stands for everything that the results depend on: results of another key are deleted.
    What is read back is the same as what a run without a stop works with, because both go through JSON.
    """

    def __init__(self, folder: Path, key: str) -> None:
        self.folder = folder
        marker = folder / "key.txt"
        self.resumed = marker.is_file() and marker.read_text("utf-8") == key
        if not self.resumed:
            shutil.rmtree(folder, ignore_errors=True)
            folder.mkdir(parents=True)
            marker.write_text(key, "utf-8")

    def whole(self, name: str, make: Callable[[], Any]) -> Any:
        """The result of a step that cannot be divided."""
        file = self.folder / f"{name}.json"
        if not file.is_file():
            part = file.with_suffix(".tmp")
            _write(part, "wb", json.dumps(make(), ensure_ascii=False, default=_plain).encode("utf-8"))
            part.replace(file)
        return json.loads(file.read_text("utf-8"))

    def each(self, name: str, items: Iterable[str], work: Callable[[list[str]], Iterable[Any]], size: int, log: Callable[[str], None] = lambda _: None) -> dict[str, Any]:
        """The result of `work` for each item. It gets `size` items at a time, and only those without a result yet."""
        items = list(items)
        file = self.folder / f"{name}.jsonl"
        done: dict[str, Any] = {}
        if file.is_file():
            data = file.read_bytes()
            whole = data[:data.rfind(b"\n") + 1]  # the last line is torn if the run was stopped while it wrote
            if len(whole) < len(data):
                with file.open("r+b") as f:
                    f.truncate(len(whole))
            done = dict(json.loads(line) for line in whole.splitlines())
        todo = [i for i in items if i not in done]
        if done and todo:
            log(f"{name}: {len(items) - len(todo)} of {len(items)} are from the run before")
        for at in range(0, len(todo), size):
            some = todo[at:at + size]
            lines = [json.dumps([i, value], ensure_ascii=False, default=_plain) for i, value in zip(some, work(some), strict=True)]
            _write(file, "ab", "".join(f"{line}\n" for line in lines).encode("utf-8"))
            done.update(json.loads(line) for line in lines)
            if at + size < len(todo) and len(todo) > 4 * size:
                log(f"{name}: {len(items) - len(todo) + at + size} of {len(items)}")
        return {i: done[i] for i in items}

    def remove(self) -> None:
        shutil.rmtree(self.folder, ignore_errors=True)
