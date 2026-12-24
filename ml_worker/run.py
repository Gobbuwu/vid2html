"""Stage 2: reads the sound and the keyframes of Stage 1, and writes `scene-ir.json` and `assets/*.webp`.

    ml_worker/.venv/Scripts/python.exe ml_worker/run.py --telemetry out/x/telemetry.json --out out/x

A short-lived process: the models run one after the other, each is released before the next one loads, and the
exit of the process returns all of the VRAM. It uses local model files only (see models.py) and no network.

The slow steps leave their results in `checkpoint/` in the output folder until scene-ir.json is written. If the process
is stopped, the same command goes on from there.
"""

from __future__ import annotations

import argparse
import gc
import hashlib
import json
import os
import re
import sys
import time
import warnings
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, field
from pathlib import Path

# Before the libraries load: nothing may go to the network, and there is no console to draw progress bars on.
os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1", HF_HUB_DISABLE_PROGRESS_BARS="1")

warnings.filterwarnings("ignore", message=".*torch.jit.load.* is deprecated")  # the format in which Microsoft publishes the detector

import torch  # noqa: E402  first, because it loads the CUDA DLLs that the other runtimes use too
import numpy as np  # noqa: E402
from PIL import Image  # noqa: E402

import boards  # noqa: E402
import merge  # noqa: E402
import models  # noqa: E402
import states  # noqa: E402
from checkpoint import Checkpoint  # noqa: E402
from states import share  # noqa: E402

GPU = "cuda"
STARTED = time.monotonic()


def log(message: str) -> None:
    free, total = torch.cuda.mem_get_info()
    print(f"[{time.monotonic() - STARTED:6.1f} s, {(total - free) >> 20:5d} MiB of VRAM in use] {message}", file=sys.stderr, flush=True)


def release() -> None:
    """Returns the VRAM of a model that nothing refers to any more."""
    gc.collect()
    torch.cuda.empty_cache()


# --- Sound -----------------------------------------------------------------------------------------------------


def has_sound(file: str) -> bool:
    import av

    with av.open(file) as media:
        return len(media.streams.audio) > 0


def transcribe(file: str, spans: list[tuple[float, float]] | None) -> dict:
    """Text with the time of every word. `spans` limits it to parts of the sound."""
    from faster_whisper import BatchedInferencePipeline, WhisperModel
    from faster_whisper.audio import decode_audio

    rate = 16000
    audio = decode_audio(file, sampling_rate=rate)
    model = WhisperModel(str(models.WHISPER), device=GPU, compute_type="int8_float16", local_files_only=True)
    pipeline = BatchedInferencePipeline(model)
    language = None
    segments = []
    for start, end in spans or [(0.0, len(audio) / rate)]:
        part = audio[round(start * rate):round(end * rate)]
        if len(part) < rate // 10:
            continue
        found, info = pipeline.transcribe(part, language=language, word_timestamps=True, vad_filter=True, batch_size=8, beam_size=5)
        for s in found:
            words = [[w.word.strip(), round(start + w.start, 2), round(start + max(w.start, w.end), 2)] for w in s.words or [] if w.word.strip()]
            text = " ".join(s.text.split())
            if text:
                first, last = (words[0][1], words[-1][2]) if words else (round(start + s.start, 2), round(start + s.end, 2))
                segments.append({"start": first, "end": max(first, last), "text": text, "words": words})
        language = language or info.language
    segments.sort(key=lambda s: s["start"])
    return {"language": language or "und", "segments": segments}


# --- Text ------------------------------------------------------------------------------------------------------


BATCH = 8
WIDTHS = (320, 640, 1280, 2560)


def text_models():
    """Functions that load the text detector and the recognizer, so that only one of them holds VRAM at a time."""
    import logging

    import onnxruntime
    from rapidocr import RapidOCR

    onnxruntime.disable_telemetry_events()
    reader = RapidOCR(params={
        "Global.log_level": "error",
        "Det.model_path": str(models.OCR_DETECT),
        "Det.box_thresh": 0.4,
        "Rec.model_path": str(models.OCR_READ),
        "Rec.rec_batch_num": BATCH,
        "EngineConfig.onnxruntime.use_cuda": True,
        "EngineConfig.onnxruntime.cuda_ep_cfg.arena_extend_strategy": "kSameAsRequested",
        "EngineConfig.onnxruntime.cuda_ep_cfg.cudnn_conv_algo_search": "HEURISTIC",
    })
    logging.getLogger("RapidOCR").setLevel(logging.ERROR)

    def on_gpu(model):
        used = model.session.session.get_providers()[0]
        if used != "CUDAExecutionProvider":
            raise RuntimeError(f"the OCR runs on {used} instead of the GPU; install the packages as requirements.txt says")
        return model

    def load_detector():
        model = on_gpu(reader._load_det_model())
        reader.text_det = None
        return model

    def load_recognizer():
        model = on_gpu(reader._load_rec_model())
        reader.text_rec = None
        # cuDNN prepares itself for seconds each time the shape of its input changes, and then needs milliseconds. So
        # the batches get one of a few shapes, and the recognizer, which sorts by width, reads all keyframes at once.
        infer = model.session.infer_argmax

        def infer_padded(batch: np.ndarray):
            n, channels, height, width = batch.shape
            padded = np.zeros((BATCH, channels, height, next((w for w in WIDTHS if w >= width), width)), batch.dtype)
            padded[:n, :, :, :width] = batch
            return tuple(v[:n] for v in infer(padded))

        model.session.infer_argmax = infer_padded
        return model

    return load_detector, load_recognizer


