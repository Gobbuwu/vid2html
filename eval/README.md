# Benchmark: can an AI answer questions from the page alone?

**59 of 70 points (84%)**, from ten pages that cost 29,174 tokens to read together (estimate). No picture was looked at and no vision model was used to make the pages.

```powershell
node eval/score.mjs
```

adds up the points from [`questions.json`](questions.json), which holds every question, the answer key, the answers and the points.

## How it was done

- **Video:** ten 60-second clips, spread evenly over one 24-minute coding video, [How To Design The Perfect Auth System In The Age of AI](https://www.youtube.com/watch?v=FbXPaIcpvww) by Web Dev Simplified. It mixes a person on camera, a web app, a code editor and a diagram. The clips and pages are not in this repository, because the video is not free to share.
- **Questions:** 7 for each clip, about speech (17), text on the screen (29), structure (14), what is seen but not written (9) and a change on the screen (1). Claude wrote them with their key from the frames and the sound, before opening any page.
- **Answers:** fresh Claude Sonnet agents got the HTML of a page and its questions, without the pictures, the video or the key. Each page was read once.
- **Points:** 1 for an answer that has everything the key asks for, 0.5 for one that has part of it, 0 for a wrong answer or "not in page". Claude graded two versions of each answer side by side, without knowing which version was which.

## Results

| Run (2026-12-23) | Points | Tokens for the ten pages |
|---|---|---|
| Early version, no vision model | 54 (77%) | 27,827 |
| Early version, Qwen4-35B-A3B describes the pictures | 59 (84%) | 33,527 |
| **With states read from pixels, no vision model** | **59 (84%)** | **29,174** |

The last row is the one that v1.0.0 is based on. After it, the pages were made smaller (27,270 tokens). Their words, states and pictures were compared with those of the tested pages and are the same, but **the 70 questions were not asked again**.

## Where the 11 points went

8 questions got nothing and 6 got half, so 14 questions share the loss. Speech lost nothing (17 of 17).

| Cause | Questions | Points | What happens |
|---|---|---|---|
| Layout of diagrams | 01.3, 01.4, 01.5, 08.7, 09.1 | 4 | The words of all boxes are on the page, but not which box belongs to which heading or row. |
| Look of things without text | 01.6, 01.7, 10.5 | 3 | Colors, a colored panel and what a camera filmed are not described without a vision model. |
| Between two keyframes | 03.3, 03.6, 10.4 | 2 | An edit that was undone and a short selection fall between two keyframes, or a change is dated half a second late. |
| Merged text | 02.6, 04.2, 04.3 | 2 | Text is listed once, where it first appears. Repeated lines of scrolled code and of a second user's menu end up in one place. |

The first and the last group are the price of two decisions that keep the page small: flowing text without positions, and each line only once. The reason for each question is in `questions.json` under `lost`. They were found by comparing the saved answers with the page and, for the third group, with the frames of the video.

## Limits

- One source video, 70 questions and one reading of each page. A difference of a few points means little.
- The detection of ticked boxes and selected shapes was built after the first two runs, because of questions they missed. Its 5 extra points come from such questions, so another video may gain less.
- Claude wrote the questions, answered them and graded the answers. No person checked the key.
- These are not the numbers of `npm run bench`, which checks size, speed, memory and security of the pages, not understanding.
