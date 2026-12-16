"""The landing film and its still, from the Brand Kit's 1080p loop: blackhole-720p.mp4 and blackhole-poster.jpg.

Why not the kit's own 720p copy: in the render, the ring below the disk starts with a hard flat edge. Here that edge fades in, as
light passing behind the disk would. Nothing else in the picture changes, and the kit's files are only read.

  python3 -m venv /tmp/enc && /tmp/enc/bin/pip install pillow av numpy
  /tmp/enc/bin/python website/tools/make_hero_film.py "<Lightbound Brand Kit dir>" && /tmp/enc/bin/python website/tools/make_hero_avif.py
"""
import sys
from pathlib import Path

import av
import numpy as np
from PIL import Image

KIT, MEDIA = Path(sys.argv[1]), Path(__file__).resolve().parents[1] / "public" / "assets" / "media"
# Shares of the frame: the last row above the cut, how far below it the ring takes to reach full light, how fast the disk's own
# glow dies away under it, and the columns the ring spans.
CUT, FADE, GLOW, LEFT, RIGHT = 0.5665, 0.10, 0.018, 0.27, 0.73
SKY, TINT = np.array([8.0, 8.0, 8.0]), np.array([1.0, 1.45, 0.8])  # the render's black; dim light stays violet, not grey

def soften(rgb):
    h, w = rgb.shape[:2]
    y0, x = round(h * CUT), slice(round(w * LEFT), round(w * RIGHT))
    below = rgb[y0:, x].astype(float)
    y = np.arange(below.shape[0])[:, None, None] / h
    glow = SKY + (below[:1] - SKY) * np.exp(-y / GLOW)  # the disk's glow, carried on down past the cut
    t = np.clip(y / FADE, 0, 1)
    out = rgb.copy()
    out[y0:, x] = (glow + (below - glow) * (t * t * (3 - 2 * t)) ** TINT).clip(0, 255)
    return out

with av.open(str(KIT / "animations" / "lightbound-blackhole-1080p.mp4")) as src, av.open(str(MEDIA / "blackhole-720p.mp4"), "w", options={"movflags": "faststart"}) as out:
    film = out.add_stream("libx264", rate=30)
    film.codec_context.width, film.codec_context.height, film.codec_context.pix_fmt = 1280, 720, "yuv420p"
    film.codec_context.options = {"crf": "25", "preset": "veryslow", "profile": "high"}
    for i, frame in enumerate(src.decode(video=0)):
        image = Image.fromarray(soften(frame.to_ndarray(format="rgb24")))
        if i == 0:
            image.resize((1600, 900), Image.LANCZOS).save(MEDIA / "blackhole-poster.jpg", quality=80, optimize=True, progressive=True)
        for packet in film.encode(av.VideoFrame.from_image(image.resize((1280, 720), Image.LANCZOS))):
            out.mux(packet)
    for packet in film.encode():
        out.mux(packet)
for name in ("blackhole-720p.mp4", "blackhole-poster.jpg"):
    print(name, (MEDIA / name).stat().st_size, "bytes")
