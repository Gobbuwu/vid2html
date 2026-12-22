# vid2html Workspace Rules

## Project Constitution (Non-Negotiable)
@[Constitution](.specify/memory/constitution.md)

## Spec-Driven Workflow
- Active spec: `@specs/001-video-to-html-v1/spec.md`
- Active plan: `@specs/001-video-to-html-v1/plan.md`
- Active tasks: `@specs/001-video-to-html-v1/tasks.md`
- NEVER implement code that violates `constitution.md` or skips ahead of the requested task IDs.
- After completing each task, check it off (`[x]`) in `specs/001-video-to-html-v1/tasks.md` and run its verification command before reporting done.

## Automated Git Commits
- At the end of every completed phase (once all phase tasks are checked off and tests/builds pass), automatically stage and commit all changes using a clear conventional commit message (e.g., `git add -A && git commit -m "feat(phase-0): scaffold repo, vendor seek2mp4, and add security harness"`).
- Do NOT run `git push` unless the user explicitly asks to push.
- Never commit secrets, `.env` files, `node_modules/`, Python venvs, or large video test files.

## Hard Guardrails
- Target machine: Windows 11, Lenovo 16ACH6H (AMD Radeon iGPU + NVIDIA RTX 3060 Laptop 6 GB VRAM, 40 GB RAM).
- Zero LLM-generated JavaScript in compiled HTML outputs.
- Zero base64 image inlining in `index.html`.
- Keep `vendor/seek2mp4/` pinned to Electron 45.0.0; preserve its Apache-2.0 `LICENSE` and `NOTICE`.
