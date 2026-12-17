# Stereo frame viewer

A small, open-source way to look at overlapping aerial frames in 3D, the way the 2005
wetland interpreters did with a mirror stereoscope, but on a screen. Two parts:

- `prep/stereo_prep.py` turns two overlapping frames into an epipolar stereo pair
  (lens distortion removed, vertical parallax removed, tiled for fast pan and zoom).
- `viewer/` is a browser viewer (WebGL2, no install, no internet needed) with modes
  for each common kind of 3D glasses or display, a floating 3D cursor that reads
  ground height, and a wetland boundary editor with a linked ortho map beside the 3D view.
- `prep/add_ortho.py` adds an ortho layer (for example the MassGIS 15 cm tiles) to a
  prepared pair, so the editor can check boundaries against it.

Nothing leaves your computer. The viewer is plain HTML and JavaScript and reads tiles
from the folder it is served from, so the 2025 frames can stay on the MassGIS network.

```
stereo-viewer/
  prep/stereo_prep.py         make a pair (Python)
  prep/anaglyph_snapshot.py   cut a red-cyan picture out of a pair (for slides, reports)
  prep/add_ortho.py           add an ortho layer to a prepared pair (Python)
  viewer/index.html, stereo.js
  examples/vicksburg/         sample pair: NOAA frames 109131 + 109133, 14 Oct 2023,
                              with the NOAA ortho mosaic from the same flight
  examples/pictures/          sample anaglyph pictures
```

## Which glasses or display?

| Hardware | Viewer mode | Notes |
|---|---|---|
| Red-cyan paper or plastic glasses (about $1 to $10) | Anaglyph, Dubois | Works on any screen today. Colour is muted and some ghosting, but fine for checking wetland edges. Good first step. |
| Passive polarized 3D monitor or TV (row-interleaved, e.g. older LG/Zalman/Asus 3D monitors), circular polarized glasses | Row-interleaved | Full colour, cheap glasses, no flicker. Run the browser fullscreen (F) at 100% browser zoom so each image row lands on one screen row; use "Swap row / column parity" (View settings, Alignment) if depth looks inside out. |
| Mirror stereoscope on a desk, or a dual-monitor beam-splitter display (e.g. Schneider PluraView, Planar StereoMirror) | Side-by-side, full | For the beam splitter, stretch the browser across both monitors and use "Mirror left image" or "Mirror right image" (View settings, Alignment) for the monitor seen through the mirror. |
| 3D TV or 3D projector (active shutter or passive), set to its side-by-side or top-bottom 3D input | Side-by-side half or Top-bottom half | Turn the TV's 3D mode on and pick the matching format. |
| VR headset (desktop browser streamed to the headset) | Side-by-side, full | |
| No glasses | Cross-eyed side-by-side, or Wiggle | Wiggle is mainly an alignment check. |
| NVIDIA 3D Vision or other quad-buffered active shutter on a 120 Hz monitor | not possible in a browser | Browsers cannot drive quad-buffered stereo, and NVIDIA ended 3D Vision. Use ArcGIS Pro stereo mapping (Image Analyst extension), Summit Evolution, or StereoPhoto Maker for that hardware. |

My suggestion: start with red-cyan glasses to see that the frames work, and for daily
interpretation get a passive polarized 3D monitor (row-interleaved) or a PluraView-type
beam splitter if the budget allows. Both work with this viewer and with ArcGIS Pro.

## Run it

Needs Python 3.9+.

```
pip install numpy opencv-python-headless pyproj        # geopandas too, for shapefile/gdb overlays
cd stereo-viewer
python3 -m http.server 8000
```

Open http://localhost:8000/viewer/ in Chrome, Edge or Firefox. It opens the sample pair.
Open another pair with `http://localhost:8000/viewer/?pair=../pairs/NAME/meta.json`.
URL options: `&mode=rows` (or anaglyph, sbs, sbs-half, tb-half, cross, cols, checker),
`&zoom=1` (screen pixels per image pixel), `&at=u,v` (centre, in the epipolar
coordinates the info box shows).

Data, "Open two images" shows any two local images without preparation, but then you
align them by hand (View settings: rotate view, stereo window, right eye offset) and get
no heights.

## Drawing wetland boundaries

