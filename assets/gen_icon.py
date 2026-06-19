"""Generate assets/icon.ico — a mixer/EQ-bars mark on a dark rounded square.

Run once: .venv\\Scripts\\python.exe assets\\gen_icon.py
"""
from pathlib import Path

from PIL import Image, ImageDraw

S = 256
SS = 4  # supersample for smooth edges
W = S * SS

img = Image.new("RGBA", (W, W), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

# Rounded-square background.
bg = (30, 33, 40, 255)        # #1e2128
border = (49, 54, 67, 255)    # #313643
radius = int(W * 0.22)
d.rounded_rectangle([0, 0, W - 1, W - 1], radius=radius, fill=bg, outline=border, width=SS * 3)

# Mixer / EQ bars.
accent = (79, 156, 255, 255)  # #4f9cff
green = (56, 211, 159, 255)   # #38d39f
colors = [accent, green, accent, green, accent]
heights = [0.42, 0.66, 0.50, 0.78, 0.34]  # fraction of inner height

n = len(colors)
margin = int(W * 0.20)
inner = W - 2 * margin
gap = int(inner * 0.05)
bar_w = (inner - gap * (n - 1)) // n
base_y = W - margin               # bars grow upward from here
bar_radius = bar_w // 2

x = margin
for col, h in zip(colors, heights):
    bar_h = int(inner * h)
    top = base_y - bar_h
    d.rounded_rectangle([x, top, x + bar_w, base_y], radius=bar_radius, fill=col)
    x += bar_w + gap

img = img.resize((S, S), Image.LANCZOS)

out = Path(__file__).resolve().parent / "icon.ico"
img.save(out, sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
# Also a PNG for the web app header / favicon.
img.save(out.with_name("icon.png"))
print("wrote", out)
