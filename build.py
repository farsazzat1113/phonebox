#!/usr/bin/env python3
"""Inline the app icons into the worker bundle.

Reads worker.tpl.js (the source with __ICON192__ / __ICON512__ / __ICON180__
placeholders) and writes worker.js, which is what gets deployed.

Requires Pillow:  pip install pillow
"""
from PIL import Image, ImageDraw
import base64
import io
import os

HERE = os.path.dirname(os.path.abspath(__file__))


def icon(size, full_bleed=False):
    img = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    s = size
    if full_bleed:
        d.rectangle([0, 0, s - 1, s - 1], fill=(47, 124, 246, 255))
    else:
        d.rounded_rectangle([0, 0, s - 1, s - 1], radius=int(s * 0.22), fill=(47, 124, 246, 255))
    w = (255, 255, 255, 255)
    d.ellipse([s * 0.20, s * 0.34, s * 0.46, s * 0.60], fill=w)
    d.ellipse([s * 0.36, s * 0.22, s * 0.68, s * 0.54], fill=w)
    d.ellipse([s * 0.56, s * 0.36, s * 0.80, s * 0.60], fill=w)
    d.rounded_rectangle([s * 0.22, s * 0.47, s * 0.78, s * 0.60], radius=s * 0.065, fill=w)
    ax = s * 0.50
    d.rectangle([ax - s * 0.035, s * 0.64, ax + s * 0.035, s * 0.75], fill=w)
    d.polygon([(ax - s * 0.09, s * 0.73), (ax + s * 0.09, s * 0.73), (ax, s * 0.84)], fill=w)
    return img


def b64(img):
    buf = io.BytesIO()
    img.save(buf, format='PNG', optimize=True)
    return base64.b64encode(buf.getvalue()).decode()


def main():
    tpl = open(os.path.join(HERE, 'worker.tpl.js')).read()
    out = (tpl
           .replace('__ICON192__', b64(icon(192)))
           .replace('__ICON512__', b64(icon(512)))
           .replace('__ICON180__', b64(icon(180, True))))
    open(os.path.join(HERE, 'worker.js'), 'w').write(out)
    print('wrote worker.js (%d bytes)' % len(out))


if __name__ == '__main__':
    main()
