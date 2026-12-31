# vid2html v1.0.0

First public release. vid2html turns a video into one HTML page that an AI can read instead of watching: what was said, the text on the screen, and when. It runs on a Windows PC with an NVIDIA card (tested with 6 GB) and needs no cloud service.

**[Live demo](https://gobbuwu.github.io/vid2html/)** · [Install](https://github.com/Gobbuwu/vid2html#install) · [Design notes](https://github.com/Gobbuwu/vid2html/blob/main/DESIGN.md) · [Benchmark](https://github.com/Gobbuwu/vid2html/tree/main/eval)

## What it does

- Reads local video files and YouTube links.
- Writes the speech with its times, and the text on the screen as text recognition reads it. Scrolled code and pages are put back together.
- Finds tables, ticked boxes, selected items and finished boards without a language model.
- Shows the page at any second with `window.seek(t)`.
- Works without a vision model. With a local one, it also describes camera shots and diagrams.
- Checks each page against its security rules and compares it with the video.

## Numbers

- 59 of 70 points (84%) in a question test on ten clips of one coding video, read from the page text alone. The pages were made 7% smaller after that test, and it was not repeated.
- 27,270 tokens for the ten one-minute pages, and 678,140 for a 4.5-hour video, down from 873,452. All are estimates.

## Known limits

- Windows and NVIDIA only. The GPU part has to be built with Visual Studio Build Tools.
- Camera footage is not described without a vision model, and is sometimes taken for a screen recording.
- Diagrams keep their words, but not their layout and colors.
- Changes between two keyframes are missed, and some words are misread.
- The current code was not run on the 4.5-hour video from start to finish. Its page was made from saved results after two bugs were fixed.
- Not tested with an active AMD graphics chip beside the NVIDIA card.

## Licence

Apache-2.0. Includes a changed copy of [seek2mp4](https://github.com/TongDucThanhNam/seek2mp4) 0.2.9 (Apache-2.0). The demo pages come from videos by Andy Balaam and Logan MacLaren, marked CC BY on YouTube.
