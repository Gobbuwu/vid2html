import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { WORKER_DIR, WORKER_PYTHON } from '../../src/ir/stage2.js';

// The tests of the worker's own Python code. They need no model and no GPU, only the installed worker.
describe.skipIf(!fs.existsSync(WORKER_PYTHON))('ml_worker', () => {
  it('passes its Python tests', () => {
    const run = spawnSync(WORKER_PYTHON, ['-X', 'utf8', '-m', 'unittest', 'discover', '-s', WORKER_DIR], { cwd: WORKER_DIR, encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).toMatch(/^Ran [1-9]\d* tests/m);
  }, 60_000);
});

describe('ml_worker/requirements.txt', () => {
  it('pins each package', () => {
    const packages = fs.readFileSync(path.join(WORKER_DIR, 'requirements.txt'), 'utf8').split(/\r?\n/).filter((l) => l && !/^(#|--)/.test(l));
    expect(packages.length).toBeGreaterThan(10);
    expect(packages.filter((l) => !/^[\w.[\]-]+==[\w.+]+$/.test(l))).toEqual([]);
    expect(packages.filter((l) => /^onnxruntime==/.test(l))).toEqual([]); // it would replace the files of onnxruntime-gpu
  });
});
