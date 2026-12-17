#!/usr/bin/env python3
"""Add an orthophoto layer to a prepared stereo pair, for the viewer's linked map
and its "ortho over stereo" blend.

The ortho is cut to the pair's ground footprint, reprojected to the pair's CRS
(north up), and written as a JPEG tile pyramid next to the pair's left/right
pyramids. meta.json gets an entry in "orthos". Run it again with another --name
to add a second layer (for example colour infrared from bands 4,1,2).

    python3 add_ortho.py PAIR_DIR ORTHO [ORTHO ...] [--name "2023 orthos"]
        [--bands 1,2,3] [--res 0.15] [--pad 40] [--tile 512] [--quality 80]

ORTHO is any raster GDAL reads (GeoTIFF, COG, JPEG 2000, VRT), in any CRS.
For MassGIS orthos pass the JP2 tiles that cover the pair, e.g. 19TBG835815.jp2
(EPSG:6348, 15 cm, bands red, green, blue, near infrared).
"""
import argparse, json, math, os, re, shutil, sys
import numpy as np

try:
    import rasterio
    from rasterio.warp import reproject, Resampling, transform_bounds
    from rasterio.transform import from_origin
except ImportError:
    sys.exit("add_ortho.py needs rasterio: pip install rasterio")
from PIL import Image


