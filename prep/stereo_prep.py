#!/usr/bin/env python3
"""
stereo_prep.py - turn two overlapping aerial frames into an epipolar stereo pair
for the browser viewer in ../viewer/.

What it does
  1. Reads two frames (JPEG, TIFF, GeoTIFF, JP2; 8 or 16 bit; RGB, RGBN or gray).
  2. Matches features (SIFT) between them.
  3. Builds an epipolar ("normal case") geometry, in the best way the inputs allow:
       a. camera calibration + exterior orientation (EO) for both frames
          -> photogrammetric rectification, real heights and map coordinates;
       b. camera calibration only -> relative orientation from the matches,
          heights are relative (no map coordinates);
       c. nothing -> uncalibrated rectification from the matches (viewing only).
     Any residual vertical (y) parallax left by the EO is measured from the
     matches and removed with a small affine correction on the right image.
  4. Resamples both frames (lens distortion removed) into the common epipolar
     plane, keeping only the overlap, and writes JPEG tile pyramids.
  5. Writes a coarse ground-parallax grid (from the matches), so the viewer can
     drape vector overlays on the terrain and snap the 3D cursor to the ground.
  6. Optionally reprojects a vector layer (e.g. MassDEP wetlands) into the
     frame CRS for overlay.
  7. Writes meta.json plus anaglyph and side-by-side preview JPEGs.

Inputs for the orientation (pick one)
  --geom-left/--geom-right   OSSIM .geom files (NOAA / Applanix exports)
  --camera cam.json --eo eo.txt [--eo-format applanix|csv]
        cam.json: {"focal_mm": 100.5, "pixel_mm": 0.0039, "pp_mm": [0, 0],
                   "distortion": {"type": "ossim_mean_radial", "k": [k0,k1,k2,k3]},
                   "crs": "EPSG:6348"}
        (distortion optional; "type": "brown" with "k": [k1,k2,k3], "p": [p1,p2]
         in mm-based form is also accepted)
        eo.txt: Applanix "POS Exterior Orientation" text (ID E N H omega phi kappa ...)
                or CSV with header id,x,y,z,omega,phi,kappa (degrees). Rows are
                matched to the images by file name stem.
  --camera cam.json alone     relative orientation from matches
  (nothing)                   uncalibrated

Example
  python3 stereo_prep.py --left 109131.jpg --right 109133.jpg \
      --geom-left 109131.geom --geom-right 109133.geom --out pairs/vicksburg

Then serve the stereo-viewer folder (python3 -m http.server) and open
  viewer/index.html?pair=../pairs/vicksburg/meta.json

Dependencies: numpy, opencv-python-headless. Optional: pyproj (map CRS info,
lon/lat in exports), geopandas (overlay from shapefile/geodatabase), rasterio
(reading GeoTIFF/JP2 that OpenCV cannot).
"""
import argparse
import json
import math
import os
import re
import sys
import time

import numpy as np
import cv2

cv2.setNumThreads(max(1, os.cpu_count() or 1))


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


# ----------------------------------------------------------------------------
# image reading
# ----------------------------------------------------------------------------
def read_image(path, bands=None):
    """Return an 8-bit 3-channel BGR array (OpenCV order)."""
    img = cv2.imread(path, cv2.IMREAD_UNCHANGED)
    if img is None:
        try:
            import rasterio
        except ImportError:
            sys.exit(f"cannot read {path} with OpenCV; install rasterio")
        with rasterio.open(path) as ds:
            idx = bands or ([1, 2, 3] if ds.count >= 3 else [1])
            arr = ds.read(idx)
        img = np.moveaxis(arr, 0, -1)
        if img.shape[2] == 3:
            img = img[:, :, ::-1]  # RGB -> BGR
    elif bands and img.ndim == 3:
        # bands are 1-based in R,G,B order of the file; OpenCV gives BGR(A)
        rgb = img[:, :, [2, 1, 0] + list(range(3, img.shape[2]))]
        img = rgb[:, :, [b - 1 for b in bands]][:, :, ::-1]
    if img.ndim == 2:
        img = np.dstack([img] * 3)
    if img.shape[2] == 4 and not bands:
        img = img[:, :, :3]
    if img.dtype != np.uint8:
        out = np.empty(img.shape, np.uint8)
        for c in range(img.shape[2]):
            band = img[:, :, c]
            sample = band[::16, ::16]
            sample = sample[sample > 0]
            lo, hi = (np.percentile(sample, [0.5, 99.5]) if sample.size else (0, 1))
            out[:, :, c] = np.clip((band.astype(np.float32) - lo) * 255.0 / max(hi - lo, 1e-6), 0, 255)
        img = out
    return np.ascontiguousarray(img)