def find_lines(detector, image: np.ndarray) -> list[tuple[merge.Box, bool]]:
    """The place of each line of text, and whether it is only a mark that the detector missed."""
    bgr = image[:, :, ::-1]
    quads = detector(np.ascontiguousarray(bgr)).boxes
    out = []
    for quad in quads if quads is not None else []:
        x0, y0 = max(0, int(quad[:, 0].min())), max(0, int(quad[:, 1].min()))
        x1, y1 = min(image.shape[1], int(np.ceil(quad[:, 0].max()))), min(image.shape[0], int(np.ceil(quad[:, 1].max())))
        w, h = x1 - x0, y1 - y0
        if w < 3 or h < 6:
            continue
        out.append(((x0, y0, w, h), False))
    boxes = [box for box, _ in out]
    for box in boxes:
        for x, y, w, h in marks_beside(image, box):
            if not any(share((x, y, w, h), b) > 0.2 for b in boxes):
                boxes.append((x, y, w, h))
                out.append(((x, y, w, h), True))
    return out


def crop_line(image: np.ndarray, box: merge.Box, mark: bool) -> np.ndarray:
    """What the recognizer gets of a line."""
    x, y, w, h = box
    crop = image[y:y + h, x:x + w, ::-1]
    if not mark and h > 60 and h > 2.5 * w:
        crop = np.rot90(crop, -1)  # the label of an axis, read from bottom to top
    return np.ascontiguousarray(crop)


def marks_beside(image: np.ndarray, box: merge.Box) -> list[merge.Box]:
    """Where something short stands next to a line. The detector misses `//` and brackets next to a marked word."""
    x, y, w, h = box
    out: list[merge.Box] = []
    if h > 60:
        return out
    for x0, x1 in ((max(0, x - round(1.6 * h)), x), (x + w, min(image.shape[1], x + w + round(1.6 * h)))):
        part = image[y:y + h, x0:x1].astype(np.int16)
        if part.shape[1] < 6:
            continue
        ink = np.abs(part - np.median(part.reshape(-1, 3), axis=0)).max(axis=2) > 50
        rows, columns = ink.any(axis=1).nonzero()[0], ink.any(axis=0).nonzero()[0]
        if len(rows) == 0 or np.ptp(rows) < 0.35 * h or np.ptp(columns) < 4 or ink.mean() > 0.5:
            continue
        a, b = max(0, x0 + int(columns[0]) - 4), min(image.shape[1], x0 + int(columns[-1]) + 5)
        a, b = (a, min(b, x)) if x1 == x else (max(a, x + w), b)
        if b - a >= 6:
            out.append((a, y, b - a, h))
    return out


def read_lines(recognizer, crops: list[np.ndarray]) -> list[tuple[str, float]]:
    from rapidocr.ch_ppocr_rec import TextRecInput

    if not crops:
        return []
    got = recognizer(TextRecInput(img=crops, return_word_box=False))
    return [(" ".join(re.sub(r"[\x00-\x1f\x7f-\x9f\ud800-\udfff]", " ", text).split()), float(score)) for text, score in zip(got.txts, got.scores)]


def goes_on(image: np.ndarray, line: merge.Line, right: bool) -> bool:
    """True if something other than the background follows the end of a line, so that a part of it may be covered."""
    height, width = image.shape[:2]
    top, bottom = max(0, round(line.y)), min(height, round(line.y + line.h))
    size = max(4, round(line.h * 0.6))
    x = round(line.x + line.w) + 2 if right else round(line.x) - 2 - size
    if x < 0 or x + size > width:
        return True
    edge = np.concatenate([image[top, round(line.x):round(line.x + line.w)], image[bottom - 1, round(line.x):round(line.x + line.w)]])
    if len(edge) == 0 or bottom - top < 2:
        return False
    background = np.median(edge, axis=0)
    return float(np.abs(image[top:bottom, x:x + size] - background).mean()) > 20