def footprint(meta, pad):
    """Ground bbox (frame CRS) of the left image area, at the parallax-grid surface."""
    g = meta["geometry"]; R = np.array(g["R"]); C1 = np.array(g["C1"]); f = g["f"]; B = g["B"]
    L = meta["left"]; dg = meta.get("disparity_grid")

    def disp(u, v):
        if not dg:
            return meta["parallax_median"]
        x = min(max((u - dg["u0"]) / dg["cell"], 0), dg["nx"] - 1)
        y = min(max((v - dg["v0"]) / dg["cell"], 0), dg["ny"] - 1)
        return dg["values"][int(round(y)) * dg["nx"] + int(round(x))]

    pts = []
    for t in np.linspace(0, 1, 9):
        for (u, v) in [(L["u0"] + t * L["w"], L["v0"]), (L["u0"] + t * L["w"], L["v0"] + L["h"]),
                       (L["u0"], L["v0"] + t * L["h"]), (L["u0"] + L["w"], L["v0"] + t * L["h"])]:
            d = disp(u, v); w = f * B / d
            pts.append(R.T @ np.array([u * w / f, -v * w / f, -w]) + C1)
    pts = np.array(pts)
    return pts[:, 0].min() - pad, pts[:, 1].min() - pad, pts[:, 0].max() + pad, pts[:, 1].max() + pad


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("pair"); ap.add_argument("ortho", nargs="+")
    ap.add_argument("--name", default=None, help="layer name shown in the viewer")
    ap.add_argument("--bands", default="1,2,3", help="source bands for red,green,blue (e.g. 4,1,2 for colour infrared)")
    ap.add_argument("--res", type=float, default=None, help="output pixel size in metres (default: the pair's GSD, at least 0.1)")
    ap.add_argument("--pad", type=float, default=40, help="metres added around the pair's footprint")
    ap.add_argument("--tile", type=int, default=512); ap.add_argument("--quality", type=int, default=80)
    ap.add_argument("--stretch", action="store_true", help="2-98%% contrast stretch per band (for 16-bit or dull sources)")
    a = ap.parse_args()

    mp = os.path.join(a.pair, "meta.json"); meta = json.load(open(mp))
    if meta.get("mode") != "eo" or "geometry" not in meta:
        sys.exit("The pair needs camera orientation (it was prepared without --eo), so the ortho cannot be placed.")
    crs = meta["crs"]
    res = a.res or max(0.1, round(meta.get("height", {}).get("gsd_m", 0.2), 2))
    x0, y0, x1, y1 = footprint(meta, a.pad)
    x0 = math.floor(x0 / res) * res; y1 = math.ceil(y1 / res) * res
    W = int(math.ceil((x1 - x0) / res)); H = int(math.ceil((y1 - y0) / res)); y0 = y1 - H * res
    T = from_origin(x0, y1, res, res)
    bands = [int(b) for b in a.bands.split(",")]
    print(f"footprint {x0:.1f},{y0:.1f} .. {x0 + W*res:.1f},{y1:.1f} {crs}; {W}x{H} px at {res} m")

    out = np.zeros((3, H, W), np.float32); cover = np.zeros((H, W), np.float32)
    used = []
    for p in a.ortho:
        with rasterio.open(p) as s:
            bx = transform_bounds(crs, s.crs, x0, y0, x0 + W * res, y1, densify_pts=21)
            sb = s.bounds
            if bx[2] < sb.left or bx[0] > sb.right or bx[3] < sb.bottom or bx[1] > sb.top:
                print(f"  {os.path.basename(p)}: outside the footprint, skipped"); continue
            for i, b in enumerate(bands):
                tmp = np.zeros((H, W), np.float32)
                reproject(rasterio.band(s, b), tmp, dst_transform=T, dst_crs=crs, resampling=Resampling.bilinear, dst_nodata=0)
                if i == 0:
                    m = np.zeros((H, W), np.float32)
                    mask = s.dataset_mask() if s.count < 4 or s.colorinterp[3] == rasterio.enums.ColorInterp.alpha else None
                    if mask is not None:
                        reproject(mask.astype(np.float32), m, src_transform=s.transform, src_crs=s.crs, dst_transform=T, dst_crs=crs,
                                  resampling=Resampling.nearest, dst_nodata=0)
                    else:
                        ones = np.ones((s.height, s.width), np.float32)
                        reproject(ones, m, src_transform=s.transform, src_crs=s.crs, dst_transform=T, dst_crs=crs,
                                  resampling=Resampling.nearest, dst_nodata=0)
                    take = (m > 0) & (cover == 0)
                out[i][take] = tmp[take]
            cover[take] = 1; used.append(os.path.basename(p))
            print(f"  {os.path.basename(p)}: {int(take.sum())} px")
    if not used:
        sys.exit("None of the ortho files cover the pair.")
    print(f"coverage {cover.mean()*100:.1f}%")

    if a.stretch or out.max() > 255:
        for i in range(3):
            v = out[i][cover > 0]; lo, hi = np.percentile(v, [2, 98]); out[i] = (out[i] - lo) / max(hi - lo, 1e-6) * 255
    img = np.clip(out, 0, 255).astype(np.uint8).transpose(1, 2, 0)
    img[cover == 0] = (17, 17, 18)

    name = a.name or ("Ortho" + ("" if bands == [1, 2, 3] else f" bands {a.bands}"))
    slug = re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_") or "ortho"
    folder = "ortho_" + slug; od = os.path.join(a.pair, folder)
    if os.path.isdir(od):
        shutil.rmtree(od)
    levels = []; k = 0; im = Image.fromarray(img)
    while True:
        w, h = im.size; nx = math.ceil(w / a.tile); ny = math.ceil(h / a.tile)
        os.makedirs(os.path.join(od, str(k)), exist_ok=True)
        for ty in range(ny):
            for tx in range(nx):
                im.crop((tx * a.tile, ty * a.tile, min(w, (tx + 1) * a.tile), min(h, (ty + 1) * a.tile))).save(
                    os.path.join(od, str(k), f"{tx}_{ty}.jpg"), quality=a.quality, optimize=True)
        levels.append({"w": w, "h": h, "nx": nx, "ny": ny})
        if nx == 1 and ny == 1:
            break
        im = im.resize((max(1, w // 2), max(1, h // 2)), Image.LANCZOS); k += 1

    entry = {"name": name, "path": folder, "x0": x0, "y1": y1, "res": res, "w": W, "h": H, "tile": a.tile,
             "levels": levels, "bands": bands, "sources": used}
    meta["orthos"] = [o for o in meta.get("orthos", []) if o.get("path") != folder] + [entry]
    json.dump(meta, open(mp, "w"))
    n = sum(L["nx"] * L["ny"] for L in levels)
    print(f"wrote {n} tiles in {len(levels)} levels to {od}; meta.json now has {len(meta['orthos'])} ortho layer(s)")


if __name__ == "__main__":
    main()