The screen has one top bar (layout, display mode, the Data menu, View settings and Help),
a tool rail on the left (Pan, Select, Area, Line, Point, Undo, Redo), and the drawing bar
at the bottom while you draw. Less used options (stereo window, swap eyes, image
adjustments, alignment) are in View settings, the slider icon at the top right.

The editor is built around one idea: interpret in 3D, check against the ortho, never
leave the app.

- **Layout.** "Split" (the default when the pair has an ortho) puts the 3D
  view and a 2D ortho map side by side on a wide screen, or one above the other on a
  phone held upright. "3D" gives the whole screen to the 3D view (use this for
  side-by-side glasses modes and mirror stereoscopes); "Map" is for checking.
- **Linked.** Pan or zoom either pane and the other follows, at the same scale and
  turned the same way (or "North up"). One cross cursor shows in both, so pointing at a
  spot on the map shows where it sits in 3D and the reverse. Click "Linked" to unlink the map so it
  moves freely; a dashed box shows where the 3D view is.
- **Ortho in 3D.** "Blend into 3D view" in View settings blends the ortho into the stereo view, draped on
  the ground surface in both eyes, so it fuses at ground depth. Useful for spotting
  where a boundary that looked right in 3D sits on the ortho.
- **Drawing.** Area (polygon), Line or Point, then pick the wetland type and how sure
  you are. Tap or click along the edge; tap the first point, press Finish, Enter or
  double-click to close. Trace (T) draws by dragging; pan with two fingers or the right
  or middle mouse button while it is on. Draw in either pane: in 3D a point goes where
  the cursor floats (on the ground when "Cursor follows ground" is on, or at a height you set
  with Alt+wheel or PgUp/PgDn); on the map it is dropped onto the same ground surface.
- **Shared edges.** New and dragged points snap to points of other features within a
  finger's width ("Snap to existing points"), so neighbouring wetland types share boundaries
  exactly. Draw upland islands as their own "Upland" area.
- **Editing.** Select (E), tap a feature. Drag a white square to move a point, drag the
  small square in the middle of an edge to add one. The panel changes type, confidence
  and note, deletes a point or the feature, and shows the area or length.
- **Undo.** Undo and Redo (Ctrl+Z, Ctrl+Y) cover every change, including Clear and Import.
- **Saving.** Work is saved in the browser as you go, one store per pair. It stays on
  that computer, so Export regularly; clearing site data loses it, and the info box
  says "not saved here" where the browser blocks storage (some embedded previews).
- **Export.** Data, "Export GeoJSON" gives GeoJSON in the frame's map CRS (with Z) or lon/lat, with `wetland_code`
  (MassDEP IT_VALC style), `wetland_type`, `confidence`, `note`, `area_m2` or
  `length_m`, `created`, `edited` and `source_pair`. Ready for ArcGIS Pro or QGIS.
- **Import to edit.** Data, "Import GeoJSON to edit" loads GeoJSON (frame CRS or lon/lat) as editable features, for
  example the 2005 MassDEP layer clipped to the pair, so an interpreter can move the old
  lines rather than start over. It reads `IT_VALC` or `wetland_code`; holes are left out
  (redraw them as Upland). "Add reference overlay" loads a layer for reference only.

Types offered (edit `CLASSES` at the top of `viewer/stereo.js` to change them): WS1, WS2,
WS3 wooded swamp (deciduous, coniferous, mixed), SS shrub swamp, DM deep marsh, M shallow
marsh/meadow/fen, BG bog, CB cranberry bog, OW open water, SM salt marsh, TF tidal flat,
BE coastal beach, D coastal dune, RS rocky intertidal shore, BA coastal bank/bluff, plus
"type not set" and Upland. Confidence draws as solid (sure), long dash (fairly sure) or
short dash (unsure) lines.

### Keys

| | |
|---|---|
| Drag, arrow keys | pan |
| Wheel, pinch, + − | zoom |
| A, L, P, E, N | area, line, point, select, pan tools |
| T | trace on or off |
| Enter or double-click | finish a feature; Esc cancels; Backspace removes its last point |
| Ctrl+Z, Ctrl+Y | undo, redo |
| Delete | delete the selected point, or the selected feature |
| V | cycle the layouts: 3D, split, map |
| [ ] (Shift = ×10), stereo window slider | move the right image left/right (sets which depth sits at the screen) |
| G | cursor follows the ground surface on or off |
| Alt+wheel, PgUp / PgDn | raise or lower the 3D cursor by hand (turns ground snap off) |
| S, M | swap eyes, next display mode |
| O, C, F, H | overlays, clean screen, fullscreen, help |
| Shift+↑ / Shift+↓ | right-eye vertical nudge (only needed for unprepared pairs) |