# ----------------------------------------------------------------------------
# camera model
# ----------------------------------------------------------------------------
def rot_opk(omega, phi, kappa):
    """Mapping->image rotation, omega about x, then phi about y, then kappa about z
    (Applanix / classic photogrammetric M = R_kappa R_phi R_omega, angles in degrees)."""
    o, p, k = map(math.radians, (omega, phi, kappa))
    Rx = np.array([[1, 0, 0], [0, math.cos(o), math.sin(o)], [0, -math.sin(o), math.cos(o)]])
    Ry = np.array([[math.cos(p), 0, -math.sin(p)], [0, 1, 0], [math.sin(p), 0, math.cos(p)]])
    Rz = np.array([[math.cos(k), math.sin(k), 0], [-math.sin(k), math.cos(k), 0], [0, 0, 1]])
    return Rz @ Ry @ Rx


class Camera:
    """Frame camera interior orientation. Image coords in mm: x right, y up,
    measured from the principal point."""

    def __init__(self, width, height, focal_mm, pixel_mm, pp_mm=(0.0, 0.0), distortion=None):
        self.w, self.h = int(width), int(height)
        self.f = float(focal_mm)
        self.pix = float(pixel_mm)
        self.pp = np.array(pp_mm, float)
        self.dist = distortion or {"type": "none"}
        self._table = None
        if self.dist.get("type") == "ossim_mean_radial":
            k = self.dist["k"]
            rmax = math.hypot(self.w, self.h) * self.pix * 0.75
            rd = np.linspace(0, rmax, 4000)
            ru = rd - (k[0] * rd + k[1] * rd ** 3 + k[2] * rd ** 5 + k[3] * rd ** 7)
            if not np.all(np.diff(ru) > 0):
                raise ValueError("distortion polynomial is not monotonic over the frame")
            self._table = (rd, ru)

    @property
    def f_px(self):
        return self.f / self.pix

    # pixel (col,row) -> undistorted mm
    def pix_to_mm(self, c, r):
        x = (c - (self.w - 1) / 2.0) * self.pix - self.pp[0]
        y = -(r - (self.h - 1) / 2.0) * self.pix - self.pp[1]
        t = self.dist.get("type")
        if t == "ossim_mean_radial":
            k = self.dist["k"]
            rd = np.hypot(x, y)
            dr = k[0] * rd + k[1] * rd ** 3 + k[2] * rd ** 5 + k[3] * rd ** 7
            s = np.where(rd > 0, 1 - dr / np.maximum(rd, 1e-12), 1.0)
            x, y = x * s, y * s
        elif t == "brown":
            x, y = self._brown_undistort(x, y)
        return x, y

    # undistorted mm -> pixel (col,row)
    def mm_to_pix(self, x, y):
        t = self.dist.get("type")
        if t == "ossim_mean_radial":
            rd_tab, ru_tab = self._table
            ru = np.hypot(x, y)
            rd = np.interp(ru, ru_tab, rd_tab)
            s = np.where(ru > 0, rd / np.maximum(ru, 1e-12), 1.0)
            x, y = x * s, y * s
        elif t == "brown":
            x, y = self._brown_distort(x, y)
        c = (x + self.pp[0]) / self.pix + (self.w - 1) / 2.0
        r = -(y + self.pp[1]) / self.pix + (self.h - 1) / 2.0
        return c, r

    def _brown_distort(self, x, y):
        k = list(self.dist.get("k", [0, 0, 0])) + [0, 0, 0]
        p = list(self.dist.get("p", [0, 0])) + [0, 0]
        r2 = x * x + y * y
        rad = 1 + k[0] * r2 + k[1] * r2 ** 2 + k[2] * r2 ** 3
        xd = x * rad + 2 * p[0] * x * y + p[1] * (r2 + 2 * x * x)
        yd = y * rad + p[0] * (r2 + 2 * y * y) + 2 * p[1] * x * y
        return xd, yd

    def _brown_undistort(self, xd, yd):
        x, y = xd.copy(), yd.copy()
        for _ in range(8):
            xx, yy = self._brown_distort(x, y)
            x, y = x - (xx - xd), y - (yy - yd)
        return x, y

    def to_json(self):
        return {"width": self.w, "height": self.h, "focal_mm": self.f, "pixel_mm": self.pix,
                "pp_mm": self.pp.tolist(), "distortion": self.dist}