MARKS = re.compile(r"[(){}\[\];,:<>/|&=!?.*\s]+")


def is_noise(text: str, confidence: float, mark: bool = False) -> bool:
    """Icons that the OCR took for characters, and what it could not read."""
    letters = len(merge.make_key(text))
    if mark:
        return letters < 1 or confidence < 0.75 or not re.search(r"[(){}\[\]]|//|/\*|\*/", text) or not MARKS.fullmatch(text)
    if letters >= 2 and MARKS.fullmatch(text) and re.search(r"[(){}\[\]]", text):
        return confidence < 0.6  # brackets are short, but a part of the code
    if text in ("I", "|", "l"):
        return True  # the pointer of the mouse over text
    return confidence < 0.6 or (letters <= 4 and confidence < 0.85) or (letters == 1 and not text.isascii())


Read = tuple[merge.Box, str, float, bool]  # the last says that it is only a mark


def text_lines(image: np.ndarray, read: list[Read], hidden: list[merge.Box]) -> list[merge.Line]:
    """The lines of one keyframe, without what is no text."""
    out = []
    for box, text, confidence, mark in read:
        if confidence < 0.85 and re.fullmatch(r"[1lI/]{2}", text):
            # Alone, the slashes of a comment look like ones. The reader is unsure of them, but not of a number.
            x, y, w, h = box
            if any(-0.5 * h < b[0] - x - w < 1.1 * h and abs(b[1] + b[3] / 2 - y - h / 2) < 0.35 * h for b, *_ in read):
                text, confidence = "//", 0.85
        if text and not is_noise(text, confidence, mark) and not (mark and any(share(box, b) > 0 for b in hidden)):
            out.append(make_line(image, box, text, confidence, hidden))
    return out


def make_line(image: np.ndarray, box: merge.Box, text: str, confidence: float, hidden: list[merge.Box]) -> merge.Line:
    line = merge.Line(text, *map(float, box), confidence)
    line.cut = line.x <= 2 or line.x + line.w >= image.shape[1] - 2
    for bx, by, bw, bh in hidden:
        if by < line.cy < by + bh and line.x + line.w > bx and line.x < bx + bw:
            line.cut = line.cut or goes_on(image, line, True) or goes_on(image, line, False)
    return line


# --- Buttons, icons and pictures (OmniParser v2) ----------------------------------------------------------------


@dataclass
class Element:
    kind: str  # control, icon or image
    box: merge.Box
    keyframes: list[int]
    label: str = ""
    crop: Image.Image | None = None
    look: np.ndarray | None = None
    asset: str | None = None
    at: merge.Box = field(init=False)  # where it was last

    def __post_init__(self) -> None:
        self.at = self.box


def find_regions(model, image: Image.Image) -> list[merge.Box]:
    """Interactable regions, the surest first. Follows the model card of icon_detect_v3."""
    side = 1280
    scale = min(side / image.width, side / image.height)
    canvas = Image.new("RGB", (side, side), (114, 114, 114))
    canvas.paste(image.resize((round(image.width * scale), round(image.height * scale)), Image.Resampling.BILINEAR), (0, 0))
    x = torch.from_numpy(np.array(canvas)).to(GPU).permute(2, 0, 1).float()[None] / 255
    out = model(x)
    boxes, scores = [], []
    for i, stride in enumerate((8, 16, 32)):
        cls = out[2 * i].float().sigmoid()[0, 0]
        left, top, right, bottom = out[2 * i + 1][0].float()
        gy, gx = torch.meshgrid(torch.arange(cls.shape[0], device=GPU) + 0.5, torch.arange(cls.shape[1], device=GPU) + 0.5, indexing="ij")
        boxes.append(torch.stack([gx - left, gy - top, gx + right, gy + bottom], -1).reshape(-1, 4) * stride)
        scores.append(cls.reshape(-1))
    boxes, scores = torch.cat(boxes), torch.cat(scores)
    keep = scores > 0.05
    order = scores[keep].argsort(descending=True, stable=True)
    b = (boxes[keep][order] / scale).cpu().numpy()
    b[:, 0::2] = b[:, 0::2].clip(0, image.width)
    b[:, 1::2] = b[:, 1::2].clip(0, image.height)
    b = b[(b[:, 2] - b[:, 0] >= 6) & (b[:, 3] - b[:, 1] >= 6)]
    found: list[merge.Box] = []
    area = (b[:, 2] - b[:, 0]) * (b[:, 3] - b[:, 1])
    left_over = np.arange(len(b))
    while len(left_over):
        i, left_over = left_over[0], left_over[1:]
        found.append((float(b[i, 0]), float(b[i, 1]), float(b[i, 2] - b[i, 0]), float(b[i, 3] - b[i, 1])))
        w = np.minimum(b[i, 2], b[left_over, 2]) - np.maximum(b[i, 0], b[left_over, 0])
        h = np.minimum(b[i, 3], b[left_over, 3]) - np.maximum(b[i, 1], b[left_over, 1])
        both = w.clip(0) * h.clip(0)
        left_over = left_over[both / (area[i] + area[left_over] - both) < 0.1]  # as OmniParser's own pipeline
    return found


