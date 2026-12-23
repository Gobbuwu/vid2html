"""python -m unittest discover -s ml_worker"""

import random
import unittest
from difflib import SequenceMatcher

from merge import DocLine, Frame, Line, best_reading, find_match, indents, is_code, join_rows, lifetime, merge

W, H, PITCH, TOP = 12, 24, 32, 100  # a character, a line, the line pitch, the first line on the screen
CODE = [
    "import { db } from './db'", "", "type Role = 'viewer' | 'editor' | 'admin'", "", "export async function getBoard(userId: string, boardId: string) {",
    "  const board = await db.query.boards.findFirst({ where: eq(boards.id, boardId) })", "  if (!board) throw new ApiError(404, 'Board not found.')", "",
    "  const member = await db.query.members.findFirst({", "    where: and(", "      eq(members.boardId, boardId),", "      eq(members.userId, userId),", "    ),", "  })",
    "  if (!member) {", "    throw new ApiError(403, 'You do not have access.')", "  }", "", "  return {", "    board,", "    role: member.role,", "  }", "}", "",
    "export async function updateTask(taskId: string, input: unknown) {", "  const access = await getTaskAccess(taskId)", "  if (access.role === 'viewer') {",
    "    throw new ApiError(403, 'Read-only members cannot update tasks.')", "  }", "  const body = objectValue(input)", "  return {", "    ...body,", "  }", "}",
]


def screen(source, first, count=14, left=300, top=TOP, size=1.0):
    """The lines of `source` that an editor scrolled to line `first` shows."""
    out = []
    for i, text in enumerate(source[first:first + count]):
        if text.strip():
            x = left + (len(text) - len(text.lstrip())) * W * size
            out.append(Line(text.strip(), x, top + i * PITCH * size, len(text.strip()) * W * size, H * size))
    return out


def frame(n, *parts, hidden=()):
    return Frame(n, float(n), [Line(p.text, p.x, p.y, p.w, p.h, p.confidence, p.cut) for part in parts for p in part], list(hidden))


def texts(doc):
    return [best_reading(d)[0] for d in doc.lines]


def written(source):
    return [t.strip() for t in source if t.strip()]


