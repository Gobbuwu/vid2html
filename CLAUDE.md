# vid2html Workspace Instructions

## Project Constitution (Non-Negotiable)
@.specify/memory/constitution.md

## Spec-Driven Workflow
- Active spec: `specs/001-video-to-html-v1/spec.md`
- Active plan: `specs/001-video-to-html-v1/plan.md`
- Active tasks: `specs/001-video-to-html-v1/tasks.md`
- Never implement code that violates `constitution.md` or skips ahead of the requested phase/task IDs.
- After completing each task, check it off (`[x]`) in `specs/001-video-to-html-v1/tasks.md` and run its build/test verification command before reporting done.

## Automated Git Commits
- At the end of every completed phase (once all phase tasks are checked off and builds/tests pass), automatically run `git add -A` and `git commit` with a clear conventional commit message (e.g., `feat(phase-0): scaffold repo, vendor seek2mp4, and add security harness`).
- Never run `git push` unless explicitly asked.
- Never commit secrets, `.env` files, `node_modules/`, Python virtual environments, or large video test files.

## Hard Guardrails
- Target machine: Windows 11, Lenovo 16ACH6H (AMD Radeon iGPU + NVIDIA RTX 3060 Laptop 6 GB VRAM, 40 GB RAM).
- Zero LLM-generated JavaScript in compiled HTML outputs.
- Zero base64 image inlining in `index.html`.
- Keep `vendor/seek2mp4/` pinned to Electron 45.0.0; preserve its Apache-2.0 `LICENSE` and `NOTICE`.