def read_geom(path):
    g = {}
    for line in open(path):
        if ":" in line:
            k, v = line.split(":", 1)
            g[k.strip()] = v.strip()
    w = int(g.get("number_samples", 0)) or int(g["rect"].split()[2]) + 1
    h = int(g.get("number_lines", 0)) or int(g["rect"].split()[3]) + 1
    pix = float(g["pixel_size"].split()[0])
    dist = {"type": "none"}
    if g.get("distortion.type") == "ossimMeanRadialLensDistortion":
        dist = {"type": "ossim_mean_radial", "k": [float(g[f"distortion.k{i}"]) for i in range(4)]}
    cam = Camera(w, h, float(g["focal_length"]), pix,
                 [float(v) for v in g.get("principal_point", "0 0").split()], dist)
    X, Y, Z = map(float, g["utm_platform_position"].split()[:3])
    eo = {"X": X, "Y": Y, "Z": Z, "omega": float(g["omega"]), "phi": float(g["phi"]),
          "kappa": float(g["kappa"])}
    zone = int(g.get("utm_zone", 0))
    north = g.get("utm_hemisphere", "N").upper().startswith("N")
    crs = f"EPSG:{(26900 + zone) if north else (32700 + zone)}" if zone else None  # NAD83 UTM
    return cam, eo, crs


def read_eo_table(path, fmt):
    rows = {}
    if fmt == "csv":
        import csv
        with open(path) as fh:
            for row in csv.DictReader(fh):
                r = {k.lower().strip(): v for k, v in row.items()}
                rows[r["id"].strip()] = {"X": float(r["x"]), "Y": float(r["y"]), "Z": float(r["z"]),
                                         "omega": float(r["omega"]), "phi": float(r["phi"]),
                                         "kappa": float(r["kappa"])}
    else:  # applanix text
        for line in open(path):
            p = line.split()
            if len(p) >= 9 and re.match(r"^[A-Za-z0-9_\-]+$", p[0]):
                try:
                    vals = [float(v) for v in p[1:9]]
                except ValueError:
                    continue
                rows[p[0]] = {"X": vals[2], "Y": vals[3], "Z": vals[4], "omega": vals[5],
                              "phi": vals[6], "kappa": vals[7]}
    return rows


def find_eo(rows, image_path):
    stem = os.path.splitext(os.path.basename(image_path))[0]
    if stem in rows:
        return rows[stem]
    for k, v in rows.items():
        if stem.startswith(k) or k.startswith(stem):
            return v
    sys.exit(f"no EO row matches image {stem}")


