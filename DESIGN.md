# Design notes

vid2html turns a video into one HTML page that an AI can read instead of the video. The page holds what was said, what was on the screen, and when. This is a short account of the choices that shaped v1.0.0. The full specification and the log of each step are in [`specs/001-video-to-html-v1/`](specs/001-video-to-html-v1/).

## The pipeline

| Stage | What it does | Runs in |
|---|---|---|
| 1. Ingest | Decodes the video on the GPU, measures motion, finds shots, sorts them into "screen" and "camera", picks keyframes | C++ addon (D3D11, NVDEC, optical flow) |
| 2. Read | Speech to text, text on the screen, tables, ticked boxes, selected items, finished boards | Python process |
| 3. Write | Merges repeated text, writes the page, checks it against the security rules | Node.js, optionally a local vision model |
| 4. Check | Renders the page, compares its text with what was read, and its look with the video | Electron 45, offscreen, plus an HLSL shader |

## Fitting into 6 GB of graphics memory

The target is a laptop with an RTX 3060 and 6 GB. The models and the renderer do not fit side by side, so **no two stages share the card**:

- Stage 1 releases its decoder, flow and D3D11 objects before Stage 2 starts. The addon reports the references that are left, and tests require zero.
- Stage 2 is a process of its own that ends after each video. Ending a process is the one way to get all of its memory back for certain. Inside it, the models are loaded one after the other.
- A vision model on the same computer must be off during Stages 1 and 2. `compile` stops with a message if it is running.
- Every stage is pinned to the same NVIDIA adapter by its LUID, so nothing lands on the integrated graphics of a hybrid laptop. This was tested with the NVIDIA card only; the check with an active AMD iGPU is still open (T0.3).

The price is time: models are loaded again for each video, and nothing overlaps. In return, the ten-clip benchmark peaked at 2.2 GB for the whole card. The 4.5-hour video filled the card while text was being read, and still finished without an out-of-memory error.

## From 873k to 678k tokens for a 4.5-hour video

The stress test was a 4:32-hour video essay with 3,584 shots and 5,126 keyframes. Its first page had 873,452 tokens, and 56% of them were markup. The last one has 678,140 (**-22%**), with 45% markup.

- **One section for a row of camera shots, none for empty ones.** 3,584 sections became 2,044.
- **Only the markup HTML needs.** End tags and quotes that a parser adds by itself are left out. The parsed page is the same ([`compact.ts`](src/synthesis/compact.ts)).
- **Fewer false states.** Table cells and buttons had been listed as "selected" 513 times; now it is 2.
- **Cleaner reading.** Tables are read row by row, and keyframes in the middle of a fade, which mixed two screens, are no longer taken.

All counts are estimates by [`tokens.ts`](src/synthesis/tokens.ts). With the tokenizer of Whisper the saving is 17%. Pages with little markup gain less: five shorter videos got 20% smaller, the ten coding clips 7%.

Two notes. The first run stopped after Stage 2, because two keyframes were out of order, and a fixed time limit was too short to check a page of this size. Both are fixed, but the pages were built from saved results: the whole 4.5 hours were not run again in one go. And 678k tokens is still more than many models can read at once, so a video of that length has to be read in parts.

## Decisions with a cost

- **Meaning before looks.** The page is flowing text, not a copy of the layout. That keeps it small, but which box belongs to which heading in a diagram is lost. It is the largest group of lost points in the [benchmark](eval/README.md). The likeness to the video (SSIM) is therefore reported and not required.
- **Each line once.** Text that stays on the screen or comes back is written where it first appears. For a 24-minute coding video this cut the text by a factor of 5.7. Scrolled code with repeated lines can end up merged wrongly.
- **The vision model is optional.** With a model the early pages scored 59 of 70 instead of 54, for 20% more tokens. Reading ticked boxes and selections from the pixels reached the same 59 without a model. By default, a model only gets camera shots and diagrams, if one is running.
- **No scripts from a model.** A model may only arrange text that was already read. The page has one fixed script, [`seek-runtime.js`](src/runtime/seek-runtime.js), and a validator refuses any other script, inline handler or embedded image.

## What was cut

- **Accessibility checker** (lists on-screen text that nobody says aloud). It failed its own test. On eight videos it found 25 of 28 marked texts, but only a third of its flags were right. A plain text reader on one frame every three seconds did at least as well, so vid2html's analysis added nothing.
- **Look-up tool** (a model asks for parts of a video instead of reading a page). It did not fail: over three tests it answered 134 of 180 questions, against 116 with 64 still frames. It is a different product that does not need vid2html, and we judged that existing tools already cover the need.
- **A required likeness of 0.88 SSIM.** Only 3 of 21 screen shots reached it, with or without a model. Getting there would have meant copying the layout, at the cost of tokens.

## Known limits

- **Camera footage.** Without a vision model, camera shots become pictures without a description. The sorting also makes mistakes: in a sample of 48 "screen" shots of the 4.5-hour video, about 10 were really camera footage.
- **Diagrams.** Words are kept; grouping, arrows and colors are not.
- **Quick changes.** What happens between two keyframes is missed, and times can be off by up to about 2 seconds.
- **Reading errors.** "AI" is often read as "Al", animated letters turn into garbage, and handwriting is kept as a picture only on a board that fills the frame.
- **Hardware.** Windows and an NVIDIA card only. 10-bit video is refused.
- **Evidence.** The question benchmark has one source video and 70 questions.
