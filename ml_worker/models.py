"""The model files of the ML worker. `python ml_worker/models.py` downloads what is missing.

This is the only part that uses the network, and only when somebody runs it: run.py reads local files and never
downloads. Each file is pinned to a revision and checked against its SHA-256.
"""

from __future__ import annotations

import hashlib
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent / "models"
WHISPER = ROOT / "faster-whisper-medium"
OCR_DETECT = ROOT / "rapidocr" / "det.onnx"
OCR_READ = ROOT / "rapidocr" / "rec.onnx"
ICON_DETECT = ROOT / "omniparser-v2" / "icon_detect_v3" / "model.pt"
ICON_CAPTION = ROOT / "omniparser-v2" / "icon_caption"

_WHISPER = "https://huggingface.co/Systran/faster-whisper-medium/resolve/08e178d48790749d25932bbc082711ddcfdfbc4f"
_OMNI = "https://huggingface.co/microsoft/OmniParser-v2.0/resolve/f55d0750e5b94db2125ef0b45b0fa4a85ddc59b4"
_FLORENCE = "https://huggingface.co/microsoft/Florence-2-base/resolve/5ca5edf5bd017b9919c05d08aebef5e4c7ac3bac"
_RAPIDOCR = "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv6"

# Whisper: MIT. OmniParser v2: MIT; icon_detect_v3 replaces the older icon_detect, which is AGPL. PP-OCR: Apache-2.0.
FILES: dict[Path, tuple[str, str]] = {
    WHISPER / "config.json": (f"{_WHISPER}/config.json", "3622a2ddc41ec0e0fd4e68c13c6830f03b90c38d89aaad184de02c8c642cf807"),
    WHISPER / "model.bin": (f"{_WHISPER}/model.bin", "9b45e1009dcc4ab601eff815b61d80e60ce3fd8c74c1a14f4a282258286b51ae"),
    WHISPER / "tokenizer.json": (f"{_WHISPER}/tokenizer.json", "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab"),
    WHISPER / "vocabulary.txt": (f"{_WHISPER}/vocabulary.txt", "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913"),
    OCR_DETECT: (f"{_RAPIDOCR}/det/PP-OCRv6_det_medium.onnx", "92078b7355007ccfffcd4c8cd441a3afd4538904d06881b29a155e1e679907c2"),
    OCR_READ: (f"{_RAPIDOCR}/rec/PP-OCRv6_rec_medium.onnx", "eef444829dbbe18d7fea59a3f6eb75647518d2b3a9568d27c92e42940204894b"),
    ICON_DETECT: (f"{_OMNI}/icon_detect_v3/model.pt", "11c6cbb77f22569fab22d86c76407a83ec81ab89dbfe28279854822d6e3fb00c"),
    ICON_DETECT.parent / "LICENSE": (f"{_OMNI}/icon_detect_v3/LICENSE", "646f8936b8ddcd14e13e578ff6857e368780b0d1a4f6066bee89211923a373e2"),
    ICON_CAPTION / "config.json": (f"{_OMNI}/icon_caption/config.json", "1c3c63bb16910b8fa7f3b74fb7ae4c8ffefbe7b008847e2e0b21be6aa807593b"),
    ICON_CAPTION / "model.safetensors": (f"{_OMNI}/icon_caption/model.safetensors", "01b934b0fe2d07b181e2d07752f16ae27c9d0ea88ddffe13a9a003aa9680f233"),
    ICON_CAPTION / "tokenizer.json": (f"{_FLORENCE}/tokenizer.json", "847bbeab6174d66a88898f729d52fa8d355fafe1bea101cf960dd404581df70e"),
    ICON_CAPTION / "LICENSE": (f"{_OMNI}/icon_caption/LICENSE", "d9a1b1e30d633d5732ea18e3cba9538d293ebc53e1a9e4e96ab739e0c5c4f1cb"),
}


def missing() -> list[Path]:
    return [f for f in FILES if not f.is_file()]


def sha256(file: Path) -> str:
    with file.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def fetch(file: Path) -> None:
    url, digest = FILES[file]
    name = file.relative_to(ROOT).as_posix()
    if file.is_file() and sha256(file) == digest:
        print(f"ok       {name}")
        return
    file.parent.mkdir(parents=True, exist_ok=True)
    part = file.with_name(f"{file.name}.part")
    with urllib.request.urlopen(url, timeout=60) as response, part.open("wb") as out:
        while block := response.read(1 << 20):
            out.write(block)
    if (got := sha256(part)) != digest:
        part.unlink()
        raise SystemExit(f"{name}: the download has the SHA-256 {got}, expected {digest}")
    part.replace(file)
    print(f"fetched  {name}")


if __name__ == "__main__":
    with ThreadPoolExecutor(4) as pool:
        list(pool.map(fetch, FILES))
    sys.exit(0)