The info box shows map X Y Z and lon/lat (for UTM frames) under the cursor in either pane.

## Preparing the 2025 frames

What to get from the imagery vendor (or the MassGIS acquisition package):

1. **The frames**, as delivered: TIFF, GeoTIFF, JP2 or JPEG, 8 or 16 bit. 4-band frames
   work; `--bands 4,1,2` shows colour infrared, which is the classic choice for wetlands.
2. **The camera calibration report**: focal length (mm), pixel size (mm), principal
   point offset (mm), and lens distortion if any (most large-format cameras deliver
   distortion-free frames).
3. **The exterior orientation (EO)** of every frame, ideally the final aerial
   triangulation (AT) results rather than raw GNSS/IMU: X, Y, Z of the camera, and
   omega, phi, kappa in degrees, with the CRS and the vertical datum.
4. **The flight line / photo centre index**, to pick pairs (neighbours on one line,
   about 60% forward overlap).

Write the camera report as `cam.json`:

```json
{"focal_mm": 100.5, "pixel_mm": 0.0039, "pp_mm": [0.0, 0.0], "crs": "EPSG:6348"}
```

and the EO as a CSV with the header `id,x,y,z,omega,phi,kappa` (id = the image file name
without extension), or pass the vendor's Applanix "Exterior Orientation" text file as is.
Then for each pair:

```
python3 prep/stereo_prep.py --left F_1234.tif --right F_1235.tif \
    --camera cam.json --eo eo.csv --eo-format csv \
    --overlay massdep_wetlands.shp --name "Line 12, frames 1234-1235" \
    --out pairs/line12_1234
```

It prints a quality check. Look at two numbers:

- **y-parallax before correction** tells you whether the EO and camera were read right.
  A few pixels is normal for GNSS/IMU EO, under 1 px for AT results. Tens or hundreds
  of pixels means a convention problem (degrees vs radians, a different angle order,
  heading/pitch/roll instead of omega/phi/kappa, or the wrong camera axis). The script
  still makes a viewable pair by its affine correction, but heights will be off.
- **y-parallax after correction** should be under about 1 px RMS. Above 2 px the
  stereo will be tiring to look at.

Useful options: `--scale 0.5` (half resolution, for a fast overview), `--crop x0,y0,w,h`,
`--full` (keep the whole frames, not just the overlap), `--tile 1024 --quality 85`
(fewer, larger files), `--swap` (if the pair comes out pseudo-stereo).

Without EO, `--camera cam.json` alone still gives a correct 3D view with relative
heights, and with no camera file at all the viewer still works for looking (no heights).

### Adding an ortho

```
python3 prep/add_ortho.py PAIR_DIR ORTHO.tif [MORE.tif ...] --name "MassGIS 2023 15 cm"
```

