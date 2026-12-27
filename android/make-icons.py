#!/usr/bin/env python3
"""Generate the Nexus Hood Rally launcher icons with PIL.

Design: dark rounded-square (#0B0F14) with a cyan upward-trending chart
polyline and a bold "N" top-left. Outputs:
  - legacy PNGs at mdpi..xxxhdpi in res/mipmap-<dpi>/ic_launcher.png
  - adaptive-icon layers at 432px: ic_launcher_background.png (full-bleed
    dark) and ic_launcher_foreground.png (artwork inset in the safe zone)
Run: python3 make-icons.py   (writes into ./res next to this script)
"""
import os
from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
RES = os.path.join(HERE, "res")
FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"

BG = (11, 15, 20, 255)        # #0B0F14
BG_SOFT = (17, 26, 36, 255)   # subtle inner panel
CYAN = (34, 211, 238, 255)    # #22D3EE
CYAN_DIM = (34, 211, 238, 110)
WHITE = (229, 237, 245, 255)

SS = 4  # supersample factor for smooth edges


def draw_artwork(size):
    """Transparent artwork (chart line + N) drawn in a size x size canvas."""
    img = Image.new("RGBA", (size * SS, size * SS), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    s = size * SS

    # faint grid lines
    for frac in (0.38, 0.58, 0.78):
        y = s * frac
        d.line([(s * 0.10, y), (s * 0.90, y)], fill=(120, 150, 180, 28), width=max(2, s // 160))

    # upward-trending polyline with a dip (a rally, not a straight line)
    pts = [(0.12, 0.80), (0.30, 0.66), (0.44, 0.74), (0.60, 0.50), (0.74, 0.56), (0.90, 0.30)]
    xy = [(s * x, s * y) for x, y in pts]
    d.line(xy, fill=CYAN, width=max(4, s // 22), joint="curve")
    # glow pass underneath
    # (drawn after would cover; keep it simple: end dot + arrow head)
    ex, ey = xy[-1]
    r = s // 26
    d.ellipse([ex - r, ey - r, ex + r, ey + r], fill=CYAN)
    d.ellipse([ex - r // 2, ey - r // 2, ex + r // 2, ey + r // 2], fill=WHITE)
    # arrow head at the tip, pointing up-right
    ah = s // 13
    d.polygon([(ex + ah, ey - ah // 4), (ex - ah // 6, ey - ah), (ex + ah // 5, ey + ah // 2)], fill=CYAN)

    # bold "N" top-left
    try:
        font = ImageFont.truetype(FONT, int(s * 0.30))
    except Exception:
        font = ImageFont.load_default()
    d.text((s * 0.11, s * 0.06), "N", font=font, fill=WHITE)
    return img.resize((size, size), Image.LANCZOS)


def rounded_square(size, art):
    img = Image.new("RGBA", (size * SS, size * SS), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    s = size * SS
    radius = int(s * 0.22)
    d.rounded_rectangle([0, 0, s - 1, s - 1], radius=radius, fill=BG)
    d.rounded_rectangle([s * 0.045, s * 0.045, s * 0.955, s * 0.955],
                        radius=int(radius * 0.85), outline=CYAN_DIM, width=max(2, s // 90))
    img = img.resize((size, size), Image.LANCZOS)
    img.alpha_composite(art)
    return img


def full_bleed(size, art):
    img = Image.new("RGBA", (size, size), BG)
    img.alpha_composite(art)
    return img


def save(img, *path):
    p = os.path.join(RES, *path)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    img.save(p)
    print("wrote", p, img.size)


def main():
    # Legacy launcher icons (rounded square baked in)
    for dpi, size in [("mdpi", 48), ("hdpi", 72), ("xhdpi", 96),
                      ("xxhdpi", 144), ("xxxhdpi", 192)]:
        save(rounded_square(size, draw_artwork(size)), f"mipmap-{dpi}", "ic_launcher.png")

    # Adaptive layers at 432x432 (xxxhdpi adaptive size)
    big = 432
    save(full_bleed(big, Image.new("RGBA", (big, big), (0, 0, 0, 0))),
         "mipmap-xxxhdpi", "ic_launcher_background.png")
    # foreground: artwork scaled into the adaptive safe zone (~66% centre)
    art = draw_artwork(big)
    fg = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    inner = int(big * 0.72)
    art_small = art.resize((inner, inner), Image.LANCZOS)
    fg.alpha_composite(art_small, ((big - inner) // 2, (big - inner) // 2))
    save(fg, "mipmap-xxxhdpi", "ic_launcher_foreground.png")


if __name__ == "__main__":
    main()
