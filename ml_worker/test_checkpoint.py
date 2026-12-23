"""python -m unittest discover -s ml_worker"""

import tempfile
import unittest
from pathlib import Path

import numpy as np

from checkpoint import Checkpoint


class Resume(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.folder = Path(self.dir.name) / "checkpoint"
        self.asked: list[str] = []

    def work(self, some):
        self.asked += some
        return [[(i, np.float32(0.5), "Straße □")] for i in some]

    def stopping_work(self, after):
        def work(some):
            if len(self.asked) >= after:
                raise KeyboardInterrupt
            return self.work(some)
        return work

    def test_goes_on_after_a_stop_with_the_same_result(self):
        items = [str(i) for i in range(10)]
        with self.assertRaises(KeyboardInterrupt):
            Checkpoint(self.folder, "a").each("lines", items, self.stopping_work(6), 3)
        self.assertEqual(self.asked, items[:6])
        steps = Checkpoint(self.folder, "a")
        self.assertTrue(steps.resumed)
        resumed = steps.each("lines", items, self.work, 3)
        self.assertEqual(self.asked, items)  # each only once
        whole = Checkpoint(self.folder.with_name("other"), "a").each("lines", items, self.work, 4)
        self.assertEqual(resumed, whole)
        self.assertEqual(list(resumed), items)
        self.assertEqual(resumed["3"], [["3", 0.5, "Straße □"]])

    def test_a_torn_last_line_is_made_again(self):
        Checkpoint(self.folder, "a").each("lines", ["1", "2"], self.work, 1)
        file = self.folder / "lines.jsonl"
        file.write_bytes(file.read_bytes()[:-5])
        got = Checkpoint(self.folder, "a").each("lines", ["1", "2", "3"], self.work, 1)
        self.assertEqual(self.asked, ["1", "2", "2", "3"])
        self.assertEqual(list(got), ["1", "2", "3"])
        self.assertEqual(Checkpoint(self.folder, "a").each("lines", ["1", "2", "3"], self.work, 1), got)
        self.assertEqual(len(self.asked), 4)

    def test_another_key_starts_again(self):
        Checkpoint(self.folder, "a").each("lines", ["1"], self.work, 1)
        steps = Checkpoint(self.folder, "b")
        self.assertFalse(steps.resumed)
        steps.each("lines", ["1"], self.work, 1)
        self.assertEqual(self.asked, ["1", "1"])

    def test_a_whole_step_runs_once_and_a_failed_one_again(self):
        def fail():
            raise RuntimeError
        with self.assertRaises(RuntimeError):
            Checkpoint(self.folder, "a").whole("sound", fail)
        self.assertEqual(Checkpoint(self.folder, "a").whole("sound", lambda: {"words": [("a", 1)]}), {"words": [["a", 1]]})
        self.assertEqual(Checkpoint(self.folder, "a").whole("sound", fail), {"words": [["a", 1]]})

    def test_remove(self):
        steps = Checkpoint(self.folder, "a")
        steps.remove()
        self.assertFalse(self.folder.exists())


if __name__ == "__main__":
    unittest.main()
