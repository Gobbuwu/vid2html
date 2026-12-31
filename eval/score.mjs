// Adds up the points in questions.json and lists what the release run lost.
//   node eval/score.mjs
import fs from 'node:fs';

const questions = JSON.parse(fs.readFileSync(new URL('./questions.json', import.meta.url), 'utf8'));
const sum = (list, run) => list.reduce((n, q) => n + q.runs[run].points, 0);

for (const run of Object.keys(questions[0].runs)) {
  const points = sum(questions, run);
  console.log(`${run.padEnd(17)} ${points} of ${questions.length} (${Math.round((100 * points) / questions.length)}%)`);
}

const run = 'states-no-model';
console.log(`\n${run}, by kind of question`);
for (const kind of new Set(questions.map((q) => q.kind))) {
  const some = questions.filter((q) => q.kind === kind);
  console.log(`  ${kind.padEnd(10)} ${sum(some, run)} of ${some.length}`);
}

const lost = questions.filter((q) => q.runs[run].points < 1);
console.log(`\n${run}, lost ${questions.length - sum(questions, run)} points on ${lost.length} questions`);
for (const q of lost) console.log(`  ${q.id}  -${1 - q.runs[run].points}  ${q.lost.group.padEnd(8)} ${q.lost.reason}`);
