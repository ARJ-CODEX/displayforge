#!/usr/bin/env python3
"""DisplayForge icon by A.R.J. Clean flat 2D, transparent outside the frame,
glossy black only inside, gold monitor with colour bars, vivid red power
dot. No white or off-white anywhere. The frame occupies about 75% of the
canvas so circle, squircle, and rounded launcher masks never crop it."""
from PIL import Image, ImageDraw, ImageChops
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
S = 4096  # supersample canvas, downscaled for clean edges
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)
u = S / 512.0

def rr(box, r, **kw): d.rounded_rectangle([v * u for v in box], radius=r * u, **kw)

# Frame: glossy black rounded square with a gold rim, inset to ~75% (64..448).
rr([64, 64, 448, 448], 88, fill=(10, 10, 12, 255))
rr([64, 64, 448, 448], 88, outline=(212, 160, 32, 255), width=int(9 * u))
# Gloss: soft diagonal sheen, clipped strictly inside the frame.
# Alpha-composite the clipped sheen. (Pasting with a mask would replace the
# frame's alpha with the sheen's near-zero alpha and erase the frame fill.)
sheen = Image.new("RGBA", (S, S), (0, 0, 0, 0))
ImageDraw.Draw(sheen).polygon(
    [(96 * u, 448 * u), (300 * u, 64 * u), (410 * u, 64 * u), (210 * u, 448 * u)],
    fill=(255, 205, 80, 14))
mask = Image.new("L", (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle([72 * u, 72 * u, 440 * u, 440 * u], radius=82 * u, fill=255)
sheen.putalpha(ImageChops.multiply(sheen.getchannel("A"), mask))
img.alpha_composite(sheen)
d = ImageDraw.Draw(img)

# Monitor: gold bezel, dark screen, flat colour bars inside.
rr([116, 128, 396, 340], 26, fill=(230, 178, 45, 255))
rr([116, 128, 396, 340], 26, outline=(10, 10, 12, 255), width=int(6 * u))
rr([136, 148, 376, 320], 14, fill=(16, 16, 20, 255))
bars = [(232, 179, 60, 255), (224, 35, 46, 255), (246, 210, 122, 255),
        (122, 16, 22, 255), (44, 44, 52, 255)]
bar_x0, bar_x1, bar_y0, bar_y1 = 148, 364, 160, 308
bar_w = (bar_x1 - bar_x0) / len(bars)
for i, color in enumerate(bars):
    d.rectangle([(bar_x0 + i * bar_w) * u, bar_y0 * u,
                 (bar_x0 + (i + 1) * bar_w) * u, bar_y1 * u], fill=color)
# Screen inner rim so bars read as inside the monitor.
rr([136, 148, 376, 320], 14, outline=(10, 10, 12, 255), width=int(5 * u))

# Stand: gold neck and foot, vivid red power dot on the bezel.
d.rectangle([240 * u, 340 * u, 272 * u, 382 * u], fill=(230, 178, 45, 255))
rr([182, 382, 330, 406], 12, fill=(230, 178, 45, 255))
rr([182, 382, 330, 406], 12, outline=(10, 10, 12, 255), width=int(5 * u))
d.ellipse([(368 - 13) * u, (330 - 13) * u, (368 + 13) * u, (330 + 13) * u],
          fill=(216, 28, 40, 255), outline=(10, 10, 12, 255), width=int(4 * u))

master = img.resize((1024, 1024), Image.LANCZOS)
master.save(os.path.join(ROOT, "icon-1024.png"))
for size, name in [(512, "icon-512.png"), (192, "icon-192.png"),
                   (180, "apple-touch-icon.png"), (512, "icon-maskable-512.png")]:
    master.resize((size, size), Image.LANCZOS).save(os.path.join(ROOT, name))
master.resize((64, 64), Image.LANCZOS).save(
    os.path.join(ROOT, "favicon.ico"), sizes=[(16, 16), (32, 32), (48, 48), (64, 64)])

# Framing contact sheet: circle / squircle / rounded masks plus small sizes,
# on a mid-gray backdrop so transparency and cropping are visible.
sheet = Image.new("RGB", (1400, 900), (70, 70, 78))
sd = ImageDraw.Draw(sheet)
def masked(size, shape):
    im = master.resize((size, size), Image.LANCZOS)
    m = Image.new("L", (size, size), 0)
    md = ImageDraw.Draw(m)
    if shape == "circle": md.ellipse([0, 0, size, size], fill=255)
    elif shape == "squircle": md.rounded_rectangle([0, 0, size, size], radius=int(size * 0.36), fill=255)
    else: md.rounded_rectangle([0, 0, size, size], radius=int(size * 0.22), fill=255)
    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    out.paste(im, (0, 0), m)
    return out
x = 40
for shape in ["circle", "squircle", "rounded"]:
    sheet.paste(masked(300, shape), (x, 40), masked(300, shape))
    sd.text((x + 90, 355), shape, fill=(240, 220, 160))
    x += 340
x = 40
for size in [192, 128, 96, 64, 48, 32]:
    im = master.resize((size, size), Image.LANCZOS)
    sheet.paste(im, (x, 460), im)
    sd.text((x, 470 + size), f"{size}px", fill=(240, 220, 160))
    x += size + 60
sheet.save(os.path.join(ROOT, "icon-contact-sheet.png"))
print("icons written")
