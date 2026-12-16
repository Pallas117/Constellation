"""Frames from make_storm_film.mjs -> public/assets/media/storms/<id>.mp4 (H.264, no sound) and its poster <id>.jpg.

  python3 -m venv /tmp/enc && /tmp/enc/bin/pip install pillow av
  /tmp/enc/bin/python website/tools/encode_film.py <frames dir> <event id>
"""
import json
import sys
from pathlib import Path

import av
from PIL import Image

frames_dir, name = Path(sys.argv[1]), sys.argv[2]
OUT = Path(__file__).resolve().parents[1] / "public" / "assets" / "media" / "storms"
OUT.mkdir(parents=True, exist_ok=True)
times = json.loads((frames_dir / "times.json").read_text())
files = sorted(frames_dir.glob("f*.png"))
assert len(files) == len(times), "half-recorded: run make_storm_film.mjs again"

with av.open(str(OUT / f"{name}.mp4"), "w", options={"movflags": "faststart"}) as film:
    stream = film.add_stream("libx264", rate=24)
    stream.width, stream.height, stream.pix_fmt = 1280, 720, "yuv420p"
    stream.options = {"crf": sys.argv[3] if len(sys.argv) > 3 else "31.5", "preset": "veryslow", "profile": "high"}
    for f in files:
        for packet in stream.encode(av.VideoFrame.from_image(Image.open(f).convert("RGB"))):
            film.mux(packet)
    for packet in stream.encode():
        film.mux(packet)
# The poster is the frame two thirds in: the storm, not the calm before it.
Image.open(files[len(files) * 2 // 3]).convert("RGB").resize((960, 540)).save(OUT / f"{name}.jpg", quality=68, optimize=True, progressive=True)
print(name, len(files), "frames", (OUT / f"{name}.mp4").stat().st_size, "bytes; poster", (OUT / f"{name}.jpg").stat().st_size)