def look_of(crop: Image.Image) -> np.ndarray:
    """A small picture in gray, without the brightness of the background, which changes under the pointer."""
    gray = np.asarray(crop.convert("L").resize((16, 16), Image.Resampling.BOX), dtype=np.int16)
    border = np.concatenate([gray[0], gray[-1], gray[:, 0], gray[:, -1]])
    return gray - int(np.median(border))


def elements_of(image: Image.Image, regions: list[merge.Box], frame: merge.Frame, code: set[int]) -> list[Element]:
    """Sorts the regions of one keyframe by what is in them. `code` are the ids of lines that are code."""
    out: list[Element] = []
    screen = image.width * image.height
    for box in regions:
        x, y, w, h = box
        inside = [p for p in frame.lines if share((p.x, p.y, p.w, p.h), box) > 0.6]
        around = [p for p in frame.lines if share(box, (p.x, p.y, p.w, p.h)) > 0.6]
        if any(id(p) in code for p in inside + around) or w * h > 0.1 * screen:
            continue
        # A region with others in it, such as a card or a tool bar, is told by its parts.
        if sum(b != box and share(b, box) > 0.8 for b in regions) >= 2 or len(inside) > 3:
            continue
        if any(len(p.key) > 1 for p in inside):  # a single character is an icon that the OCR took for one
            out.append(Element("control", box, [frame.keyframe], " ".join(p.text for p in inside)))
        elif not around and not any(hx <= x + w / 2 <= hx + hw and hy <= y + h / 2 <= hy + hh for hx, hy, hw, hh in frame.hidden):
            crop = image.crop((round(x), round(y), round(x + w), round(y + h)))
            look = look_of(crop)
            if np.abs(look).max() >= 12:  # not an empty place
                out.append(Element("image" if min(w, h) >= 96 else "icon", box, [frame.keyframe], crop=crop, look=look))
    return out


def same_element(a: Element, b: Element) -> bool:
    if a.kind == b.kind and a.look is not None and b.look is not None and share(a.at, b.at) > 0.6 and share(b.at, a.at) > 0.6:
        return float(np.abs(a.look - b.look).mean()) < 25  # the detector finds the edges a few pixels off
    if a.kind != b.kind or not (0.85 < a.box[2] / b.box[2] < 1.18 and 0.85 < a.box[3] / b.box[3] < 1.18):
        return False
    return merge.alike(merge.make_key(a.label), merge.make_key(b.label)) if a.look is None or b.look is None else float(np.abs(a.look - b.look).mean()) < 8


def join_elements(per_frame: list[list[Element]]) -> list[Element]:
    """Lists an element once for all keyframes that show it, also if it moved between them."""
    known: list[Element] = []
    for found in per_frame:
        free = list(known)
        for e in found:
            same = [k for k in free if same_element(k, e)]
            if not same:
                known.append(e)
                continue
            k = min(same, key=lambda k: abs(k.at[0] - e.box[0]) + abs(k.at[1] - e.box[1]))
            free.remove(k)
            k.keyframes += e.keyframes
            k.at = e.box
    return known


