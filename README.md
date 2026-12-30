# vid2html

[![CI](https://github.com/Gobbuwu/vid2html/actions/workflows/ci.yml/badge.svg)](https://github.com/Gobbuwu/vid2html/actions/workflows/ci.yml)

Turns a video into one HTML page that an AI can read instead of watching. The page holds what was said, the text on the screen, and when each was there. Everything runs on your own Windows PC with an NVIDIA card.

**[Live demo](https://gobbuwu.github.io/vid2html/)**: a [slide talk with code](https://gobbuwu.github.io/vid2html/git-basics/) and a [tutorial with camera, browser and terminal](https://gobbuwu.github.io/vid2html/git-repository/), as vid2html wrote them.

- **Small.** Ten one-minute coding clips cost 2,727 tokens each on average. One picture per second would cost 18 to 58 times as much.
- **Verbatim.** Text on the screen comes from text recognition and is never written by a language model. Code keeps its indentation, and scrolled files are put back together.
- **Timed.** `window.seek(t)` shows the page as it was at any second.
- **Safe to open.** One fixed script; a validator refuses all others, inline handlers and embedded images.

## Install

You need Windows 10 or 11, an NVIDIA card (tested: RTX 3060 Laptop, 6 GB) and about 10 GB of disk space, plus:

| Tool | Get it |
|---|---|
| Node.js 22.12 or newer | `winget install OpenJS.NodeJS.LTS` |
| Python 3.11 | `winget install Python.Python.3.11` |
| Visual Studio 2022 Build Tools | with "Desktop development with C++" and a Windows SDK |
| yt-dlp, for YouTube links only | `winget install yt-dlp.yt-dlp` |

Then, in PowerShell:

```powershell
git clone https://github.com/Gobbuwu/vid2html.git
cd vid2html

# Program, GPU addon and Electron
npm ci
npm run build:native
npm run build
npx install-electron --no

# Speech and text recognition (downloads about 6 GB)
py -3.11 -m venv ml_worker/.venv
ml_worker/.venv/Scripts/python.exe -m pip install --no-deps -r ml_worker/requirements.txt
ml_worker/.venv/Scripts/python.exe ml_worker/models.py
```

`--no-deps` is needed: the list is complete, and without it pip replaces the GPU version of ONNX Runtime with the CPU version.

## Run

```powershell
node dist/cli.js compile talk.mp4 --out out/talk --no-vlm
node dist/cli.js compile "https://www.youtube.com/watch?v=dwbHi8Bdis4" --out out/git-basics --no-vlm
```

The result is a folder. Give `index.html` to an AI, or open it in a browser.

| File | Content |
|---|---|
| `index.html` | The page |
| `assets/` | Pictures of camera shots, icons and finished boards |
| `scene-ir.json` | All data with positions and times |
| `report.json` | Tokens, and how the page compares with the video |

`<folder>.work` keeps intermediate results. If a run stops, the same command goes on from there.

**With a vision model (optional).** Leave out `--no-vlm`, and a local model with an OpenAI-compatible API, such as `llama-server`, describes camera shots and diagrams. Set its address with `--vlm-url`; only this computer and the local network are accepted. `node dist/cli.js --help` lists all options.

## Results

| Test | Result |
|---|---|
| Questions answered from the page alone, 10 clips of one video | **59 of 70 points (84%)** |
| Tokens for those ten one-minute pages | 27,270 (estimate) |
| The 21-minute [demo talk](https://gobbuwu.github.io/vid2html/git-basics/) | 11,175 tokens (estimate), converted in 3.5 minutes with its download |
| Tokens for a 4.5-hour video | 678,140 (estimate), down from 873,452 |
| Highest use of graphics memory in the ten-clip run | 2.2 GB for the whole card |

The questions were asked on 2026-12-23, before the pages were made 7% smaller. The words, states and pictures stayed the same, but the questions were not asked again. [`eval/`](eval/README.md) has every question and answer, and why the 11 points were lost.

## Known limits

- **Camera footage** becomes pictures without a description unless a vision model runs, and is sometimes taken for a screen recording.
- **Diagrams** keep their words, but not grouping, arrows or colors.
- **Quick changes** between two keyframes are missed. Times can be off by up to about 2 seconds.
- **Misread text** happens: "AI" often becomes "Al", and animated letters become garbage.
- **Very long videos** give pages that are too long to read at once for many models.
- Windows and NVIDIA only. No 10-bit video. Not tested with an active AMD iGPU beside the NVIDIA card.

[`DESIGN.md`](DESIGN.md) explains the choices behind this, and what was cut.

## Tests

```powershell
npm test            # compiler, validator, schema, page runtime; no graphics card needed
npm run typecheck
npm run test:gpu    # decoder, comparison and Electron on the NVIDIA card
```

GitHub runs the first two and the Python tests. It has no NVIDIA card, so the GPU tests run only on a developer's computer.

## Licence

[Apache-2.0](LICENSE). [`vendor/seek2mp4`](vendor/seek2mp4) is a changed copy of [seek2mp4](https://github.com/TongDucThanhNam/seek2mp4) by Tong Duc Thanh Nam (Apache-2.0), and `vendor/nv-codec-headers` has its own licence in its files. The demo pages in `docs/` come from videos under CC BY; their folders name the authors. The models are downloaded from their publishers and are not part of this repository.
