#!/usr/bin/env python3
"""anaglyph_snapshot.py - cut a red-cyan anaglyph (or side-by-side) picture out of a
pair prepared by stereo_prep.py, for reports, slides or a quick look.

  python3 anaglyph_snapshot.py PAIR_DIR out.jpg [--box=u0,v0,w,h] [--level 1]
                               [--parallax P] [--sbs] [--max 2000]

--box     window in left epipolar coordinates (the "epipolar u, v" the viewer shows);
          default = the whole pair
--level   pyramid level to read (0 = full resolution, 1 = half, ...)
--parallax  right-image shift in px; default = median ground parallax inside the box,
          which puts the ground at screen depth (trees pop out toward you)
"""
import argparse, json, os
import numpy as np, cv2


def mosaic(pair, eye, meta, level, x0, y0, x1, y1):
    """Read tiles of one eye at one level covering image px [x0,x1) x [y0,y1) (level-0 px)."""
    f, t = 2 ** level, meta["tile"]
    L = meta[eye]["levels"][level]
    a0, b0 = int(np.floor(x0 / f)), int(np.floor(y0 / f))
    a1, b1 = int(np.ceil(x1 / f)), int(np.ceil(y1 / f))
    out = np.zeros((b1 - b0, a1 - a0, 3), np.uint8)
    for ty in range(max(0, b0 // t), min(L["ny"] - 1, (b1 - 1) // t) + 1):
        for tx in range(max(0, a0 // t), min(L["nx"] - 1, (a1 - 1) // t) + 1):
            im = cv2.imread(os.path.join(pair, meta[eye]["path"], str(level), f"{tx}_{ty}.jpg"))
            if im is None:
                continue
            X0, Y0 = tx * t, ty * t
            sx0, sy0 = max(a0, X0), max(b0, Y0)
            sx1, sy1 = min(a1, X0 + im.shape[1]), min(b1, Y0 + im.shape[0])
            if sx1 > sx0 and sy1 > sy0:
                out[sy0 - b0:sy1 - b0, sx0 - a0:sx1 - a0] = im[sy0 - Y0:sy1 - Y0, sx0 - X0:sx1 - X0]
    return out


def dubois(L, R):
    l = L[..., ::-1].astype(np.float32) / 255; r = R[..., ::-1].astype(np.float32) / 255
    ml = np.array([[0.456, 0.500, 0.176], [-0.040, -0.038, -0.016], [-0.015, -0.021, -0.005]])
    mr = np.array([[-0.043, -0.088, -0.002], [0.378, 0.734, -0.018], [-0.072, -0.113, 1.226]])
    c = np.clip(l @ ml.T + r @ mr.T, 0, 1)
    return (c[..., ::-1] * 255 + 0.5).astype(np.uint8)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("pair"); ap.add_argument("out")
    ap.add_argument("--box"); ap.add_argument("--level", type=int, default=0)
    ap.add_argument("--parallax", type=float); ap.add_argument("--sbs", action="store_true")
    ap.add_argument("--max", type=int, default=2000)
    a = ap.parse_args()
    meta = json.load(open(os.path.join(a.pair, "meta.json")))
    Lm, Rm = meta["left"], meta["right"]
    u0, v0, w, h = map(float, a.box.split(",")) if a.box else (Lm["u0"], Lm["v0"], Lm["w"], Lm["h"])
    P = a.parallax
    if P is None:
        g = meta.get("disparity_grid")
        if g:
            V = np.array(g["values"], np.float64).reshape(g["ny"], g["nx"])
            i0, i1 = int((u0 - g["u0"]) / g["cell"]), int((u0 + w - g["u0"]) / g["cell"]) + 1
            j0, j1 = int((v0 - g["v0"]) / g["cell"]), int((v0 + h - g["v0"]) / g["cell"]) + 1
            P = float(np.median(V[max(0, j0):j1, max(0, i0):i1]))
        else:
            P = float(meta.get("parallax_median", 0))
    # left image px, and right image px for the same displayed window
    lx, ly = u0 - Lm["u0"], v0 - Lm["v0"]
    rx, ry = u0 - P - Rm["u0"], v0 - Rm["v0"]
    L = mosaic(a.pair, "left", meta, a.level, lx, ly, lx + w, ly + h)
    R = mosaic(a.pair, "right", meta, a.level, rx, ry, rx + w, ry + h)
    hh, ww = min(L.shape[0], R.shape[0]), min(L.shape[1], R.shape[1])
    L, R = L[:hh, :ww], R[:hh, :ww]
    img = np.hstack([L, np.zeros((hh, 12, 3), np.uint8), R]) if a.sbs else dubois(L, R)
    s = min(1.0, a.max / max(img.shape[:2]))
    if s < 1:
        img = cv2.resize(img, None, fx=s, fy=s, interpolation=cv2.INTER_AREA)
    cv2.imwrite(a.out, img, [cv2.IMWRITE_JPEG_QUALITY, 90])
    print(f"{a.out}: {img.shape[1]}x{img.shape[0]}, parallax {P:.1f} px")


if __name__ == "__main__":
    main()
