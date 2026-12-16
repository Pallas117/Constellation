"""Build Safari's version of the landing film: blackhole-720p.mp4 -> blackhole-960.avif (animated, 15 fps, no sound).

Why: Safari draws a play button or a "?" when it won't autoplay a video (Low Power Mode), so there the film is an animated
image painted by site.css. Run it again whenever the film changes, and rename the file (media is cached for a week).

  python3 -m venv /tmp/enc && /tmp/enc/bin/pip install pillow av
  /tmp/enc/bin/python website/tools/make_hero_avif.py
"""
from pathlib import Path

import av

MEDIA = Path(__file__).resolve().parents[1] / "public" / "assets" / "media"
SRC, OUT = MEDIA / "blackhole-720p.mp4", MEDIA / "blackhole-960.avif"
SIZE, STEP, QUALITY = (960, 540), 2, 50  # every 2nd frame of 30 fps

with av.open(str(SRC)) as film:
    stream = film.streams.video[0]
    fps = float(stream.average_rate)
    frames = [f.to_image().resize(SIZE) for i, f in enumerate(film.decode(stream)) if i % STEP == 0]
frames[0].save(OUT, save_all=True, append_images=frames[1:], duration=round(1000 * STEP / fps), quality=QUALITY, speed=4, subsampling="4:2:0")
print(f"{OUT.name}: {OUT.stat().st_size} bytes, {len(frames)} frames")