class Merge(unittest.TestCase):
    def test_scrolled_code_is_listed_once_in_order(self):
        docs = merge([frame(n, screen(CODE, at)) for n, at in enumerate([0, 5, 12, 20, 9, 0])])
        self.assertEqual([texts(d) for d in docs], [written(CODE)])
        self.assertEqual([round(v.y) for v in docs[0].views], [0, -160, -384, -640, -288, 0])
        self.assertTrue(is_code(docs[0]))
        self.assertEqual(indents(docs[0]), [len(t) - len(t.lstrip()) for t in CODE if t.strip()])
        self.assertTrue(all(lifetime(docs[0], d) == (None, None) for d in docs[0].lines))

    def test_starts_in_the_middle_and_scrolls_up(self):
        self.assertEqual([texts(d) for d in merge([frame(n, screen(CODE, at)) for n, at in enumerate([18, 9, 2, 0])])], [written(CODE[:32])])

    def test_joins_two_parts_when_the_middle_appears(self):
        docs = merge([frame(0, screen(CODE, 0, 13)), frame(1, screen(CODE, 21, 13)), frame(2, screen(CODE, 8, 18))])
        self.assertEqual([texts(d) for d in docs], [written(CODE)])
        self.assertEqual([v.keyframe for v in docs[0].views], [0, 1, 2])

    def test_menus_and_sticky_lines_do_not_get_into_the_code(self):
        menu = [Line("File Edit Selection View", 20, 10, 300, 20), Line("auth.ts", 300, 60, 84, 20)]
        sticky = [Line("export async function getBoard(userId: string, boardId: string) {", 300, TOP - PITCH, 65 * W, H)]
        docs = merge([frame(0, menu, screen(CODE, 4)), frame(1, menu, sticky, screen(CODE, 9)), frame(2, menu, sticky, screen(CODE, 12)), frame(3, menu, screen(CODE, 20))])
        self.assertEqual([texts(d) for d in docs if not d.fixed], [written(CODE[4:])])
        self.assertEqual([texts(d) for d in docs if d.fixed], [["File Edit Selection View", "auth.ts"]])

    def test_panes_scroll_apart(self):
        files = [f"component-{i}.tsx" for i in range(30)]
        docs = merge([frame(n, screen(files, a, left=20), screen(CODE, b)) for n, (a, b) in enumerate([(0, 0), (8, 0), (8, 7), (16, 15)])])
        self.assertEqual(sorted(map(tuple, map(texts, docs))), sorted([tuple(written(CODE[:29])), tuple(files)]))

    def test_an_editor_with_a_side_bar_opens_another_file(self):
        """The side bar ends 25 pixels before the code, as in VS Code, and its rows stand at other heights."""
        page = [
            "function TaskDrawer({ task, onClose }) {", "  const [saving, setSaving] = useState(false)", "  return (", "    <aside className='task-drawer'>", "      <header>",
            "        <span>{priorityLabels[task.priority]}</span>", "        {task.permissions.delete && (", "          <button onClick={removeTask} disabled={saving}>", "            Delete task",
            "          </button>", "        )}", "      </header>", "    </aside>", "  )", "}"]
        results = ["> PERMISSION:", "34 results in 6 files", "route.ts src", "// PERMISSION:", "board-app.tsx src", "auth.ts src", "// PERMISSION:", "// PERMISSION:", "board-data.ts src", "task-mutations.ts src"]

        def side(first):
            return [Line(t, 60, 90 + i * 31, 215, 20) for i, t in enumerate(results[first:])]

        def around(tab):
            return [Line("File Edit Selection View", 36, 7, 296, 20), Line("my-project", 655, 8, 200, 18), Line("Update", 1639, 6, 60, 20), Line(tab, 334, 30, 120, 20),
                    Line("master*", 9, 560, 117, 24), Line("Somebody (1 day ago)", 1078, 562, 200, 21), Line("Prettier", 1789, 562, 90, 18)]

        docs = merge([
            frame(0, around("board.ts"), side(0), screen(CODE, 0)), frame(1, around("board.ts"), side(0), screen(CODE, 9)),
            frame(2, around("drawer.tsx"), side(0), screen(page, 0)), frame(3, around("drawer.tsx"), side(0), screen(page, 1)), frame(4, around("board.ts"), side(0), screen(CODE, 14))])
        code = [texts(d) for d in docs if is_code(d)]
        self.assertEqual(code, [written(CODE[:28]), written(page)])
        self.assertIn(results, [texts(d) for d in docs])
        self.assertEqual(sum(t.startswith("Somebody") for d in docs for t in texts(d)), 1)
        self.assertEqual(sum(len(d.lines) for d in docs), len(code[0]) + len(code[1]) + len(results) + 8)

    def test_whiteboard_pans_and_zooms(self):
        board = [("Code", 500, 100), ("Service Layer", 300, 250), ("Database Integration", 600, 250), ("Source of Truth", 900, 250), ("Storage", 1900, 100), ("JSON", 1800, 250), ("RBAC", 400, 420), ("ABAC", 700, 420)]

        def look(dx, dy, s):
            out = [Line(t, x * s + dx, y * s + dy, len(t) * 16 * s, 30 * s) for t, x, y in board]
            return [p for p in out if 0 <= p.x and p.x + p.w <= 1920]

        docs = merge([frame(0, look(0, 0, 1)), frame(1, look(-250, 40, 1)), frame(2, look(-900, 0, 1)), frame(3, look(30, 60, 0.7))])
        self.assertEqual([sorted(texts(d)) for d in docs], [sorted(t for t, _, _ in board)])
        self.assertAlmostEqual(docs[0].views[3].scale, 0.7, places=2)

    def test_a_covered_end_is_filled_in_from_another_keyframe(self):
        presenter = (700, 300, 500, 400)

        def covered(first):
            lines = screen(CODE, first)
            for p in lines:
                if p.x + p.w > 700 and 300 < p.cy < 700:
                    n = max(1, int((700 - p.x) // W))
                    p.text, p.w, p.cut = p.text[:n].strip(), n * W, True
                    p.key = Line(p.text, 0, 0, 1, 1).key
            return lines

        docs = merge([frame(0, covered(0), hidden=[presenter]), frame(1, covered(6), hidden=[presenter])])
        self.assertEqual(len(docs), 1)
        got = dict((best_reading(d)[0], best_reading(d)[2]) for d in docs[0].lines)
        self.assertIs(got["const member = await db.query.members.findFirst({"], False)  # covered only in the first
        self.assertTrue(any(cut for cut in got.values()))  # covered in both

    def test_an_edit_has_times(self):
        after = [*CODE[:14]]
        after[6] = "  if (!board) return null"
        docs = merge([frame(0, screen(CODE, 0)), frame(1, screen(CODE, 0)), frame(2, screen(after, 0)), frame(3, screen(after, 0))])
        self.assertEqual(len(docs), 1)
        times = {best_reading(d)[0]: lifetime(docs[0], d) for d in docs[0].lines}
        self.assertEqual(times["if (!board) throw new ApiError(404, 'Board not found.')"], (None, 2.0))
        self.assertEqual(times["if (!board) return null"], (2.0, None))
        self.assertEqual(sum(t != (None, None) for t in times.values()), 2)

    def test_inserted_lines_move_the_rest_down(self):
        after = [*CODE[:9], "    with: { user: true },", "    limit: 1,", *CODE[9:]]
        docs = merge([frame(0, screen(CODE, 0, 20)), frame(1, screen(after, 0, 20)), frame(2, screen(after, 12, 20))])
        self.assertEqual([texts(d) for d in docs], [written(after[:32])])

    def test_lines_removed_and_added_in_a_text_that_repeats(self):
        roles = ["admin", "author", "editor", "viewer"]
        rights = ["'project:create',", "'project:read',", "'document:read',", "'document:update',"]
        before = ["const permissionsByRole = {"] + [t for r in roles for t in (f"  {r}: [", *(f"    {x}" for x in rights), "  ],")] + ["}"]
        edited = [t for i, t in enumerate(before) if i not in (2, 3)]
        edited.insert(9, "    'document:delete',")
        undone = [t for t in edited if "delete" not in t]
        docs = merge([frame(0, screen(before, 0, 20)), frame(1, screen(edited, 0, 20)), frame(2, screen(undone, 1, 20)), frame(3, screen(undone, 4, 20))])
        self.assertEqual(len(docs), 1)
        times = [(best_reading(d)[0], lifetime(docs[0], d)) for d in docs[0].lines]
        self.assertEqual([t for t, (_, end) in times if end is None], written(undone))
        self.assertEqual([t for t, v in times if v[1] is not None], ["'project:create',", "'project:read',", "'document:delete',"])

    def test_a_file_that_is_edited_for_long_stays_in_order(self):
        """Forty times somebody scrolls and changes lines. What is left has to be the last version of the file."""
        for seed in range(6):
            rng = random.Random(seed)
            word = lambda: "".join(rng.choice("abcdefghiklmnoprstuvw") for _ in range(7))
            source = [t for f in range(5) for t in [f"function {word()}(builder) {{", *(f"  {word()}({word()})" if k % 3 else "  return null" for k in range(12)), "}", ""]]
            show, at, frames = 22, 0, []
            for first in range(0, len(source) - show + 10, 10):
                frames.append(frame(len(frames), screen(source, first, show)))
            for _ in range(40):
                at = max(0, min(len(source) - show, at + rng.randrange(-12, 13)))
                frames.append(frame(len(frames), screen(source, at, show)))
                i, what = at + rng.randrange(4, show - 6), rng.random()
                if what < 0.5:
                    source[i:i] = [f"    {word()}({word()})" for _ in range(rng.randrange(1, 5))]
                elif what < 0.8:
                    del source[i:i + rng.randrange(1, 4)]
                else:
                    source[i] = f"  {word()} = {word()}()"
                frames.append(frame(len(frames), screen(source, at, show)))
            doc = max(merge(frames), key=lambda d: len(d.lines))
            left = [best_reading(d)[0] for d in doc.lines if lifetime(doc, d)[1] is None]
            self.assertGreaterEqual(SequenceMatcher(None, left, written(source), False).ratio(), 0.95, f"seed {seed}")

    def test_a_tool_bar_next_to_a_whiteboard_is_listed_once(self):
        board = [("Code", 500, 150), ("Service Layer", 300, 350), ("Database Integration", 600, 350), ("Source of Truth", 1000, 350), ("Adhoc", 300, 520), ("RBAC", 600, 520), ("ABAC", 1000, 520)]
        tools = [Line(t, x, y, len(t) * 10, 16) for t, x, y in (("Upgrade", 1728, 20), ("Stroke", 30, 119), ("Background", 30, 177), ("Edges", 30, 422), ("A", 76, 512))]
        places = [(0, 0, 1), (120, 60, 1), (-60, 90, 0.8), (200, 30, 1.2), (60, 140, 0.7), (150, 10, 1.1)]
        docs = merge([frame(n, tools, [Line(t, x * s + dx, y * s + dy, len(t) * 16 * s, 30 * s) for t, x, y in board]) for n, (dx, dy, s) in enumerate(places)])
        self.assertEqual([(d.fixed, sorted(texts(d))) for d in docs], [(False, sorted(t for t, _, _ in board)), (True, sorted(p.text for p in tools))])

    def test_typing_keeps_the_last_text(self):
        lines = screen(CODE, 0)
        typed = [Line(t, 300, TOP + 14 * PITCH, len(t) * W, H) for t in ("const total", "const total = a + b", "const total = a + b * rate")]
        docs = merge([frame(n, lines, [t]) for n, t in enumerate(typed)])
        self.assertEqual([t for d in docs for t in texts(d) if "total" in t], ["const total = a + b * rate"])

    def test_different_texts_stay_apart(self):
        other = ["# Shopping", "milk and bread", "a dozen of eggs", "return }", "coffee beans", "olive oil", "two lemons", "dark chocolate", "rice"]
        docs = merge([frame(0, screen(CODE, 0)), frame(1, screen(other, 0)), frame(2, screen(CODE, 4))])
        self.assertEqual([texts(d) for d in docs], [written(CODE[:18]), other])

    def test_a_misread_character_does_not_double_a_line(self):
        wrong = [t.replace("boardId", "board1d").replace("0", "O") for t in CODE]
        misread = [Line(p.text, p.x, p.y, p.w, p.h, 0.9) for p in screen(wrong, 3)]
        docs = merge([frame(0, screen(CODE, 0)), frame(1, misread), frame(2, screen(CODE, 3)), frame(3, screen(CODE, 0))])
        self.assertEqual([texts(d) for d in docs], [written(CODE[:17])])

    def test_equal_input_gives_equal_output(self):
        rng = random.Random(1)
        ats = [rng.randrange(20) for _ in range(12)]
        run = lambda: [(texts(d), [(v.keyframe, v.x, v.y) for v in d.views]) for d in merge([frame(n, screen(CODE, a)) for n, a in enumerate(ats)])]
        self.assertEqual(run(), run())

    def test_nothing(self):
        self.assertEqual(merge([]), [])
        self.assertEqual(merge([Frame(0, 0.0, [])]), [])


class Parts(unittest.TestCase):
    def test_join_rows(self):
        joined = join_rows([Line("const a", 10, 10, 84, 24), Line("= 1", 106, 11, 36, 24), Line("sidebar", 400, 10, 84, 24), Line("next", 10, 42, 48, 24)])
        self.assertEqual([p.text for p in joined], ["const a = 1", "sidebar", "next"])

    def test_best_reading(self):
        def best(*readings):
            return best_reading(DocLine(0, 0, 1, 1, "", [Line(t, 0, 0, 1, 1, c, cut) for t, c, cut in readings]))

        self.assertEqual(best(("(a && b) {", 0.99, False), ("if (a && b) {", 0.98, True))[0::2], ("if (a && b) {", False))  # the first word was missed
        self.assertEqual(best(('f(403,I"No")', 0.999, False), ('f(403, "No")', 0.98, True), ('f(403, "No")', 0.99, False))[0], 'f(403, "No")')  # the pointer was in it
        self.assertEqual(best(("onChange={event", 0.99, True), ("onChange={event => set", 0.9, True))[0::2], ("onChange={event => set", True))

    def test_a_single_common_word_is_no_match(self):
        docs = merge([frame(0, screen(CODE, 0))])
        self.assertIsNone(find_match([Line("})", 5, 5, 24, 24), Line("Quarterly report", 5, 50, 200, 24)], docs[0]))


if __name__ == "__main__":
    unittest.main()