It works out the ground area of the pair, reprojects the orthos (any CRS GDAL reads,
JPEG 2000 included) to the pair's CRS, mosaics them, and writes a tile pyramid plus an
`orthos` entry in `meta.json`. Run it more than once for more layers (for example 2023
and the 2025 orthos from the same flight); the viewer's Ortho menu switches between them.
Options: `--res 0.3` (output pixel size in metres; default is the source's), `--bands
4,1,2` (colour infrared from the 4-band MassGIS tiles, good for wetland vegetation),
`--stretch` (percentile stretch), `--pad 40` (metres around the pair).

For Massachusetts: the MassGIS 2023 15 cm orthos are JPEG 2000 tiles about 1.5 km across, in
EPSG:6348 (NAD83(2011) UTM 19N; the far west is in zone 18), bands R, G, B, NIR. The
tile index `COQ2023INDEX_POLY` gives each tile's download link
(`.../images/coq2023_15cm_jp2/<TILENAME>.zip`). Pick the tiles that cover the pair,
unzip, and pass the `.jp2` files. The 2025 orthos made from the same flight as the new
frames will line up best, because both come from one aerotriangulation.

The pair needs EO (`mode: eo`) for the map and ortho; without it the editor still draws
in image coordinates.

### Things to know

- **Overlays.** `--overlay` takes any vector file GeoPandas can read (shapefile, file
  geodatabase layer, GeoJSON) and drapes it on the ground in both eyes, so the 2005
  MassDEP wetland lines float on the 2025 surface and edges that moved stand out.
  The viewer's Overlay button also loads GeoJSON (lon/lat or the frame CRS).
- **Heights are only as good as the EO.** With AT results expect decimetre-level
  heights; with GNSS/IMU only, an offset of a metre or more is common. Check the
  vertical datum: GNSS EO is often in ellipsoid heights (about −28 m from NAVD88 in
  Massachusetts), so the absolute Z will be off by that much while relative heights
  (tree height, a berm, a hummock) stay right.
- **CRS.** Any projected CRS in metres works (UTM such as EPSG:6348, or MA State Plane
  EPSG:26986). Lon/lat is shown only for UTM; map X/Y is shown for all.
- **Ground snap** uses a coarse parallax grid from the feature matches (about a 150 px
  cell), so over trees it follows the canopy and over open water it is interpolated.
  Use Alt+wheel to put the cursor on the ground by eye, as with a floating mark.
- **Memory.** A large-format frame (about 26,000 × 17,000 px) needs around 3 to 4 GB RAM
  per pair while preparing. Use `--scale 0.5` on a small machine.
- **Browser.** Chrome or Edge is best. If a big pair stutters, use larger tiles.

## Sample

`examples/vicksburg` is a public pair: NOAA National Geodetic Survey frames 109131 and
109133 from the 14 Oct 2023 Mississippi River flight (AWS open data bucket
`noaa-eri-pds`, folder `2023_Pre_Event/MW2301a_ND_N_RGB/raw`, with OSSIM .geom camera
models). It is the Mississippi River floodplain near Vicksburg: an emergent marsh in an
old scour basin, a small pond, bottomland willow and cottonwood forest, sandbars and the
river, 16 cm pixels, base/height 0.32. Prep reports 0.93 px RMS vertical parallax after
correction and a median ground height of 20 m.

```
python3 prep/stereo_prep.py --left 109131_1014231518287_002_RGB1.jpg \
    --right 109133_1014231518361_002_RGB1.jpg \
    --geom-left 109131_1014231518287_002_RGB1.geom --geom-right 109133_1014231518361_002_RGB1.geom \
    --crop 0,0,6726,6600 --tile 1024 --quality 82 --out examples/vicksburg
python3 prep/anaglyph_snapshot.py examples/vicksburg zoom.jpg --box=1700,-5500,2400,1700 --level 0
python3 prep/add_ortho.py examples/vicksburg MW2301a_ND_N_C0905700w322015n.tif \
    MW2301a_ND_N_C0905700w322100n.tif MW2301a_ND_N_C0905745w322015n.tif \
    MW2301a_ND_N_C0905745w322100n.tif --name "NOAA ortho mosaic, 14 Oct 2023" --res 0.2 --quality 78
```

The ortho tiles are the NOAA mosaic from the same flight (same bucket folder, 45" tiles in
lon/lat). Checked against the stereo model by correlating an orthorectified left image
with the ortho: they agree to within about 2 m (0 m east, 1.6 m north at 0.8 m pixels).

## Limits

- No quad-buffered (frame-sequential) stereo in browsers; see the table above.
- The earlier viewer was confirmed working on an iPhone. The editor and map were checked
  by script (both panes agree on the same ground point to within 1 to 2 screen pixels;
  draw, snap, reshape, undo, import and export round trip to about 1 cm) but their
  drawing has not yet been run in a real browser here.
- Points placed on the map get their height from the coarse parallax surface, so under
  trees they sit on the canopy. Lines in the 3D view and on the map differ slightly
  wherever the ortho leans tall things differently from the frames.
- Saved work lives in one browser on one computer; share by Export and Import. Two
  people editing the same pair do not see each other's lines.
- Snapping is to vertices, not along edges; polygons have no holes (use Upland areas).
- One pair at a time; there is no automatic hop to the next model along the strip.