def caption_model():
    """The OmniParser captioner, a Florence-2, in the classes of transformers. Its file has the names of the original code."""
    from safetensors.torch import load_file
    from tokenizers import Tokenizer
    from transformers import Florence2Config, Florence2ForConditionalGeneration

    original = json.loads((models.ICON_CAPTION / "config.json").read_text("utf-8"))
    vision = original["vision_config"]
    config = Florence2Config(
        text_config={**{k: v for k, v in original["text_config"].items() if not k.startswith("_")}, "model_type": "bart"},
        vision_config={
            **{k: vision[k] for k in ("patch_size", "patch_stride", "patch_padding", "patch_prenorm", "num_heads", "num_groups", "depths", "window_size", "projection_dim")},
            "embed_dim": vision["dim_embed"],
            "max_temporal_embeddings": vision["visual_temporal_embedding"]["max_temporal_embeddings"],
            "max_position_embeddings": vision["image_pos_embed"]["max_pos_embeddings"],
        },
        image_token_id=original["text_config"]["vocab_size"] - 1,
    )
    renamed = [
        (r"^language_model\.model\.", "model.language_model."), (r"^language_model\.lm_head\.", "lm_head."),
        (r"^image_projection$", "model.multi_modal_projector.image_projection.weight"),
        (r"^image_proj_norm\.", "model.multi_modal_projector.image_proj_norm."),
        (r"^image_pos_embed\.", "model.multi_modal_projector.image_position_embed."),
        (r"^visual_temporal_embed\.", "model.multi_modal_projector.visual_temporal_embed."),
        (r"^vision_tower\.convs\.(\d+)\.proj\.", r"model.vision_tower.convs.\1.conv."),
        (r"^vision_tower\.", "model.vision_tower."),
        (r"\.(conv[12])\.fn\.dw\.", r".\1."), (r"\.ffn\.norm\.", ".norm2."), (r"\.ffn\.fn\.net\.", ".ffn."),
        (r"\.(window_attn|channel_attn)\.norm\.", ".norm1."), (r"\.(window_attn|channel_attn)\.fn\.", r".\1."),
    ]
    weights = {}
    for name, value in load_file(models.ICON_CAPTION / "model.safetensors").items():
        for pattern, new in renamed:
            name = re.sub(pattern, new, name)
        weights[name] = value.to(torch.float16) if value.is_floating_point() else value
    projection = "model.multi_modal_projector.image_projection.weight"
    weights[projection] = weights[projection].T.contiguous()  # a plain matrix there, a linear layer here
    model = Florence2ForConditionalGeneration(config).to(torch.float16)
    problems = model.load_state_dict(weights, strict=False)
    if [k for k in problems.missing_keys if "embed_tokens" not in k and "lm_head" not in k and "final_logits_bias" not in k and "pos_idx_to_embed" not in k] or [k for k in problems.unexpected_keys if "final_logits_bias" not in k and "position_ids" not in k]:
        raise RuntimeError(f"the captioner's weights do not fit: {problems}")
    model.tie_weights()
    return model.to(GPU).eval(), Tokenizer.from_file(str(models.ICON_CAPTION / "tokenizer.json"))


