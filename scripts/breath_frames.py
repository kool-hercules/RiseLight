"""Pre-render the kid scene's breathing frames (assets/scenes/bedroom/breath).

The chest, paws and blanket of a sleeping painting are lifted by a smooth
vertical warp: no blending of offset copies, so nothing ghosts. Writes PNG crops
of BOX at the source's scale, one per step (step 0 is the untouched painting);
encode steps 1..N to WebP, e.g. `cwebp -q 82 -m 6`. Needs numpy and Pillow.

usage: python3 scripts/breath_frames.py <painting-1024.png> <out_prefix> [amplitude_px=11] [steps=4]
"""
import sys
import numpy as np
from PIL import Image

BOX = (0.20, 0.44, 0.74, 0.81)  # u0, v0, u1, v1 of the painting


def smoothstep(x):
    x = np.clip(x, 0, 1)
    return x * x * (3 - 2 * x)


def weight(u, v):
    # Horizontal: full over the body, easing to nothing at the blanket's sides.
    wx = 1 - smoothstep((np.abs(u - 0.47) - 0.13) / 0.13)
    # Vertical: nothing above the eyes, rising through the chin and collar to
    # full over the paws and chest, easing out down the blanket to its hem.
    up = smoothstep((v - 0.49) / 0.09)
    down = 1 - smoothstep((v - 0.64) / 0.16)
    return wx * np.minimum(up, down)


def warp(src, amplitude):
    h, w, _ = src.shape
    v, u = np.mgrid[0:h, 0:w].astype(np.float64)
    d = amplitude * weight(u / w, v / h)
    sy = np.clip(v + d, 0, h - 1)  # content moves up: sample from below
    y0 = np.floor(sy).astype(int)
    y1 = np.minimum(y0 + 1, h - 1)
    f = (sy - y0)[..., None]
    cols = u.astype(int)
    return src[y0, cols] * (1 - f) + src[y1, cols] * f


if __name__ == '__main__':
    source, prefix = sys.argv[1], sys.argv[2]
    amplitude = float(sys.argv[3]) if len(sys.argv) > 3 else 11
    steps = int(sys.argv[4]) if len(sys.argv) > 4 else 4
    src = np.asarray(Image.open(source).convert('RGB')).astype(np.float64)
    h, w, _ = src.shape
    box = (round(BOX[0] * w), round(BOX[1] * h), round(BOX[2] * w), round(BOX[3] * h))
    for i in range(0, steps + 1):
        out = warp(src, amplitude * i / steps) if i else src
        im = Image.fromarray(np.clip(out + 0.5, 0, 255).astype(np.uint8))
        im.crop(box).save(f'{prefix}-{i}.png')
    print('box px', box)