# ----------------------------------------------------------------------------
# matching
# ----------------------------------------------------------------------------
def match_features(img1, img2, max_dim=3200, nfeat=40000):
    s = min(1.0, max_dim / max(img1.shape[:2]))
    g1 = cv2.cvtColor(cv2.resize(img1, None, fx=s, fy=s, interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
    g2 = cv2.cvtColor(cv2.resize(img2, None, fx=s, fy=s, interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
    clahe = cv2.createCLAHE(2.0, (8, 8))
    g1, g2 = clahe.apply(g1), clahe.apply(g2)
    sift = cv2.SIFT_create(nfeatures=nfeat)
    k1, d1 = sift.detectAndCompute(g1, None)
    k2, d2 = sift.detectAndCompute(g2, None)
    flann = cv2.FlannBasedMatcher({"algorithm": 1, "trees": 5}, {"checks": 64})
    raw = flann.knnMatch(d1, d2, k=2)
    good = [m for m, n in (p for p in raw if len(p) == 2) if m.distance < 0.75 * n.distance]
    p1 = np.float64([k1[m.queryIdx].pt for m in good]) / s
    p2 = np.float64([k2[m.trainIdx].pt for m in good]) / s
    log(f"features {len(k1)}/{len(k2)}, ratio-test matches {len(good)} (matching scale {s:.3f})")
    if len(good) < 30:
        sys.exit("too few matches; are the frames overlapping?")
    F, mask = cv2.findFundamentalMat(p1, p2, cv2.FM_RANSAC, 1.5 / s, 0.999, 20000)
    mask = mask.ravel().astype(bool)
    log(f"fundamental-matrix inliers {mask.sum()}")
    return p1[mask], p2[mask], F, s


# ----------------------------------------------------------------------------
# epipolar geometry
# ----------------------------------------------------------------------------
class CalibratedPair:
    """Normal-case epipolar geometry. Plane coords (U,V) of image i are pixels
    of a virtual camera at C_i with rotation R_rect and focal f (px):
    U right, V down, origin at the principal point."""

    def __init__(self, cams, Ms, Cs, f_rect):
        self.cams, self.Ms, self.Cs = cams, [np.asarray(M) for M in Ms], [np.asarray(C, float) for C in Cs]
        x = self.Cs[1] - self.Cs[0]
        self.B = float(np.linalg.norm(x))
        x = x / self.B
        z = sum(M.T @ np.array([0.0, 0.0, 1.0]) for M in self.Ms)  # camera +z (backward) in object
        z = z - (z @ x) * x
        z /= np.linalg.norm(z)
        y = np.cross(z, x)
        self.R = np.vstack([x, y, z])
        self.f = float(f_rect)
        self.yfix = np.zeros(3)  # right image V correction: V' = V + a + b*U + c*V

    def raw_to_plane(self, i, c, r):
        cam, M = self.cams[i], self.Ms[i]
        x, y = cam.pix_to_mm(np.asarray(c, float), np.asarray(r, float))
        v = np.stack([x, y, np.full_like(x, -cam.f)])
        d = M.T @ v.reshape(3, -1)
        p = self.R @ d
        U = self.f * p[0] / -p[2]
        V = -self.f * p[1] / -p[2]
        U, V = U.reshape(np.shape(x)), V.reshape(np.shape(x))
        if i == 1:
            a, b, cc = self.yfix
            V = V + a + b * U + cc * V
        return U, V

    def plane_to_raw(self, i, U, V):
        U = np.asarray(U, float)
        V = np.asarray(V, float)
        if i == 1:
            a, b, cc = self.yfix
            V = (V - a - b * U) / (1 + cc)
        ray = np.stack([U / self.f, -V / self.f, -np.ones_like(U)]).reshape(3, -1)
        d = self.R.T @ ray
        p = self.Ms[i] @ d
        cam = self.cams[i]
        x = -cam.f * p[0] / p[2]
        y = -cam.f * p[1] / p[2]
        c, r = cam.mm_to_pix(x, y)
        return c.reshape(U.shape), r.reshape(U.shape)

    def model_point(self, U, V, d):
        """3D point (object frame) from left plane coords and disparity."""
        w = self.f * self.B / d
        pc = np.stack([U * w / self.f, -V * w / self.f, -w])
        return (self.R.T @ pc.reshape(3, -1)).T + self.Cs[0]


class UncalibratedPair:
    """Fallback: homographies from cv2.stereoRectifyUncalibrated."""

    def __init__(self, H1, H2):
        self.H = [H1, H2]
        self.Hi = [np.linalg.inv(H1), np.linalg.inv(H2)]
        self.yfix = np.zeros(3)

    @staticmethod
    def _apply(H, x, y):
        x, y = np.asarray(x, float), np.asarray(y, float)
        w = H[2, 0] * x + H[2, 1] * y + H[2, 2]
        return (H[0, 0] * x + H[0, 1] * y + H[0, 2]) / w, (H[1, 0] * x + H[1, 1] * y + H[1, 2]) / w

    def raw_to_plane(self, i, c, r):
        U, V = self._apply(self.H[i], c, r)
        if i == 1:
            a, b, cc = self.yfix
            V = V + a + b * U + cc * V
        return U, V

    def plane_to_raw(self, i, U, V):
        U, V = np.asarray(U, float), np.asarray(V, float)
        if i == 1:
            a, b, cc = self.yfix
            V = (V - a - b * U) / (1 + cc)
        return self._apply(self.Hi[i], U, V)


def fit_yfix(geo, p1, p2, iters=3):
    """Measure vertical parallax at the matches and fit an affine correction."""
    geo.yfix = np.zeros(3)
    U1, V1 = geo.raw_to_plane(0, p1[:, 0], p1[:, 1])
    U2, V2 = geo.raw_to_plane(1, p2[:, 0], p2[:, 1])
    dy0 = V1 - V2
    keep = np.ones(len(dy0), bool)
    coef = np.zeros(3)
    for _ in range(iters):
        A = np.stack([np.ones(keep.sum()), U2[keep], V2[keep]], 1)
        coef, *_ = np.linalg.lstsq(A, dy0[keep], rcond=None)
        res = dy0 - (coef[0] + coef[1] * U2 + coef[2] * V2)
        mad = np.median(np.abs(res[keep] - np.median(res[keep]))) * 1.4826
        keep = np.abs(res) < max(3 * mad, 1.0)
    geo.yfix = coef
    U2b, V2b = geo.raw_to_plane(1, p2[:, 0], p2[:, 1])
    dy1 = V1 - V2b
    return dy0, dy1, keep, U1, V1, U2b


# ----------------------------------------------------------------------------
# rendering
# ----------------------------------------------------------------------------
def border_points(w, h, n=60):
    t = np.linspace(0, 1, n)
    xs = np.concatenate([t * (w - 1), np.full(n, w - 1), (1 - t) * (w - 1), np.zeros(n)])
    ys = np.concatenate([np.zeros(n), t * (h - 1), np.full(n, h - 1), (1 - t) * (h - 1)])
    return xs, ys


def render(geo, i, img, box, strip=512, interp=cv2.INTER_LINEAR):
    u0, v0, W, H = box
    out = np.zeros((H, W, 3), np.uint8)
    uu = np.arange(W, dtype=np.float64) + u0
    for y0 in range(0, H, strip):
        y1 = min(H, y0 + strip)
        U, V = np.meshgrid(uu, np.arange(y0, y1, dtype=np.float64) + v0)
        c, r = geo.plane_to_raw(i, U, V)
        out[y0:y1] = cv2.remap(img, c.astype(np.float32), r.astype(np.float32), interp,
                               borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0))
    return out


def write_pyramid(img, folder, tile=512, quality=88):
    os.makedirs(folder, exist_ok=True)
    levels = []
    level = 0
    cur = img
    while True:
        h, w = cur.shape[:2]
        d = os.path.join(folder, str(level))
        os.makedirs(d, exist_ok=True)
        nx, ny = math.ceil(w / tile), math.ceil(h / tile)
        for ty in range(ny):
            for tx in range(nx):
                t = cur[ty * tile:(ty + 1) * tile, tx * tile:(tx + 1) * tile]
                cv2.imwrite(os.path.join(d, f"{tx}_{ty}.jpg"), t, [cv2.IMWRITE_JPEG_QUALITY, quality])
        levels.append({"w": w, "h": h, "nx": nx, "ny": ny})
        if max(w, h) <= tile:
            break
        cur = cv2.resize(cur, ((w + 1) // 2, (h + 1) // 2), interpolation=cv2.INTER_AREA)
        level += 1
    return levels


def disparity_grid(U1, V1, d, box, cell):
    u0, v0, W, H = box
    nx, ny = max(2, math.ceil(W / cell) + 1), max(2, math.ceil(H / cell) + 1)
    gi = np.clip(np.round((U1 - u0) / cell).astype(int), 0, nx - 1)
    gj = np.clip(np.round((V1 - v0) / cell).astype(int), 0, ny - 1)
    grid = np.full((ny, nx), np.nan)
    buckets = {}
    for a, b, val in zip(gj, gi, d):
        buckets.setdefault((a, b), []).append(val)
    for (a, b), vals in buckets.items():
        if len(vals) >= 2 or True:
            grid[a, b] = float(np.median(vals))
    # nearest-neighbour fill of empty cells (water, shadows)
    known = ~np.isnan(grid)
    if known.sum() == 0:
        grid[:] = float(np.median(d))
    else:
        mask = (~known).astype(np.uint8)
        _, labels = cv2.distanceTransformWithLabels(mask, cv2.DIST_L2, 5, labelType=cv2.DIST_LABEL_PIXEL)
        idx = np.argwhere(known)
        lab_at_known = labels[known]
        lut = np.zeros(labels.max() + 1)
        lut[lab_at_known] = grid[known]
        filled = lut[labels]
        grid = np.where(known, grid, filled)
    grid = cv2.medianBlur(grid.astype(np.float32), 3)
    grid = cv2.GaussianBlur(grid, (3, 3), 0)
    return {"u0": u0, "v0": v0, "cell": cell, "nx": nx, "ny": ny,
            "values": [round(float(v), 2) for v in grid.ravel()]}


def anaglyph_dubois(left_bgr, right_bgr):
    L = left_bgr[:, :, ::-1].astype(np.float32) / 255
    R = right_bgr[:, :, ::-1].astype(np.float32) / 255
    ml = np.array([[0.456, 0.500, 0.176], [-0.040, -0.038, -0.016], [-0.015, -0.021, -0.005]])
    mr = np.array([[-0.043, -0.088, -0.002], [0.378, 0.734, -0.018], [-0.072, -0.113, 1.226]])
    out = np.clip(L @ ml.T + R @ mr.T, 0, 1)
    return (out[:, :, ::-1] * 255).astype(np.uint8)


# ----------------------------------------------------------------------------
# overlay
# ----------------------------------------------------------------------------
def load_overlay(path, dst_crs, bbox_xy):
    """Return a GeoJSON FeatureCollection in the frame CRS, clipped to bbox."""
    try:
        import geopandas as gpd
        from shapely.geometry import box as sbox
        gdf = gpd.read_file(path)
        if dst_crs and gdf.crs is not None:
            gdf = gdf.to_crs(dst_crs)
        gdf = gdf.clip(sbox(*bbox_xy))
        gdf = gdf[~gdf.geometry.is_empty]
        keep = [c for c in gdf.columns if c != "geometry"][:6]
        return json.loads(gdf[keep + ["geometry"]].to_json())
    except ImportError:
        if not path.lower().endswith((".geojson", ".json")):
            sys.exit("install geopandas to read non-GeoJSON overlays")
        fc = json.load(open(path))
        try:
            import pyproj
            tr = pyproj.Transformer.from_crs("EPSG:4326", dst_crs, always_xy=True)

            def walk(c):
                if isinstance(c[0], (int, float)):
                    x, y = tr.transform(c[0], c[1])
                    return [x, y] + list(c[2:])
                return [walk(cc) for cc in c]
            for ft in fc["features"]:
                ft["geometry"]["coordinates"] = walk(ft["geometry"]["coordinates"])
        except ImportError:
            pass
        return fc


# ----------------------------------------------------------------------------
def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--left", required=True)
    ap.add_argument("--right", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--name", default=None)
    ap.add_argument("--geom-left")
    ap.add_argument("--geom-right")
    ap.add_argument("--camera", help="camera JSON (focal_mm, pixel_mm, pp_mm, distortion, crs)")
    ap.add_argument("--eo", help="EO table (Applanix text or CSV)")
    ap.add_argument("--eo-format", default="applanix", choices=["applanix", "csv"])
    ap.add_argument("--crs", help="CRS of the EO coordinates, e.g. EPSG:6348")
    ap.add_argument("--bands", help="1-based band order to show as RGB, e.g. 4,1,2 for CIR")
    ap.add_argument("--tile", type=int, default=512)
    ap.add_argument("--quality", type=int, default=88)
    ap.add_argument("--scale", type=float, default=1.0, help="output scale (0.5 = half resolution)")
    ap.add_argument("--full", action="store_true", help="keep whole frames, not just the overlap")
    ap.add_argument("--crop", help="crop of the left epipolar image: x0,y0,w,h in overlap pixels")
    ap.add_argument("--overlay", help="vector file to drape (any OGR format with geopandas)")
    ap.add_argument("--swap", action="store_true", help="swap left/right")
    ap.add_argument("--preview-max", type=int, default=2400)
    a = ap.parse_args()

    if a.swap:
        a.left, a.right = a.right, a.left
        a.geom_left, a.geom_right = a.geom_right, a.geom_left
    bands = [int(b) for b in a.bands.split(",")] if a.bands else None
    os.makedirs(a.out, exist_ok=True)
    t0 = time.time()
    log("reading", a.left)
    img1 = read_image(a.left, bands)
    log("reading", a.right)
    img2 = read_image(a.right, bands)
    log("sizes", img1.shape, img2.shape)

    cams, eos, crs = None, None, a.crs
    if a.geom_left and a.geom_right:
        c1, e1, crs1 = read_geom(a.geom_left)
        c2, e2, _ = read_geom(a.geom_right)
        cams, eos, crs = [c1, c2], [e1, e2], crs or crs1
    elif a.camera:
        cj = json.load(open(a.camera))
        crs = crs or cj.get("crs")
        cams = [Camera(im.shape[1], im.shape[0], cj["focal_mm"], cj["pixel_mm"], cj.get("pp_mm", [0, 0]),
                       cj.get("distortion")) for im in (img1, img2)]
        if a.eo:
            rows = read_eo_table(a.eo, a.eo_format)
            eos = [find_eo(rows, a.left), find_eo(rows, a.right)]
    if cams:
        for c, im in zip(cams, (img1, img2)):
            if (c.w, c.h) != (im.shape[1], im.shape[0]):
                sys.exit(f"camera size {c.w}x{c.h} != image size {im.shape[1]}x{im.shape[0]}")

    p1, p2, F, ms = match_features(img1, img2)

    mode = "uncalibrated"
    if cams and eos:
        mode = "eo"
        Ms = [rot_opk(e["omega"], e["phi"], e["kappa"]) for e in eos]
        Cs = [np.array([e["X"], e["Y"], e["Z"]]) for e in eos]
        geo = CalibratedPair(cams, Ms, Cs, cams[0].f_px * a.scale)
    elif cams:
        mode = "relative"
        K = np.array([[cams[0].f_px, 0, (cams[0].w - 1) / 2], [0, cams[0].f_px, (cams[0].h - 1) / 2], [0, 0, 1]])
        # undistort points into ideal pixels first
        def ideal(cam, p):
            x, y = cam.pix_to_mm(p[:, 0], p[:, 1])
            return np.stack([x / cam.pix + (cam.w - 1) / 2, -y / cam.pix + (cam.h - 1) / 2], 1)
        q1, q2 = ideal(cams[0], p1), ideal(cams[1], p2)
        # OpenCV camera: x right, y down, z forward. Ours: x right, y up, z backward.
        E, m = cv2.findEssentialMat(q1, q2, K, cv2.RANSAC, 0.999, 1.0)
        _, Rcv, tcv, m2 = cv2.recoverPose(E, q1, q2, K, mask=m)
        flip = np.diag([1.0, -1.0, -1.0])
        M1 = np.eye(3)
        # object frame = left camera (ours). x_cam2_cv = Rcv x_cam1_cv + t
        M2 = flip @ Rcv @ flip
        C2 = -(M2.T @ (flip @ tcv.ravel()))
        geo = CalibratedPair(cams, [M1, M2], [np.zeros(3), C2], cams[0].f_px * a.scale)
    else:
        h, w = img1.shape[:2]
        ok, H1, H2 = cv2.stereoRectifyUncalibrated(p1, p2, F, (w, h))
        if not ok:
            sys.exit("uncalibrated rectification failed")
        S = np.diag([a.scale, a.scale, 1.0])
        geo = UncalibratedPair(S @ H1, S @ H2)
    log("geometry:", mode)

    dy0, dy1, keep, U1, V1, U2 = fit_yfix(geo, p1, p2)
    disp = U1 - U2
    good = keep & np.isfinite(disp)
    log(f"y-parallax before correction: median {np.median(dy0):.2f} px, RMS {np.sqrt(np.mean(dy0**2)):.2f} px")
    log(f"y-parallax after correction:  RMS {np.sqrt(np.mean(dy1[good]**2)):.2f} px "
        f"(95% |dy| < {np.percentile(np.abs(dy1[good]), 95):.2f} px), correction {np.round(geo.yfix, 6).tolist()}")
    if mode == "eo" and np.sqrt(np.mean(dy0 ** 2)) > 200:
        log("WARNING: large y-parallax from the EO; check the angle convention / units / CRS")
    if mode != "uncalibrated" and np.median(disp[good]) < 0:
        log("WARNING: negative parallax; the frames may be in the wrong order (try --swap)")

    # bounding boxes in the plane
    boxes = []
    for i, im in enumerate((img1, img2)):
        bx, by = border_points(im.shape[1], im.shape[0])
        U, V = geo.raw_to_plane(i, bx, by)
        boxes.append((U.min(), V.min(), U.max(), V.max()))
    d_med = float(np.median(disp[good]))
    if a.full:
        b1, b2 = boxes
    else:
        # overlap in left-plane coordinates (right box shifted by the median parallax)
        l, t, r, b = boxes[0]
        l2, t2, r2, b2_ = boxes[1]
        ov = (max(l, l2 + d_med), max(t, t2), min(r, r2 + d_med), min(b, b2_))
        if ov[0] >= ov[2] or ov[1] >= ov[3]:
            sys.exit("frames do not overlap")
        if a.crop:
            x0, y0, w, h = [float(v) for v in a.crop.split(",")]
            ov = (ov[0] + x0, ov[1] + y0, min(ov[2], ov[0] + x0 + w), min(ov[3], ov[1] + y0 + h))
        margin = 0.03 * (ov[2] - ov[0])
        b1 = (ov[0] - margin, ov[1], ov[2] + margin, ov[3])
        b2 = (ov[0] - margin - d_med, ov[1], ov[2] + margin - d_med, ov[3])
    box1 = (int(math.floor(b1[0])), int(math.floor(b1[1])), int(b1[2] - b1[0]), int(b1[3] - b1[1]))
    box2 = (int(math.floor(b2[0])), int(math.floor(b2[1])), int(b2[2] - b2[0]), int(b2[3] - b2[1]))
    log("epipolar image sizes", box1[2:], box2[2:])

    # heights
    height = None
    if mode == "eo":
        P = geo.model_point(U1[good], V1[good], disp[good])
        z = P[:, 2]
        height = {"z_median": float(np.median(z)), "z_p5": float(np.percentile(z, 5)),
                  "z_p95": float(np.percentile(z, 95))}
        log(f"triangulated heights at matches: median {height['z_median']:.1f}, "
            f"5-95% {height['z_p5']:.1f} .. {height['z_p95']:.1f} (EO height units)")
        planimetric = geo.f * 0 + np.median(geo.Cs[0][2] - z)
        gsd = planimetric / geo.f
        height["gsd_m"] = float(gsd)
        height["base_height_ratio"] = float(geo.B / planimetric)
        log(f"flying height above ground ~{planimetric:.0f}, base {geo.B:.0f}, B/H {geo.B / planimetric:.2f}, "
            f"epipolar GSD ~{gsd:.3f}")

    # disparity grid
    grid = disparity_grid(U1[good], V1[good], disp[good], box1, cell=max(64, int(max(box1[2:]) / 96)))

    # render
    out_imgs = []
    for i, (im, box) in enumerate(((img1, box1), (img2, box2))):
        log(f"resampling {'left' if i == 0 else 'right'} image")
        out_imgs.append(render(geo, i, im, box))
    del img1, img2

    for name, im in zip(("left", "right"), out_imgs):
        log(f"writing {name} tiles")
        levels = write_pyramid(im, os.path.join(a.out, name), a.tile, a.quality)
        if name == "left":
            lv1 = levels
        else:
            lv2 = levels

    # previews
    s = min(1.0, a.preview_max / max(out_imgs[0].shape[:2]))
    L = cv2.resize(out_imgs[0], None, fx=s, fy=s, interpolation=cv2.INTER_AREA)
    R = cv2.resize(out_imgs[1], (L.shape[1], L.shape[0]), interpolation=cv2.INTER_AREA)
    cv2.imwrite(os.path.join(a.out, "preview_anaglyph.jpg"), anaglyph_dubois(L, R), [cv2.IMWRITE_JPEG_QUALITY, 90])
    cv2.imwrite(os.path.join(a.out, "preview_sbs.jpg"), np.hstack([L, R]), [cv2.IMWRITE_JPEG_QUALITY, 88])

    meta = {
        "version": 1,
        "name": a.name or os.path.basename(os.path.normpath(a.out)),
        "created": time.strftime("%Y-%m-%d %H:%M:%S"),
        "mode": mode,
        "crs": crs if mode == "eo" else None,
        "source": {"left": os.path.basename(a.left), "right": os.path.basename(a.right)},
        "tile": a.tile,
        "left": {"u0": box1[0], "v0": box1[1], "w": box1[2], "h": box1[3], "levels": lv1, "path": "left"},
        "right": {"u0": box2[0], "v0": box2[1], "w": box2[2], "h": box2[3], "levels": lv2, "path": "right"},
        "parallax_median": d_med,
        "parallax_p5": float(np.percentile(disp[good], 5)),
        "parallax_p95": float(np.percentile(disp[good], 95)),
        "y_parallax_rms": float(np.sqrt(np.mean(dy1[good] ** 2))),
        "matches": int(good.sum()),
        "disparity_grid": grid,
    }
    if mode in ("eo", "relative"):
        meta["geometry"] = {"f": geo.f, "B": geo.B, "R": geo.R.tolist(), "C1": geo.Cs[0].tolist(),
                            "camera": cams[0].to_json()}
        if eos:
            meta["eo"] = {"left": eos[0], "right": eos[1]}
    if height:
        meta["height"] = height
    if mode == "eo" and a.overlay:
        corners = np.array([[box1[0], box1[1]], [box1[0] + box1[2], box1[1]],
                            [box1[0] + box1[2], box1[1] + box1[3]], [box1[0], box1[1] + box1[3]]], float)
        P = geo.model_point(corners[:, 0], corners[:, 1], np.full(4, d_med))
        pad = 200.0
        bb = (P[:, 0].min() - pad, P[:, 1].min() - pad, P[:, 0].max() + pad, P[:, 1].max() + pad)
        fc = load_overlay(a.overlay, crs, bb)
        json.dump(fc, open(os.path.join(a.out, "overlay.geojson"), "w"))
        meta["overlay"] = "overlay.geojson"
        log(f"overlay features: {len(fc.get('features', []))}")
    json.dump(meta, open(os.path.join(a.out, "meta.json"), "w"), indent=1)
    log(f"done in {time.time() - t0:.0f} s -> {a.out}")


if __name__ == "__main__":
    main()
