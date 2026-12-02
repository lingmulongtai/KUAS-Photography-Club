"""Generate gallery thumbnails (public/thumbs/<slug>/<name>.webp) for every published roll photo.

Short side 440 px, WebP q72. Run `python tools/make-gallery-thumbs.py` after adding photos; up-to-date\nthumbs are skipped and thumbs of removed photos are deleted. Pages fall back to the full photo\n(src/lib/thumbs.ts) when a thumbnail is missing. Requires Pillow.
"""
import glob
import os
import sys

from PIL import Image, ImageOps

WORKTREE = sys.argv[1] if len(sys.argv) > 1 else os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PHOTOS = os.path.join(WORKTREE, "public", "photos")
THUMBS = os.path.join(WORKTREE, "public", "thumbs")
SHORT = 440

made = skipped = 0
total = 0
for src in sorted(glob.glob(os.path.join(PHOTOS, "*", "*.jpg"))):
    slug = os.path.basename(os.path.dirname(src))
    if slug == "samples":
        continue
    name = os.path.splitext(os.path.basename(src))[0] + ".webp"
    dst = os.path.join(THUMBS, slug, name)
    if os.path.exists(dst) and os.path.getmtime(dst) >= os.path.getmtime(src):
        skipped += 1
        total += os.path.getsize(dst)
        continue
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    im = ImageOps.exif_transpose(Image.open(src)).convert("RGB")
    w, h = im.size
    scale = SHORT / min(w, h)
    if scale < 1:
        im = im.resize((round(w * scale), round(h * scale)), Image.LANCZOS)
    im.save(dst, "WEBP", quality=72, method=6)
    made += 1
    total += os.path.getsize(dst)

# remove thumbs whose source photo no longer exists
removed = 0
for t in glob.glob(os.path.join(THUMBS, "*", "*.webp")):
    slug = os.path.basename(os.path.dirname(t))
    if not os.path.exists(os.path.join(PHOTOS, slug, os.path.splitext(os.path.basename(t))[0] + ".jpg")):
        os.remove(t)
        removed += 1
for d in glob.glob(os.path.join(THUMBS, "*")):
    if os.path.isdir(d) and not os.listdir(d):
        os.rmdir(d)
print(f"made {made}, up to date {skipped}, removed {removed}, total {total / 1e6:.1f} MB")