def caption(model, tokenizer, crops: list[Image.Image]) -> list[str]:
    """Short captions of icons, from 64x64 pictures as OmniParser makes them."""
    mean, std = np.array([0.485, 0.456, 0.406]), np.array([0.229, 0.224, 0.225])
    prompt = tokenizer.encode("What does the image describe?").ids
    places = (64 // 32) ** 2 + 1  # what the vision tower gives for a picture of this size
    out: list[str] = []
    for i in range(0, len(crops), 32):
        batch = np.stack([(np.asarray(c.convert("RGB").resize((64, 64), Image.Resampling.BILINEAR)) / 255 - mean) / std for c in crops[i:i + 32]])
        pictures = torch.from_numpy(batch).permute(0, 3, 1, 2).to(GPU, torch.float16)
        ids = torch.tensor([[model.config.image_token_id] * places + prompt] * len(batch), device=GPU)
        got = model.generate(input_ids=ids, attention_mask=torch.ones_like(ids), pixel_values=pictures, max_new_tokens=20, num_beams=1, do_sample=False)
        out += [" ".join(tokenizer.decode(g, skip_special_tokens=True).split()) for g in got.tolist()]
    return out


# --- Output ----------------------------------------------------------------------------------------------------


def rounded(box: merge.Box) -> list[float]:
    return [round(box[0]), round(box[1]), max(1, round(box[2])), max(1, round(box[3]))]


def document_json(doc: merge.Document) -> dict:
    kind = "frame" if doc.fixed else "code" if merge.is_code(doc) else "text"
    columns = merge.indents(doc) if kind == "code" else [0] * len(doc.lines)
    lines = []
    for d, indent in zip(doc.lines, columns):
        text, confidence, cut = merge.best_reading(d)
        start, end = merge.lifetime(doc, d)
        lines.append({
            "text": text, "box": rounded((d.x, d.y, d.w, d.h)),
            **({"indent": indent} if indent > 0 else {}), **({"cell": list(d.cell)} if d.cell and kind == "text" else {}),
            **({"from": start} if start is not None else {}), **({"to": end} if end is not None else {}),
            **({"cut": True} if cut else {}), **({"confidence": round(confidence, 2)} if confidence < 0.9 else {}),
        })
    views = [{"keyframe": v.keyframe, "x": round(v.x), "y": round(v.y), "scale": round(v.scale, 3)} for v in doc.views]
    return {"kind": kind, "lines": lines, "views": views}


def parse_numbers(text: str, count: int) -> list[int]:
    """`3,8-12` as a sorted list, each below `count`."""
    out: set[int] = set()
    for part in text.split(","):
        m = re.fullmatch(r"(\d+)(?:-(\d+))?", part.strip())
        if not m or int(m[2] or m[1]) >= count or int(m[2] or m[1]) < int(m[1]):
            raise SystemExit(f"--keyframes: {part!r} is not a number or a range below {count}")
        out.update(range(int(m[1]), int(m[2] or m[1]) + 1))
    return sorted(out)


def box_of(b: dict) -> merge.Box:
    return b["x"], b["y"], b["width"], b["height"]


@torch.inference_mode()
def main() -> None:
    parser = argparse.ArgumentParser(description="Stage 2: scene-ir.json and assets/ from the telemetry of Stage 1")
    parser.add_argument("--telemetry", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True, help="folder of the bundle")
    parser.add_argument("--audio", help="file with the sound, if it is not the one that telemetry.json names")
    parser.add_argument("--keyframes", help="only these, such as 3,8-12, and only the sound around them; for tests")
    args = parser.parse_args()

    if lost := models.missing():
        raise SystemExit(f"{len(lost)} model files are missing, such as {lost[0]}. Run: python ml_worker/models.py")
    if not torch.cuda.is_available():
        raise SystemExit("no CUDA device: the ML worker needs the NVIDIA GPU")

    source = args.telemetry.read_bytes()
    telemetry = json.loads(source)
    if telemetry["version"] != 1:
        raise SystemExit(f"telemetry.json has the version {telemetry['version']}, expected 1")
    shots = telemetry["shots"]
    chosen = parse_numbers(args.keyframes, len(telemetry["keyframes"])) if args.keyframes else list(range(len(telemetry["keyframes"])))
    keyframes = [telemetry["keyframes"][i] for i in chosen]
    audio = args.audio or telemetry["source"]["audio"]
    args.out.mkdir(parents=True, exist_ok=True)
    ir_file = args.out / "scene-ir.json"
    ir_file.unlink(missing_ok=True)  # it exists only for a finished run
    assets = args.out / "assets"
    assets.mkdir(exist_ok=True)

    # The same input and the same code give the same results.
    code_files = [Path(__file__).with_name(f"{name}.py").read_bytes() for name in ("boards", "checkpoint", "merge", "models", "run", "states", "tables")]
    steps = Checkpoint(args.out / "checkpoint", hashlib.sha256(b"\0".join([source, repr((audio, chosen)).encode(), *code_files])).hexdigest())

    for f in list(assets.iterdir()):
        if re.fullmatch(r"(board|icon|image|inset|k|keyframe)-\d+\.webp", f.name):
            f.unlink()  # an earlier run; the pictures come last and take seconds, so they have no checkpoint
    saved: dict[str, int] = {}

    def save(image: Image.Image, kind: str) -> str:
        saved[kind] = saved.get(kind, 0) + 1
        name = f"{kind}-{saved[kind]}.webp"  # short, because the page names thousands of them
        image.save(assets / name, "WEBP", quality=80, method=4)
        return f"assets/{name}"

    log(f"{len(keyframes)} keyframes{', going on from the run before' if steps.resumed else ''}")
    transcript = None
    if audio and has_sound(audio):
        spans = None
        if args.keyframes:  # five seconds around each keyframe
            spans = []
            for k in keyframes:
                start, end = max(0.0, k["time"] - 5), k["time"] + 5
                if spans and start <= spans[-1][1]:
                    spans[-1] = (spans[-1][0], end)
                else:
                    spans.append((start, end))
        transcript = steps.whole("sound", lambda: transcribe(audio, spans))
        release()
        log(f"sound: {sum(len(s['words']) for s in transcript['segments'])} words, language {transcript['language']}")
    else:
        log("no sound")

    def picture(file: str) -> Image.Image:
        with Image.open(args.telemetry.parent / file) as f:
            return f.convert("RGB")

    def hidden_at(k: dict) -> list[merge.Box]:
        return [box_of(i["box"]) for i in shots[k["shot"]]["insets"] if i["start"] <= k["time"] < i["end"]]

    # Boards with a person in front of them. Keyframes that share a file show the same screen, but not the same person.
    written: list[tuple[int, boards.Span, list[tuple[float, int]]]] = []  # shot, when, and each board: from when, keyframe
    for shot, info in enumerate(shots):
        if info["class"] != "2d_structured":
            continue
        for span in boards.spans(info["insets"], telemetry["video"]["width"], telemetry["video"]["height"]):
            views = {k["file"]: n for n, k in reversed(list(enumerate(keyframes))) if k["shot"] == shot and span[0] <= k["time"] < span[1]}
            order = sorted(views.values())
            found_boards = boards.finished(len(order), lambda i: np.asarray(picture(keyframes[order[i]]["file"])))
            if found_boards:
                written.append((shot, span, [(span[0] if b.first == 0 else keyframes[order[b.first]]["time"], order[b.best]) for b in found_boards]))
    if written:
        log(f"boards: {sum(len(b) for *_, b in written)}")

    def is_board(shot: int, time: float) -> bool:
        return any(s == shot and start <= time < end for s, (start, end), _ in written)

    # Text. Keyframes that share a file have the same text.
    load_detector, load_recognizer = text_models()
    files = list(dict.fromkeys(k["file"] for k in keyframes))
    loaded: list = []  # the model of the step; it loads with the first picture that has no result yet

    def model_of(load):
        if not loaded:
            loaded.append(load())
        return loaded[0]

    def unload() -> None:
        loaded.clear()
        release()

    found = steps.each("lines", files, lambda some: [find_lines(model_of(load_detector), np.asarray(picture(f))) for f in some], 50, log)
    unload()
    log(f"text: {sum(map(len, found.values()))} places on {len(files)} pictures")

    def read_files(some: list[str]) -> list[list[tuple[str, float]]]:
        crops = []
        for f in some:
            image = np.asarray(picture(f))
            crops += [crop_line(image, box, mark) for box, mark in found[f]]
        texts = iter(read_lines(model_of(load_recognizer), crops))
        return [[next(texts) for _ in found[f]] for f in some]

    # Many at a time, because the recognizer sorts them by width.
    texts = steps.each("text", files, read_files, 200, log)
    read = {f: [(tuple(box), text, score, mark) for (box, mark), (text, score) in zip(found[f], texts[f])] for f in files}
    unload()
    log("text: read")
    del found, texts
    # The page shows a board as a picture. What the OCR makes of handwriting is no text of the video.
    on_board: dict[int, list] = {}
    for shot, (start, end), _ in written:
        some = [n for n, k in enumerate(keyframes) if k["shot"] == shot and start <= k["time"] < end]
        for n, keep in zip(some, boards.printed([[(text, score) for _, text, score, _ in read[keyframes[n]["file"]]] for n in some])):
            on_board[n] = [r for i, r in enumerate(read[keyframes[n]["file"]]) if i in keep]
    frames = []
    for n, k in enumerate(keyframes):
        image = np.asarray(picture(k["file"])).astype(np.int16)
        hidden = hidden_at(k)
        frames.append(merge.Frame(n, k["time"], text_lines(image, on_board.get(n, read[k["file"]]), hidden), hidden))
    seen = sum(len(p.key) for f in frames for p in f.lines)
    log(f"text: {sum(len(f.lines) for f in frames)} lines, {seen} characters")
    as_read = [list(f.lines) for f in frames]  # merge() joins the pieces of a row
    docs = merge.merge(frames)
    documents = [document_json(d) for d in docs]
    kept = sum(len(merge.make_key(line["text"])) for d in documents for line in d["lines"])
    log(f"merged into {len(documents)} documents: {sum(len(d['lines']) for d in documents)} lines, {kept} characters ({seen / max(kept, 1):.1f}x less)")

    # Buttons, icons and pictures.
    code = {id(r) for d, j in zip(docs, documents) if j["kind"] == "code" for line in d.lines for r in line.readings}
    elements: list[Element] = []
    flat = [(k, f) for k, f in zip(keyframes, frames) if shots[k["shot"]]["class"] == "2d_structured"]
    if flat:
        load_icons = lambda: torch.jit.load(str(models.ICON_DETECT), map_location=GPU).eval()
        flat_files = list(dict.fromkeys(k["file"] for k, _ in flat))
        found_regions = steps.each("regions", flat_files, lambda some: [find_regions(model_of(load_icons), picture(f)) for f in some], 50, log)
        unload()
        regions = {f: [tuple(b) for b in boxes] for f, boxes in found_regions.items()}
        # A board is one picture; what is drawn on it are no buttons.
        per_frame = [[] if is_board(k["shot"], k["time"]) else elements_of(picture(k["file"]), regions[k["file"]], f, code) for k, f in flat]
        elements = join_elements(per_frame)
        log(f"elements: {sum(map(len, regions.values()))} regions, {len(elements)} different elements")

    # Ticked boxes and selected items, and which shots show diagrams. Keyframes that share a file have the same.
    def look_at(file: str) -> tuple[list[dict], int]:
        n = first[file]
        f = frames[n]
        in_code = [(p.x, p.y, p.w, p.h) for p in f.lines if id(p) in code]
        ids = {id(p) for p in as_read[n] if any(share((p.x, p.y, p.w, p.h), b) > 0.6 for b in in_code)}
        image = np.asarray(picture(keyframes[n]["file"]))
        return [asdict(s) for s in states.find_states(image, as_read[n], ids)], states.count_shapes(image, as_read[n])

    first = {k["file"]: n for n, k in reversed(list(enumerate(keyframes))) if shots[k["shot"]]["class"] == "2d_structured"}
    with ThreadPoolExecutor(6) as pool:  # OpenCV does the work outside of Python's lock
        looked = steps.each("states", first, lambda some: list(pool.map(look_at, some)), 60, log)
    looks = {f: ([states.State(**{**s, "box": tuple(s["box"])}) for s in some], shapes) for f, (some, shapes) in looked.items()}
    found_states = states.join_states([(n, looks[k["file"]][0]) for n, k in enumerate(keyframes) if k["file"] in looks and shots[k["shot"]]["class"] == "2d_structured"])
    log(f"states: {len(found_states)}")

    def is_diagram(shot: int) -> bool:
        """True if at least half of the keyframes show three or more shapes with a text in them."""
        counts = [looks[k["file"]][1] for k in keyframes if k["shot"] == shot and k["file"] in looks]
        return shots[shot]["class"] == "2d_structured" and len(counts) > 0 and 2 * sum(c >= 3 for c in counts) >= len(counts)

    crops = [e for e in elements if e.crop]
    if crops:
        labels = steps.each("captions", map(str, range(len(crops))), lambda some: caption(*model_of(caption_model), [crops[int(i)].crop for i in some]), 32, log)
        unload()
        for e, label in zip(crops, labels.values()):
            e.label = "" if re.search(r"\d,-?\d", label) else label  # it has learned the paths of some SVG icons as captions
            e.asset = save(e.crop, e.kind)
        log(f"captions: {len(crops)}")

    # Each board when it was finished: until it was wiped, or until the person left.
    boards_of: dict[int, list[dict]] = {}
    for shot, (_, end), some in written:
        for (start, n), after in zip(some, [t for t, _ in some[1:]] + [end]):
            boards_of.setdefault(shot, []).append({"start": start, "end": after, "keyframe": n, "asset": save(picture(keyframes[n]["file"]), "board")})

    # Pictures of live action, one per file, and one of each camera picture inside a 2D shot.
    whole: dict[str, str] = {}
    for k in keyframes:
        if shots[k["shot"]]["class"] == "live_action" and k["file"] not in whole:
            whole[k["file"]] = save(picture(k["file"]), "k")
    pictures: list[tuple[merge.Box, str]] = []

    def inset_json(shot: int, inset: dict) -> dict:
        box = box_of(inset["box"])
        if any(s == shot and start <= inset["start"] and inset["end"] <= end for s, (start, end), _ in written):
            return {"start": inset["start"], "end": inset["end"], "box": rounded(box), "asset": None}  # the board shows it too
        asset = next((a for b, a in pictures if share(b, box) > 0.8 and share(box, b) > 0.8), None)  # the same presenter again
        at = next((k for k in keyframes if k["shot"] == shot and inset["start"] <= k["time"] < inset["end"]), None)
        if asset is None and at is not None:
            asset = save(picture(at["file"]).crop((box[0], box[1], box[0] + box[2], box[1] + box[3])), "inset")
            pictures.append((box, asset))
        return {"start": inset["start"], "end": inset["end"], "box": rounded(box), "asset": asset}

    video = telemetry["video"]
    ir = {
        "version": 3,
        "source": {"input": telemetry["source"]["input"], "title": telemetry["source"]["title"]},
        "video": {k: video[k] for k in ("width", "height", "fps", "duration")},
        "partial": bool(args.keyframes),
        "shots": [{
            "class": s["class"], "diagram": is_diagram(i), "start": s["start"], "end": s["end"],
            "keyframes": [n for n, k in enumerate(keyframes) if k["shot"] == i],
            "insets": [inset_json(i, v) for v in s["insets"]],
            "boards": boards_of.get(i, []),
        } for i, s in enumerate(shots)],
        "keyframes": [{"time": k["time"], "shot": k["shot"], "asset": whole.get(k["file"]) if shots[k["shot"]]["class"] == "live_action" else None} for k in keyframes],
        "documents": documents,
        "elements": [{"kind": e.kind, "label": e.label, "box": rounded(e.box), "keyframes": e.keyframes, "asset": e.asset} for e in elements],
        "states": [{
            "state": s.state, "label": s.label, **({"column": s.column} if s.column else {}), "box": rounded(s.box), "keyframes": s.keyframes,
        } for s in found_states],
        "motions": [],  # runStage2() fits them
        "transcript": transcript,
    }
    part = ir_file.with_name("scene-ir.json.tmp")
    part.write_text(json.dumps(ir, ensure_ascii=False, separators=(",", ":")) + "\n", "utf-8")
    part.replace(ir_file)
    steps.remove()
    log(f"wrote {ir_file} and {sum(saved.values())} pictures")


if __name__ == "__main__":
    main()
