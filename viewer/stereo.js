/* Stereo frame viewer and wetland boundary editor.
   WebGL2 stereo pane for tiled epipolar pairs made by prep/stereo_prep.py (or two
   local images aligned by hand), plus a linked 2D map pane that shows ortho layers
   made by prep/add_ortho.py. Lines drawn in either pane appear in both.
   No build step, no dependencies. */
(() => {
'use strict';

// ---------------------------------------------------------------- page helpers
const MISSING = [];
// Look up a page element. A missing one gives a detached stand-in so one
// absent control can't stop the viewer from loading; it is reported later.
const $ = id => {
  const el = document.getElementById(id);
  if (el) return el;
  if (!MISSING.includes(id)) { MISSING.push(id); console.warn('stereo viewer: no element #' + id); }
  return document.createElement(id === 'gl' || id === 'map' ? 'canvas' : 'div');
};
function showErr(t) { const m = $('msg'); m.textContent = t + ' (tap to close)'; m.style.display = 'block'; clearTimeout(msg.t); }
window.addEventListener('error', e => showErr('Viewer error: ' + (e.message || e)));
window.addEventListener('unhandledrejection', e => showErr('Viewer error: ' + ((e.reason && e.reason.message) || e.reason)));
function msg(t, ms = 3500) { const m = $('msg'); m.textContent = t; m.style.display = 'block'; clearTimeout(msg.t); msg.t = setTimeout(() => m.style.display = 'none', ms); }

const canvas = $('gl'), mapCv = $('map');
const gl = canvas.getContext('webgl2', { antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: false });
if (!gl) { showErr('This browser did not give the viewer WebGL2, so it cannot draw. On iPhone it needs iOS 15 or later.'); return; }
canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); showErr('The graphics memory was reset by the browser. Reload the page; zooming out less far helps on phones.'); });
const mctx = mapCv.getContext('2d');
const mobile = matchMedia('(pointer: coarse)').matches || Math.min(screen.width, screen.height) < 820;
const dpr = () => window.devicePixelRatio || 1;

// MassDEP wetland types (IT_VALC codes in the 2005 layer), plus two extras.
// Edit this list to change what editors can pick; the code goes into the export.
const CLASSES = [
  ['WET', 'Wetland, type not set', '#ffd84f'],
  ['WS1', 'Wooded swamp, deciduous', '#ff7ad9'], ['WS2', 'Wooded swamp, coniferous', '#c77dff'], ['WS3', 'Wooded swamp, mixed trees', '#ffa3ec'],
  ['SS', 'Shrub swamp', '#ffa94d'], ['DM', 'Deep marsh', '#4fe0c0'], ['M', 'Shallow marsh, meadow or fen', '#a6f05a'],
  ['BG', 'Bog', '#e8c27a'], ['CB', 'Cranberry bog', '#ff6b6b'], ['OW', 'Open water', '#4fb3ff'],
  ['SM', 'Salt marsh', '#7dffb0'], ['TF', 'Tidal flat', '#c0c8ff'], ['BE', 'Coastal beach', '#fff1a8'], ['D', 'Coastal dune', '#f2d6a2'],
  ['RS', 'Rocky intertidal shore', '#cfcfcf'], ['BA', 'Coastal bank, bluff or sea cliff', '#d9a07a'],
  ['UPL', 'Upland (island or exclusion)', '#ffffff'],
];
const CLS = Object.fromEntries(CLASSES.map(c => [c[0], c]));
const clsColor = c => (CLS[c] || CLS.WET)[2];

const S = {
  meta: null, base: '', local: null,
  c: [0, 0], s: 0.1, rot: 0,           // stereo view centre (left epipolar px), screen px per image px, rotation
  P: 0, dyR: 0, rotR: 0,               // right image shift (parallax), right-eye vertical shift / rotation
  mode: 'anaglyph', ana: 'dubois', swap: false, flipL: false, flipR: false, parity: false,
  bri: 0, con: 1, gam: 1,
  view: 'stereo',                      // stereo | split | map
  map: { c: [0, 0], s: 1, link: true, north: false },
  orthoIdx: -1, orthoA: 0,
  cpane: null, mouse: null, mm: null,  // which pane holds the cursor; device px in stereo / map canvas
  cursorD: 0, snap: true, vsnap: true, trace: false,
  tool: 'nav', cur: null, feats: [], sel: null, selV: null, nextId: 1,
  cls: 'WET', conf: 'high', hist: [], redo: [], canSave: false,
  overlays: [], showOv: true, wig: 0, snapHint: null,
};

// ---------------------------------------------------------------- GL setup
function sh(type, src) { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { const m = 'Shader error: ' + gl.getShaderInfoLog(s); showErr(m); throw new Error(m); } return s; }
function prog(vs, fs) { const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p)); return p; }

const tileProg = prog(`#version 300 es
in vec2 a; uniform vec4 uRect; uniform mat3 uM; uniform vec2 uEye; uniform float uFlip; out vec2 vUV;
void main(){ vec2 p = mix(uRect.xy, uRect.zw, a); vec3 q = uM*vec3(p,1.0);
  vec2 c = vec2(q.x/uEye.x*2.0-1.0, 1.0-q.y/uEye.y*2.0); c.x *= uFlip; gl_Position = vec4(c,0,1); vUV = a; }`,
`#version 300 es
precision highp float; in vec2 vUV; uniform sampler2D uT; uniform vec4 uTexR; uniform vec3 uAdj; uniform float uA; out vec4 o;
void main(){ vec3 c = texture(uT, uTexR.xy + vUV*uTexR.zw).rgb; c = (c-0.5)*uAdj.y+0.5+uAdj.x; c = pow(clamp(c,0.0,1.0), vec3(1.0/uAdj.z)); o = vec4(c,uA); }`);

const blitProg = prog(`#version 300 es
in vec2 a; out vec2 vUV; void main(){ vUV=a; gl_Position=vec4(a*2.0-1.0,0,1);} `,
`#version 300 es
precision highp float; in vec2 vUV; uniform sampler2D uT; uniform vec2 uUV; out vec4 o; void main(){ o = texture(uT, vec2(vUV.x, 1.0-vUV.y)*uUV); }`);

const compProg = prog(`#version 300 es
in vec2 a; void main(){ gl_Position=vec4(a*2.0-1.0,0,1);} `,
`#version 300 es
precision highp float; uniform sampler2D uL, uR; uniform vec2 uSize, uTex; uniform int uMode, uAna, uPar, uWig; out vec4 o;
float lum(vec3 c){ return dot(c, vec3(0.299,0.587,0.114)); }
vec3 eye(sampler2D t, vec2 px){ return texture(t, px/uTex).rgb; }
void main(){
  vec2 f = floor(gl_FragCoord.xy); vec2 W = uSize; vec3 c;
  float rowTop = W.y-1.0-f.y;
  if (uMode==0) {
    vec3 l = eye(uL, f+0.5), r = eye(uR, f+0.5);
    if (uAna==0) { mat3 ml = mat3(0.456,-0.040,-0.015, 0.500,-0.038,-0.021, 0.176,-0.016,-0.005);
                   mat3 mr = mat3(-0.043,0.378,-0.072, -0.088,0.734,-0.113, -0.002,-0.018,1.226);
                   c = clamp(ml*l + mr*r, 0.0, 1.0); }
    else if (uAna==1) c = vec3(lum(l), r.g, r.b);
    else if (uAna==2) c = vec3(l.r, r.g, r.b);
    else c = vec3(lum(l), lum(r), lum(r));
  } else if (uMode==1) { bool L = mod(rowTop + float(uPar), 2.0) < 0.5; c = L ? eye(uL,f+0.5) : eye(uR,f+0.5); }
  else if (uMode==2) { bool L = mod(f.x + float(uPar), 2.0) < 0.5; c = L ? eye(uL,f+0.5) : eye(uR,f+0.5); }
  else if (uMode==3) { bool L = mod(f.x + rowTop + float(uPar), 2.0) < 0.5; c = L ? eye(uL,f+0.5) : eye(uR,f+0.5); }
  else if (uMode==4) { float h = floor(W.x/2.0); bool L = f.x < h; vec2 p = vec2(L ? f.x : f.x-h, f.y)+0.5; c = L ? eye(uL,p) : eye(uR,p); }
  else if (uMode==5) { float h = floor(W.x/2.0); bool L = f.x < h; vec2 p = vec2((L ? f.x : f.x-h)*2.0, f.y)+0.5; c = L ? eye(uL,p) : eye(uR,p); }
  else if (uMode==6) { float h = floor(W.y/2.0); bool L = f.y >= h; vec2 p = vec2(f.x, (L ? f.y-h : f.y)*2.0)+0.5; c = L ? eye(uL,p) : eye(uR,p); }
  else if (uMode==7) { c = (uWig==0) ? eye(uL,f+0.5) : eye(uR,f+0.5); }
  else if (uMode==8) { c = eye(uL,f+0.5); }
  else { c = eye(uR,f+0.5); }
  o = vec4(c,1);
}`);

const quad = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, quad);
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0,0, 1,0, 0,1, 1,1]), gl.STATIC_DRAW);
function bindQuad(p) { const loc = gl.getAttribLocation(p, 'a'); gl.bindBuffer(gl.ARRAY_BUFFER, quad); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0); }
const U = (p, n) => gl.getUniformLocation(p, n);

function mkTex(w, h) { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null); texParams(); return t; }
function texParams() { gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE); }

let fb = null;
function ensureTargets(w, h) {
  if (fb && fb.w === w && fb.h === h) return;
  if (fb) { fb.eyes.forEach(e => { gl.deleteFramebuffer(e.fbo); gl.deleteTexture(e.tex); }); fb.ov.forEach(o => gl.deleteTexture(o.tex)); }
  fb = { w, h, eyes: [], ov: [] };
  for (let i = 0; i < 2; i++) {
    const tex = mkTex(w, h), fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    fb.eyes.push({ fbo, tex });
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    fb.ov.push({ cv, ctx: cv.getContext('2d'), tex: mkTex(w, h) });
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
}

// ---------------------------------------------------------------- tiles (stereo pair)
const cache = new Map(); let loading = 0; const queue = []; const MAXTEX = mobile ? 80 : 420;
function tileKey(e, k, x, y) { return e + '/' + k + '/' + x + '_' + y; }
function getTile(eye, k, tx, ty) {
  const key = tileKey(eye, k, tx, ty); let t = cache.get(key);
  if (t) { cache.delete(key); cache.set(key, t); return t.ready ? t : null; }
  if (S.local) return null;
  t = { ready: false }; cache.set(key, t);
  queue.push({ key, url: `${S.base}${S.meta[eye].path}/${k}/${tx}_${ty}.jpg`, t, k });
  pump(); return null;
}
function pump() {
  while (loading < 8 && queue.length) {
    queue.sort((a, b) => b.k - a.k);
    const j = queue.shift(); loading++;
    loadBitmap(j.url).then(img => { loading--; const tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img); texParams();
      j.t.tex = tex; j.t.w = img.width; j.t.h = img.height; j.t.ready = true; if (img.close) img.close(); evict(); dirty(); pump(); })
    .catch(err => { loading--; j.t.failed = true; tileFails++; if (tileFails === 3) showErr('Image tiles failed to load: ' + err.message); pump(); });
  }
}
let tileFails = 0;
async function loadBitmap(url) {
  const r = await fetch(url); if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const blob = await r.blob();
  if (self.createImageBitmap) { try { return await createImageBitmap(blob); } catch (e) { /* fall back below */ } }
  const u = URL.createObjectURL(blob);
  return await new Promise((res, rej) => { const im = new Image(); im.onload = () => { URL.revokeObjectURL(u); res(im); };
    im.onerror = () => { URL.revokeObjectURL(u); rej(new Error('could not decode ' + url)); }; im.src = u; });
}
function evict() {
  if (cache.size <= MAXTEX) return;
  for (const [k, t] of cache) { if (cache.size <= MAXTEX) break; if (t.ready && !t.pinned) { gl.deleteTexture(t.tex); cache.delete(k); } }
}

// ---------------------------------------------------------------- tiles (ortho layers)
// Each entry keeps the decoded bitmap for the 2D map and, when the ortho is blended
// into the stereo view, a GL texture made from it.
const oCache = new Map(); let oLoading = 0; const oQueue = []; const OMAX = mobile ? 70 : 320;
const orthoLayer = () => (S.meta && S.meta.orthos && S.orthoIdx >= 0) ? S.meta.orthos[S.orthoIdx] : null;
function getOTile(o, k, tx, ty, request = true) {
  const key = o.path + '/' + k + '/' + tx + '_' + ty; let t = oCache.get(key);
  if (t) { oCache.delete(key); oCache.set(key, t); return t.ready ? t : null; }
  if (!request) return null;
  t = { ready: false, key }; oCache.set(key, t);
  oQueue.push({ url: `${S.base}${o.path}/${k}/${tx}_${ty}.jpg`, t, k }); oPump(); return null;
}
function oPump() {
  while (oLoading < 6 && oQueue.length) {
    oQueue.sort((a, b) => b.k - a.k);
    const j = oQueue.shift(); oLoading++;
    loadBitmap(j.url).then(img => { oLoading--; j.t.bmp = img; j.t.w = img.width; j.t.h = img.height; j.t.ready = true; oEvict(); dirty(); oPump(); })
      .catch(() => { oLoading--; j.t.failed = true; oPump(); });
  }
}
function oEvict() {
  if (oCache.size <= OMAX) return;
  for (const [k, t] of oCache) { if (oCache.size <= OMAX) break;
    if (t.ready && !t.pinned) { if (t.tex) gl.deleteTexture(t.tex); if (t.bmp && t.bmp.close) t.bmp.close(); oCache.delete(k); } }
}
function oTex(t) { if (!t.tex) { t.tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t.tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, t.bmp); texParams(); } return t.tex; }

// ---------------------------------------------------------------- geometry helpers
const mul = (A, B) => [A[0]*B[0]+A[1]*B[3], A[0]*B[1]+A[1]*B[4], A[0]*B[2]+A[1]*B[5]+A[2],
                       A[3]*B[0]+A[4]*B[3], A[3]*B[1]+A[4]*B[4], A[3]*B[2]+A[4]*B[5]+A[5]];
const T = (x, y) => [1,0,x, 0,1,y];
const Rm = a => [Math.cos(a), -Math.sin(a), 0, Math.sin(a), Math.cos(a), 0];
const Sm = s => [s,0,0, 0,s,0];
const app = (A, x, y) => [A[0]*x + A[1]*y + A[2], A[3]*x + A[4]*y + A[5]];
function inv(A) { const det = A[0]*A[4]-A[1]*A[3]; const a = A[4]/det, b = -A[1]/det, d = -A[3]/det, e = A[0]/det;
  return [a, b, -(a*A[2]+b*A[5]), d, e, -(d*A[2]+e*A[5])]; }
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
function segDist(p, a, b) { const dx = b[0]-a[0], dy = b[1]-a[1], L = dx*dx + dy*dy; let t = L ? ((p[0]-a[0])*dx + (p[1]-a[1])*dy) / L : 0;
  t = Math.max(0, Math.min(1, t)); return Math.hypot(p[0] - a[0] - t*dx, p[1] - a[1] - t*dy); }
function inPoly(p, P) { let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
  if ((P[i][1] > p[1]) !== (P[j][1] > p[1]) && p[0] < (P[j][0]-P[i][0]) * (p[1]-P[i][1]) / (P[j][1]-P[i][1]) + P[i][0]) c = !c; } return c; }

function eyeSize() {
  const W = canvas.width, H = canvas.height;
  return (S.mode === 'sbs' || S.mode === 'cross') ? [Math.floor(W/2), H] : [W, H];
}
function viewM(ew, eh) { return mul(T(ew/2, eh/2), mul(Sm(S.s), mul(Rm(S.rot), T(-S.c[0], -S.c[1])))); }
function rightE() { return mul(T(S.c[0], S.c[1]), mul(Rm(S.rotR*Math.PI/180), mul(T(-S.c[0], -S.c[1]), T(S.P, S.dyR)))); }
function eyeM(e, ew, eh) { return e === 'left' ? viewM(ew, eh) : mul(viewM(ew, eh), rightE()); }

function dispAt(u, v) {
  const g = S.meta && S.meta.disparity_grid; if (!g) return S.meta ? (S.meta.parallax_median || 0) : 0;
  let x = (u - g.u0) / g.cell, y = (v - g.v0) / g.cell;
  x = Math.max(0, Math.min(g.nx - 1.001, x)); y = Math.max(0, Math.min(g.ny - 1.001, y));
  const i = Math.floor(x), j = Math.floor(y), fx = x - i, fy = y - j, V = g.values, n = g.nx;
  return (V[j*n+i]*(1-fx) + V[j*n+i+1]*fx)*(1-fy) + (V[(j+1)*n+i]*(1-fx) + V[(j+1)*n+i+1]*fx)*fy;
}
const geom = () => S.meta && S.meta.geometry;
const hasEO = () => !!(S.meta && S.meta.mode === 'eo' && S.meta.geometry);
function modelPoint(u, v, d) {           // epipolar (u,v,d) -> object X,Y,Z
  const G = geom(); if (!G || !(d > 0)) return null; const w = G.f * G.B / d;
  const pc = [u*w/G.f, -v*w/G.f, -w], R = G.R;
  return [R[0][0]*pc[0]+R[1][0]*pc[1]+R[2][0]*pc[2] + G.C1[0], R[0][1]*pc[0]+R[1][1]*pc[1]+R[2][1]*pc[2] + G.C1[1], R[0][2]*pc[0]+R[1][2]*pc[1]+R[2][2]*pc[2] + G.C1[2]];
}
function projectXYZ(X, Y, Z) {           // object -> left epipolar u,v
  const G = geom(), R = G.R, d = [X - G.C1[0], Y - G.C1[1], Z - G.C1[2]];
  const p = [R[0][0]*d[0]+R[0][1]*d[1]+R[0][2]*d[2], R[1][0]*d[0]+R[1][1]*d[1]+R[1][2]*d[2], R[2][0]*d[0]+R[2][1]*d[1]+R[2][2]*d[2]];
  return [G.f*p[0]/-p[2], -G.f*p[1]/-p[2]];
}
function drape(X, Y) {                   // map X,Y -> u,v,d on the parallax-grid surface
  let Z = S.meta.height ? S.meta.height.z_median : 0, uv, d;
  for (let i = 0; i < 6; i++) { uv = projectXYZ(X, Y, Z); d = dispAt(uv[0], uv[1]); const P = modelPoint(uv[0], uv[1], d); if (!P) break; Z = P[2]; }
  return [uv[0], uv[1], d];
}
const groundUV = (u, v) => modelPoint(u, v, dispAt(u, v));
const groundOf = p => modelPoint(p[0], p[1], p[2]);

// UTM (GRS80/WGS84) for lon/lat readout, lon/lat overlays and lon/lat export
function utmZone(crs) {
  const m = /EPSG:(\d+)/i.exec(crs || ''); if (!m) return null; const c = +m[1];
  if (c >= 26901 && c <= 26923) return { z: c - 26900, n: true };
  if (c >= 32601 && c <= 32660) return { z: c - 32600, n: true };
  if (c >= 32701 && c <= 32760) return { z: c - 32700, n: false };
  if (c >= 6330 && c <= 6348) return { z: c - 6329, n: true };
  if (c >= 26701 && c <= 26722) return { z: c - 26700, n: true };
  return null;
}
const A_ = 6378137, F_ = 1/298.257222101, E2 = F_*(2-F_), K0 = 0.9996;
function utmInv(x, y, Z) { const ep2 = E2/(1-E2), e1 = (1-Math.sqrt(1-E2))/(1+Math.sqrt(1-E2));
  x -= 500000; if (!Z.n) y -= 10000000; const M = y/K0, mu = M/(A_*(1-E2/4-3*E2*E2/64-5*E2**3/256));
  const p1 = mu + (3*e1/2-27*e1**3/32)*Math.sin(2*mu) + (21*e1*e1/16-55*e1**4/32)*Math.sin(4*mu) + (151*e1**3/96)*Math.sin(6*mu);
  const N1 = A_/Math.sqrt(1-E2*Math.sin(p1)**2), T1 = Math.tan(p1)**2, C1 = ep2*Math.cos(p1)**2, R1 = A_*(1-E2)/Math.pow(1-E2*Math.sin(p1)**2, 1.5), D = x/(N1*K0);
  const lat = p1 - (N1*Math.tan(p1)/R1)*(D*D/2-(5+3*T1+10*C1-4*C1*C1-9*ep2)*D**4/24+(61+90*T1+298*C1+45*T1*T1-252*ep2-3*C1*C1)*D**6/720);
  const lon = (D-(1+2*T1+C1)*D**3/6+(5-2*C1+28*T1-3*C1*C1+8*ep2+24*T1*T1)*D**5/120)/Math.cos(p1);
  return [lon*180/Math.PI + (Z.z*6-183), lat*180/Math.PI]; }
function utmFwd(lon, lat, Z) { const ep2 = E2/(1-E2), l0 = (Z.z*6-183)*Math.PI/180, p = lat*Math.PI/180, l = lon*Math.PI/180;
  const N = A_/Math.sqrt(1-E2*Math.sin(p)**2), Tt = Math.tan(p)**2, C = ep2*Math.cos(p)**2, Aa = Math.cos(p)*(l-l0);
  const M = A_*((1-E2/4-3*E2*E2/64-5*E2**3/256)*p-(3*E2/8+3*E2*E2/32+45*E2**3/1024)*Math.sin(2*p)+(15*E2*E2/256+45*E2**3/1024)*Math.sin(4*p)-(35*E2**3/3072)*Math.sin(6*p));
  const x = K0*N*(Aa+(1-Tt+C)*Aa**3/6+(5-18*Tt+Tt*Tt+72*C-58*ep2)*Aa**5/120)+500000;
  let y = K0*(M+N*Math.tan(p)*(Aa*Aa/2+(5-Tt+9*C+4*C*C)*Aa**4/24+(61-58*Tt+Tt*Tt+600*C-330*ep2)*Aa**6/720)); if (!Z.n) y += 10000000; return [x, y]; }

// ---------------------------------------------------------------- map pane geometry
// The map is north up, or turned to match the stereo view. When linked it shows
// exactly the ground under the stereo view, at the same scale.
function mapParams() {
  const W = mapCv.width, H = mapCv.height;
  let cx, cy, s, ang = 0;
  if (S.map.link) {
    const G0 = groundUV(S.c[0], S.c[1]);
    const k = 100 / S.s, G1 = groundUV(S.c[0] + k*Math.cos(S.rot), S.c[1] - k*Math.sin(S.rot));
    cx = G0[0]; cy = G0[1]; const dx = G1[0] - G0[0], dy = G1[1] - G0[1]; s = 100 / Math.hypot(dx, dy);
    if (!S.map.north) ang = Math.atan2(dy, dx);
  } else { cx = S.map.c[0]; cy = S.map.c[1]; s = S.map.s; }
  return { W, H, cx, cy, s, ex: [Math.cos(ang), Math.sin(ang)], ey: [Math.sin(ang), -Math.cos(ang)] };
}
function m2s(P, X, Y) { const dX = X - P.cx, dY = Y - P.cy; return [P.W/2 + P.s*(dX*P.ex[0] + dY*P.ex[1]), P.H/2 + P.s*(dX*P.ey[0] + dY*P.ey[1])]; }
function s2m(P, x, y) { const dx = (x - P.W/2) / P.s, dy = (y - P.H/2) / P.s; return [P.cx + dx*P.ex[0] + dy*P.ey[0], P.cy + dx*P.ex[1] + dy*P.ey[1]]; }
function setMapCentre(G) { if (S.map.link) { const p = drape(G[0], G[1]); S.c = [p[0], p[1]]; } else S.map.c = G; }

// ---------------------------------------------------------------- render
let raf = 0;
function dirty() { if (!raf) raf = requestAnimationFrame(render); }
const stereoShown = () => S.view !== 'map';
const mapShown = () => S.view !== 'stereo';

function drawImage(eye, M, ew, eh, flip) {
  const im = S.meta[eye]; const levels = im.levels; const tile = S.local ? null : S.meta.tile;
  gl.useProgram(tileProg); bindQuad(tileProg);
  gl.uniform2f(U(tileProg, 'uEye'), ew, eh); gl.uniform1f(U(tileProg, 'uFlip'), flip ? -1 : 1);
  gl.uniform3f(U(tileProg, 'uAdj'), S.bri, S.con, S.gam); gl.uniform1f(U(tileProg, 'uA'), 1);
  gl.uniform4f(U(tileProg, 'uTexR'), 0, 0, 1, 1);
  const Mi = mul(M, T(im.u0, im.v0)), Minv = inv(Mi);
  gl.uniformMatrix3fv(U(tileProg, 'uM'), false, new Float32Array([Mi[0], Mi[3], 0, Mi[1], Mi[4], 0, Mi[2], Mi[5], 1]));
  gl.activeTexture(gl.TEXTURE0); gl.uniform1i(U(tileProg, 'uT'), 0);
  if (S.local) { const t = S.local[eye]; gl.bindTexture(gl.TEXTURE_2D, t.tex);
    gl.uniform4f(U(tileProg, 'uRect'), 0, 0, im.w, im.h); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); return; }
  const cs = [app(Minv, 0, 0), app(Minv, ew, 0), app(Minv, 0, eh), app(Minv, ew, eh)];
  const x0 = Math.min(...cs.map(p => p[0])), x1 = Math.max(...cs.map(p => p[0])), y0 = Math.min(...cs.map(p => p[1])), y1 = Math.max(...cs.map(p => p[1]));
  const top = levels.length - 1;
  const want = Math.max(0, Math.min(top, Math.floor(Math.log2(1 / S.s) + 0.0001)));
  const drawLevel = (k, request) => {
    const f = 2 ** k, L = levels[k], span = tile * f;
    const tx0 = Math.max(0, Math.floor(x0 / span)), tx1 = Math.min(L.nx - 1, Math.floor(x1 / span));
    const ty0 = Math.max(0, Math.floor(y0 / span)), ty1 = Math.min(L.ny - 1, Math.floor(y1 / span));
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
      const t = request ? getTile(eye, k, tx, ty) : (cache.get(tileKey(eye, k, tx, ty)) || null);
      if (!t || !t.ready) continue;
      gl.bindTexture(gl.TEXTURE_2D, t.tex);
      gl.uniform4f(U(tileProg, 'uRect'), tx*span, ty*span, tx*span + t.w*f, ty*span + t.h*f);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
  };
  const tt = getTile(eye, top, 0, 0); if (tt) tt.pinned = true;
  drawLevel(top, true);
  for (let k = Math.min(top - 1, want + 3); k > want; k--) drawLevel(k, false);
  drawLevel(want, true);
}

// The ortho draped on the parallax surface, drawn into one eye. Each tile is cut
// into 4x4 pieces whose corners sit on the ground, so the ortho fuses at ground depth.
function drawOrthoEye(eye, ew, eh, flip, memo) {
  const o = orthoLayer(); if (!o || !(S.orthoA > 0) || !hasEO()) return;
  const Ml = viewM(ew, eh), Mr = mul(viewM(ew, eh), rightE()), Linv = inv(Ml);
  const cs = [[0, 0], [ew, 0], [0, eh], [ew, eh], [ew/2, 0], [ew/2, eh], [0, eh/2], [ew, eh/2]].map(c => { const w = app(Linv, c[0], c[1]); return groundUV(w[0], w[1]); });
  if (cs.some(c => !c)) return;
  const pad = 0.15 * (Math.max(...cs.map(c => c[0])) - Math.min(...cs.map(c => c[0])));
  const X0 = Math.min(...cs.map(c => c[0])) - pad, X1 = Math.max(...cs.map(c => c[0])) + pad, Y0 = Math.min(...cs.map(c => c[1])) - pad, Y1 = Math.max(...cs.map(c => c[1])) + pad;
  const gsd = S.meta.height ? S.meta.height.gsd_m : o.res, top = o.levels.length - 1;
  const k = Math.max(0, Math.min(top, Math.floor(Math.log2(gsd / (S.s * o.res)) + 0.0001)));
  const r = o.res * 2 ** k, span = o.tile * r, L = o.levels[k], n = 4;
  const tx0 = Math.max(0, Math.floor((X0 - o.x0) / span)), tx1 = Math.min(L.nx - 1, Math.floor((X1 - o.x0) / span));
  const ty0 = Math.max(0, Math.floor((o.y1 - Y1) / span)), ty1 = Math.min(L.ny - 1, Math.floor((o.y1 - Y0) / span));
  if ((tx1 - tx0 + 1) * (ty1 - ty0 + 1) > 120) return;
  gl.useProgram(tileProg); bindQuad(tileProg);
  gl.uniform2f(U(tileProg, 'uEye'), ew, eh); gl.uniform1f(U(tileProg, 'uFlip'), flip ? -1 : 1);
  gl.uniform3f(U(tileProg, 'uAdj'), 0, 1, 1); gl.uniform1f(U(tileProg, 'uA'), S.orthoA);
  gl.uniform4f(U(tileProg, 'uRect'), 0, 0, 1, 1);
  gl.activeTexture(gl.TEXTURE0); gl.uniform1i(U(tileProg, 'uT'), 0);
  gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  const node = (X, Y) => { const key = X.toFixed(2) + ',' + Y.toFixed(2); let p = memo.get(key); if (!p) { p = drape(X, Y); memo.set(key, p); } return p; };
  const toEye = p => eye === 'left' ? app(Ml, p[0], p[1]) : app(Mr, p[0] - p[2], p[1]);
  for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
    const t = getOTile(o, k, tx, ty); if (!t) continue;
    gl.bindTexture(gl.TEXTURE_2D, oTex(t));
    const gx = o.x0 + tx * span, gy = o.y1 - ty * span, wm = t.w * r, hm = t.h * r;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const a = toEye(node(gx + wm*i/n, gy - hm*j/n)), b = toEye(node(gx + wm*(i+1)/n, gy - hm*j/n)), c = toEye(node(gx + wm*i/n, gy - hm*(j+1)/n));
      gl.uniformMatrix3fv(U(tileProg, 'uM'), false, new Float32Array([b[0]-a[0], b[1]-a[1], 0, c[0]-a[0], c[1]-a[1], 0, a[0], a[1], 1]));
      gl.uniform4f(U(tileProg, 'uTexR'), i/n, j/n, 1/n, 1/n);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
  }
  gl.disable(gl.BLEND);
}

function render() {
  raf = 0; if (!S.meta) return;
  if (stereoShown()) renderStereo();
  if (mapShown()) renderMap();
  updateInfo();
}

function renderStereo() {
  const W = Math.round(canvas.clientWidth * dpr()), H = Math.round(canvas.clientHeight * dpr());
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
  if (!W || !H) { setTimeout(dirty, 150); return; }
  ensureTargets(W, H);
  if (!(S.s > 0) || !isFinite(S.s)) fitView();
  const [ew, eh] = eyeSize();
  const order = S.swap ? ['right', 'left'] : ['left', 'right'];
  const memo = new Map();
  for (let i = 0; i < 2; i++) {
    const e = order[i];
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb.eyes[i].fbo); gl.viewport(0, 0, ew, eh);
    gl.clearColor(0.07, 0.07, 0.08, 1); gl.clear(gl.COLOR_BUFFER_BIT);
    const flip = i === 0 ? S.flipL : S.flipR;
    drawImage(e, eyeM(e, ew, eh), ew, eh, flip);
    drawOrthoEye(e, ew, eh, flip, memo);
    const ov = fb.ov[i]; drawOverlay(ov.ctx, e, ew, eh);
    gl.bindTexture(gl.TEXTURE_2D, ov.tex); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, ov.cv);
    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(blitProg); bindQuad(blitProg); gl.activeTexture(gl.TEXTURE0); gl.uniform1i(U(blitProg, 'uT'), 0);
    gl.uniform2f(U(blitProg, 'uUV'), ew / W, eh / H);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); gl.disable(gl.BLEND);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H);
  gl.useProgram(compProg); bindQuad(compProg);
  const modes = { anaglyph: 0, rows: 1, cols: 2, checker: 3, sbs: 4, cross: 4, 'sbs-half': 5, 'tb-half': 6, wiggle: 7, left: 8, right: 9 };
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, fb.eyes[S.mode === 'cross' ? 1 : 0].tex); gl.uniform1i(U(compProg, 'uL'), 0);
  gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, fb.eyes[S.mode === 'cross' ? 0 : 1].tex); gl.uniform1i(U(compProg, 'uR'), 1);
  gl.uniform2f(U(compProg, 'uSize'), W, H); gl.uniform2f(U(compProg, 'uTex'), W, H);
  gl.uniform1i(U(compProg, 'uMode'), modes[S.mode]); gl.uniform1i(U(compProg, 'uAna'), { dubois: 0, half: 1, color: 2, gray: 3 }[S.ana]);
  gl.uniform1i(U(compProg, 'uPar'), S.parity ? 1 : 0); gl.uniform1i(U(compProg, 'uWig'), S.wig);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
}

// features, overlays and the 3D cursor, drawn per eye in 2D
function featStyle(ctx, f, lw) {
  const sel = S.sel !== null && S.feats[S.sel] === f;
  ctx.strokeStyle = f === S.cur ? '#ff4fd8' : clsColor(f.props.cls); ctx.fillStyle = ctx.strokeStyle;
  ctx.lineWidth = sel ? lw * 2 : lw; ctx.setLineDash(f.props.conf === 'low' ? [8 * dpr(), 6 * dpr()] : f.props.conf === 'medium' ? [14 * dpr(), 4 * dpr()] : []);
  return sel;
}
function drawFeatures(ctx, P, lw) {   // P(uvd) -> screen px of this pane or eye
  const cur = cursorUVD();
  for (const f of S.feats.concat(S.cur ? [S.cur] : [])) {
    const sel = featStyle(ctx, f, lw);
    if (f.type === 'Point') { f.pts.forEach(p => { const q = P(p); ctx.beginPath(); ctx.arc(q[0], q[1], (sel ? 6 : 4) * dpr(), 0, 7); ctx.fill(); }); continue; }
    const pts = (f === S.cur && cur && !drag) ? f.pts.concat([cur]) : f.pts;
    if (pts.length) { ctx.beginPath(); pts.forEach((p, i) => { const q = P(p); i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]); });
      if (f.type === 'Polygon' && f !== S.cur) ctx.closePath(); ctx.stroke(); }
    if (f === S.cur && f.pts.length) { const q = P(f.pts[0]); ctx.setLineDash([]); ctx.beginPath(); ctx.arc(q[0], q[1], 5 * dpr(), 0, 7); ctx.stroke(); }
    ctx.setLineDash([]);
    if (sel && S.tool === 'edit' && f.type !== 'Point') {          // vertex and midpoint handles
      const n = f.pts.length, m = f.type === 'Polygon' ? n : n - 1, h = 5 * dpr();
      for (let i = 0; i < m; i++) { const a = P(f.pts[i]), b = P(f.pts[(i+1) % n]);
        ctx.strokeStyle = 'rgba(255,255,255,.8)'; ctx.lineWidth = 1.2 * dpr(); ctx.strokeRect((a[0]+b[0])/2 - h*0.6, (a[1]+b[1])/2 - h*0.6, h*1.2, h*1.2); }
      f.pts.forEach((p, i) => { const q = P(p); ctx.fillStyle = i === S.selV ? '#ff4fd8' : '#fff'; ctx.fillRect(q[0] - h, q[1] - h, 2*h, 2*h);
        ctx.strokeStyle = '#000'; ctx.lineWidth = 1; ctx.strokeRect(q[0] - h, q[1] - h, 2*h, 2*h); });
    }
  }
  if (S.snapHint) { const q = P(S.snapHint); ctx.strokeStyle = '#fff'; ctx.lineWidth = 2 * dpr(); ctx.beginPath(); ctx.arc(q[0], q[1], 9 * dpr(), 0, 7); ctx.stroke(); }
}
function drawOverlay(ctx, eye, ew, eh) {
  ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, ew, eh);
  const flip = (eye === (S.swap ? 'right' : 'left')) ? S.flipL : S.flipR;
  if (flip) ctx.setTransform(-1, 0, 0, 1, ew, 0);
  const Ml = viewM(ew, eh), Mr = mul(viewM(ew, eh), rightE());
  const P = p => eye === 'left' ? app(Ml, p[0], p[1]) : app(Mr, p[0] - p[2], p[1]);
  const lw = Math.max(1.5, 2 * dpr());
  if (S.showOv) for (const ov of S.overlays) {
    ctx.strokeStyle = ov.color; ctx.lineWidth = lw;
    for (const part of ov.parts) { ctx.beginPath(); part.pts.forEach((p, i) => { const q = P(p); i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]); }); if (part.closed) ctx.closePath(); ctx.stroke(); }
  }
  drawFeatures(ctx, P, lw);
  const c = cursorUVD();
  if (c) { const q = P(c); const r = 9 * dpr();
    ctx.lineWidth = 3 * dpr(); ctx.strokeStyle = 'rgba(0,0,0,.75)'; cross(ctx, q, r);
    ctx.lineWidth = 1.2 * dpr(); ctx.strokeStyle = '#fff'; cross(ctx, q, r); }
}
function cross(ctx, q, r) { ctx.beginPath(); ctx.moveTo(q[0]-r, q[1]); ctx.lineTo(q[0]-2, q[1]); ctx.moveTo(q[0]+2, q[1]); ctx.lineTo(q[0]+r, q[1]);
  ctx.moveTo(q[0], q[1]-r); ctx.lineTo(q[0], q[1]-2); ctx.moveTo(q[0], q[1]+2); ctx.lineTo(q[0], q[1]+r); ctx.stroke(); }

// ---------------------------------------------------------------- map pane
function renderMap() {
  const W = Math.round(mapCv.clientWidth * dpr()), H = Math.round(mapCv.clientHeight * dpr());
  if (mapCv.width !== W || mapCv.height !== H) { mapCv.width = W; mapCv.height = H; }
  if (!W || !H) { setTimeout(dirty, 150); return; }
  const c = mctx; c.setTransform(1, 0, 0, 1, 0, 0); c.fillStyle = '#111214'; c.fillRect(0, 0, W, H);
  c.font = `${12 * dpr()}px system-ui, sans-serif`; c.fillStyle = '#9aa0a6';
  if (!hasEO()) { c.fillText('The map needs a pair prepared with camera orientation.', 12 * dpr(), 24 * dpr()); return; }
  if (S.map.link && !(S.s > 0)) fitView();
  const P = mapParams(); if (!(P.s > 0) || !isFinite(P.cx)) return;
  const o = orthoLayer();
  if (o) drawOrthoMap(c, P, o); else drawGrid(c, P);
  c.setTransform(1, 0, 0, 1, 0, 0);
  const lw = Math.max(1.5, 2 * dpr()), toS = p => { const G = groundOf(p); return G ? m2s(P, G[0], G[1]) : [NaN, NaN]; };
  if (S.showOv) for (const ov of S.overlays) { c.strokeStyle = ov.color; c.lineWidth = lw;
    for (const part of ov.parts) { c.beginPath(); part.xy.forEach((g, i) => { const q = m2s(P, g[0], g[1]); i ? c.lineTo(q[0], q[1]) : c.moveTo(q[0], q[1]); }); if (part.closed) c.closePath(); c.stroke(); } }
  for (const f of S.feats) if (f.type === 'Polygon') {                     // light fill so areas read at a glance
    c.globalAlpha = 0.16; c.fillStyle = clsColor(f.props.cls); c.beginPath(); f.pts.forEach((p, i) => { const q = toS(p); i ? c.lineTo(q[0], q[1]) : c.moveTo(q[0], q[1]); }); c.closePath(); c.fill(); c.globalAlpha = 1; }
  drawFeatures(c, toS, lw);
  if (!S.map.link && stereoShown()) {                                         // where the stereo view is
    const [ew, eh] = eyeSize(); const Li = inv(viewM(ew, eh));
    const q = [[0, 0], [ew, 0], [ew, eh], [0, eh]].map(k => { const w = app(Li, k[0], k[1]); const G = groundUV(w[0], w[1]); return m2s(P, G[0], G[1]); });
    c.strokeStyle = 'rgba(255,255,255,.7)'; c.setLineDash([6 * dpr(), 5 * dpr()]); c.lineWidth = 1.5 * dpr(); c.beginPath(); q.forEach((p, i) => i ? c.lineTo(p[0], p[1]) : c.moveTo(p[0], p[1])); c.closePath(); c.stroke(); c.setLineDash([]);
  }
  const cu = cursorUVD();
  if (cu) { const q = toS(cu), r = 11 * dpr(); c.lineWidth = 3 * dpr(); c.strokeStyle = 'rgba(0,0,0,.75)'; cross(c, q, r); c.lineWidth = 1.3 * dpr(); c.strokeStyle = '#fff'; cross(c, q, r); }
  // scale bar and north arrow
  const want = 110 * dpr() / P.s, pw = 10 ** Math.floor(Math.log10(want)), len = [5, 2, 1].map(m => m * pw).find(v => v <= want) || pw, px = len * P.s;
  const x0 = W / 2 - px / 2, y0 = H - 16 * dpr();
  c.fillStyle = 'rgba(0,0,0,.55)'; c.fillRect(x0 - 6 * dpr(), y0 - 16 * dpr(), px + 12 * dpr(), 24 * dpr());
  c.strokeStyle = '#fff'; c.lineWidth = 2 * dpr(); c.beginPath(); c.moveTo(x0, y0 - 4 * dpr()); c.lineTo(x0, y0); c.lineTo(x0 + px, y0); c.lineTo(x0 + px, y0 - 4 * dpr()); c.stroke();
  c.fillStyle = '#fff'; c.textAlign = 'center'; c.fillText(len >= 1000 ? (len / 1000) + ' km' : len + ' m', W / 2, y0 - 5 * dpr()); c.textAlign = 'start';
  const nx = P.ex[1], ny = P.ey[1], ax = W - 26 * dpr(), ay = 78 * dpr(), al = 8 * dpr();      // north on screen
  c.fillStyle = 'rgba(0,0,0,.55)'; c.beginPath(); c.arc(ax, ay, 22 * dpr(), 0, 7); c.fill(); c.fillStyle = '#fff';
  c.strokeStyle = '#fff'; c.lineWidth = 2 * dpr(); c.beginPath(); c.moveTo(ax - nx * al, ay - ny * al); c.lineTo(ax + nx * al, ay + ny * al); c.stroke();
  c.beginPath(); c.moveTo(ax + nx * (al + 4 * dpr()), ay + ny * (al + 4 * dpr())); c.lineTo(ax + nx * al - ny * 5 * dpr(), ay + ny * al + nx * 5 * dpr()); c.lineTo(ax + nx * al + ny * 5 * dpr(), ay + ny * al - nx * 5 * dpr()); c.fill(); c.textAlign = 'center'; c.fillText('N', ax + nx * (al + 10 * dpr()), ay + ny * (al + 10 * dpr()) + 4 * dpr()); c.textAlign = 'start';
}
function drawOrthoMap(c, P, o) {
  const cs = [[0, 0], [P.W, 0], [0, P.H], [P.W, P.H]].map(k => s2m(P, k[0], k[1]));
  const X0 = Math.min(...cs.map(g => g[0])), X1 = Math.max(...cs.map(g => g[0])), Y0 = Math.min(...cs.map(g => g[1])), Y1 = Math.max(...cs.map(g => g[1]));
  const top = o.levels.length - 1, want = Math.max(0, Math.min(top, Math.floor(Math.log2(1 / (P.s * o.res)) + 0.0001)));
  c.imageSmoothingEnabled = true;
  const drawLevel = (k, request) => {
    const r = o.res * 2 ** k, span = o.tile * r, L = o.levels[k];
    const tx0 = Math.max(0, Math.floor((X0 - o.x0) / span)), tx1 = Math.min(L.nx - 1, Math.floor((X1 - o.x0) / span));
    const ty0 = Math.max(0, Math.floor((o.y1 - Y1) / span)), ty1 = Math.min(L.ny - 1, Math.floor((o.y1 - Y0) / span));
    if ((tx1 - tx0 + 1) * (ty1 - ty0 + 1) > 400) return;
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
      const t = getOTile(o, k, tx, ty, request); if (!t) continue;
      const q = m2s(P, o.x0 + tx * span, o.y1 - ty * span), a = P.s * r;
      c.setTransform(a * P.ex[0], a * P.ey[0], -a * P.ex[1], -a * P.ey[1], q[0], q[1]);
      c.drawImage(t.bmp, 0, 0, t.w, t.h, 0, 0, t.w + 0.5, t.h + 0.5);
    }
  };
  const tt = getOTile(o, top, 0, 0); if (tt) tt.pinned = true;
  drawLevel(top, true);
  for (let k = Math.min(top - 1, want + 3); k > want; k--) drawLevel(k, false);
  drawLevel(want, true);
  c.setTransform(1, 0, 0, 1, 0, 0);
}
function drawGrid(c, P) {
  const step = 10 ** Math.ceil(Math.log10(80 * dpr() / P.s)); const cs = [[0, 0], [P.W, 0], [0, P.H], [P.W, P.H]].map(k => s2m(P, k[0], k[1]));
  const X0 = Math.min(...cs.map(g => g[0])), X1 = Math.max(...cs.map(g => g[0])), Y0 = Math.min(...cs.map(g => g[1])), Y1 = Math.max(...cs.map(g => g[1]));
  c.strokeStyle = '#2a2d33'; c.lineWidth = 1;
  for (let x = Math.ceil(X0 / step) * step; x <= X1; x += step) { const a = m2s(P, x, Y0), b = m2s(P, x, Y1); c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.stroke(); }
  for (let y = Math.ceil(Y0 / step) * step; y <= Y1; y += step) { const a = m2s(P, X0, y), b = m2s(P, X1, y); c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.stroke(); }
  c.fillStyle = '#9aa0a6'; c.fillText('No ortho layer for this pair. Add one with prep/add_ortho.py.', 12 * dpr(), 24 * dpr());
}

// ---------------------------------------------------------------- cursor
function localFromMouse(mx, my) {          // device px on the stereo canvas -> eye-local px of the left eye
  const W = canvas.width, H = canvas.height;
  if (S.mode === 'sbs' || S.mode === 'cross') return [mx % Math.floor(W/2), my];
  if (S.mode === 'sbs-half') return [(mx % Math.floor(W/2)) * 2, my];
  if (S.mode === 'tb-half') return [mx, (my % Math.floor(H/2)) * 2];
  return [mx, my];
}
function stereoLocal(dev) { const [ew] = eyeSize(); const l = localFromMouse(dev[0], dev[1]); return S.flipL ? [ew - l[0], l[1]] : l; }
function mouseWorld() { const [ew, eh] = eyeSize(); const l = stereoLocal(S.mouse); return app(inv(viewM(ew, eh)), l[0], l[1]); }
function cursorUVD() {
  if (S.cpane === 'map' && S.mm && hasEO()) { const P = mapParams(); const G = s2m(P, S.mm[0], S.mm[1]); return drape(G[0], G[1]); }
  if (S.cpane === 'stereo' && S.mouse) { const [u, v] = mouseWorld(); return [u, v, S.snap ? dispAt(u, v) : S.cursorD]; }
  return null;
}

// Both panes expose the same small interface so the tools work the same in each.
const panes = {
  stereo: { el: canvas, name: 'stereo',
    set(e) { const r = canvas.getBoundingClientRect(); S.mouse = [(e.clientX - r.left) * dpr(), (e.clientY - r.top) * dpr()]; S.cpane = 'stereo'; },
    local() { return stereoLocal(S.mouse); },
    screenOf(p) { const [ew, eh] = eyeSize(); return app(viewM(ew, eh), p[0], p[1]); },
    panStart() { return { c: S.c.slice() }; },
    panBy(st, dx, dy) { let sx = dx, sy = dy; if (S.mode === 'sbs-half') sx *= 2; if (S.mode === 'tb-half') sy *= 2; if (S.flipL) sx = -sx;
      const a = -S.rot, wx = (Math.cos(a)*sx - Math.sin(a)*sy) / S.s, wy = (Math.sin(a)*sx + Math.cos(a)*sy) / S.s; S.c = [st.c[0] - wx, st.c[1] - wy]; },
    zoomAt(f) { const before = S.mouse ? mouseWorld() : S.c.slice(); S.s = Math.max(0.005, Math.min(16, S.s * f));
      if (S.mouse) { const after = mouseWorld(); S.c = [S.c[0] + before[0] - after[0], S.c[1] + before[1] - after[1]]; } },
  },
  map: { el: mapCv, name: 'map',
    set(e) { const r = mapCv.getBoundingClientRect(); S.mm = [(e.clientX - r.left) * dpr(), (e.clientY - r.top) * dpr()]; S.cpane = 'map'; },
    local() { return S.mm; },
    screenOf(p) { const G = groundOf(p); return G ? m2s(mapParams(), G[0], G[1]) : [NaN, NaN]; },
    panStart() { const P = mapParams(); return { P, G: [P.cx, P.cy] }; },
    panBy(st, dx, dy) { const P = st.P; setMapCentre([st.G[0] - (dx*P.ex[0] + dy*P.ey[0]) / P.s, st.G[1] - (dx*P.ex[1] + dy*P.ey[1]) / P.s]); },
    zoomAt(f) { const pt = S.mm || [mapCv.width / 2, mapCv.height / 2]; const P0 = mapParams(), before = s2m(P0, pt[0], pt[1]);
      if (S.map.link) S.s = Math.max(0.005, Math.min(16, S.s * f)); else S.map.s = Math.max(1e-4, Math.min(400, S.map.s * f));
      const P1 = mapParams(), after = s2m(P1, pt[0], pt[1]); setMapCentre([P1.cx + before[0] - after[0], P1.cy + before[1] - after[1]]); },
  },
};

// ---------------------------------------------------------------- editing
const now = () => new Date().toISOString().slice(0, 19) + 'Z';
const newFeat = type => ({ id: S.nextId++, type, pts: [], props: { cls: S.cls, conf: S.conf, note: '', created: now(), edited: now() } });
function pushHist() { S.hist.push(JSON.stringify({ feats: S.feats, nextId: S.nextId })); if (S.hist.length > 200) S.hist.shift(); S.redo = []; }
function restore(j) { const o = JSON.parse(j); S.feats = o.feats; S.nextId = o.nextId; S.sel = null; S.selV = null; showSel(); save(); dirty(); }
function undo() {
  if (S.cur) { S.cur.pts.pop(); if (!S.cur.pts.length) S.cur = null; dirty(); return; }
  if (!S.hist.length) { msg('Nothing to undo.'); return; }
  S.redo.push(JSON.stringify({ feats: S.feats, nextId: S.nextId })); restore(S.hist.pop());
}
function redo() { if (!S.redo.length) { msg('Nothing to redo.'); return; } S.hist.push(JSON.stringify({ feats: S.feats, nextId: S.nextId })); restore(S.redo.pop()); }
const touched = f => { f.props.edited = now(); };

// nearest existing vertex within reach, so neighbouring wetlands can share boundaries exactly
function snapCandidate(pane, skip) {
  if (!S.vsnap) return null; const L = pane.local(); if (!L) return null;
  const tol = 12 * dpr(); let best = null, bd = tol;
  const consider = (p, fi, vi) => { if (skip && skip.fi === fi && skip.vi === vi) return; const d = dist(pane.screenOf(p), L); if (d < bd) { bd = d; best = p; } };
  S.feats.forEach((f, fi) => f.pts.forEach((p, vi) => consider(p, fi, vi)));
  if (S.cur && S.cur.pts.length) consider(S.cur.pts[0], -1, 0);
  return best;
}
function pointFor(pane, skip) { const c = snapCandidate(pane, skip); if (c) return c.slice(); const p = cursorUVD(); return p && p.map(v => +v.toFixed(3)); }

function addVertex(pane) {
  if (!cursorUVD()) return;
  if (S.tool === 'point') { pushHist(); const f = newFeat('Point'); f.pts.push(pointFor(pane)); S.feats.push(f); save(); dirty(); return; }
  if (!S.cur) S.cur = newFeat(S.tool === 'line' ? 'LineString' : 'Polygon');
  if (S.cur.type === 'Polygon' && S.cur.pts.length >= 3 && dist(pane.screenOf(S.cur.pts[0]), pane.local()) < 14 * dpr()) { finish(); return; }
  S.cur.pts.push(pointFor(pane)); showDraw(); dirty();
}
function finish() {
  if (!S.cur) return;
  S.cur.pts = S.cur.pts.filter((p, i, A) => !i || Math.hypot(p[0] - A[i-1][0], p[1] - A[i-1][1]) > 0.05);   // double-click leaves a repeat
  if (S.cur.type === 'Polygon' && S.cur.pts.length > 3 && Math.hypot(S.cur.pts[0][0] - S.cur.pts.at(-1)[0], S.cur.pts[0][1] - S.cur.pts.at(-1)[1]) <= 0.05) S.cur.pts.pop();
  const n = S.cur.pts.length;
  if ((S.cur.type === 'LineString' && n >= 2) || (S.cur.type === 'Polygon' && n >= 3)) {
    pushHist(); S.feats.push(S.cur); save();
    msg(`${S.cur.type === 'Polygon' ? 'Polygon' : 'Line'} ${S.cur.id} saved as ${CLS[S.cur.props.cls][1].toLowerCase()}.`, 2500);
  } else if (n) msg(S.cur.type === 'Polygon' ? 'A polygon needs at least 3 points.' : 'A line needs at least 2 points.');
  S.cur = null; showDraw(); dirty();
}
function cancelDraw() { S.cur = null; showDraw(); dirty(); }

function hitTest(pane, touch) {
  const L = pane.local(); if (!L) return null; const tol = (touch ? 20 : 9) * dpr(), so = p => pane.screenOf(p);
  if (S.sel !== null && S.feats[S.sel]) { const f = S.feats[S.sel];
    for (let i = 0; i < f.pts.length; i++) if (dist(so(f.pts[i]), L) < tol) return { kind: 'vertex', fi: S.sel, vi: i };
    if (f.type !== 'Point') { const n = f.pts.length, m = f.type === 'Polygon' ? n : n - 1;
      for (let i = 0; i < m; i++) { const a = so(f.pts[i]), b = so(f.pts[(i+1) % n]); if (dist([(a[0]+b[0])/2, (a[1]+b[1])/2], L) < tol) return { kind: 'mid', fi: S.sel, vi: i }; } } }
  let best = null;
  S.feats.forEach((f, fi) => { const P = f.pts.map(so); let d = Infinity;
    if (f.type === 'Point') d = dist(P[0], L);
    else { const n = P.length, m = f.type === 'Polygon' ? n : n - 1; for (let i = 0; i < m; i++) d = Math.min(d, segDist(L, P[i], P[(i+1) % n]));
      if (f.type === 'Polygon' && d >= tol && inPoly(L, P)) d = tol * 0.99; }
    if (d < tol && (!best || d < best.d)) best = { kind: 'feat', fi, d }; });
  return best;
}
function select(fi, vi = null) { S.sel = fi; S.selV = vi; showSel(); dirty(); }
function deleteSelected() {
  if (S.sel === null) return false; const f = S.feats[S.sel]; if (!f) return false;
  if (S.selV !== null && f.type !== 'Point') { const min = f.type === 'Polygon' ? 3 : 2;
    if (f.pts.length <= min) { msg(`That would leave fewer than ${min} points; delete the whole feature instead.`); return true; }
    pushHist(); f.pts.splice(S.selV, 1); touched(f); S.selV = null; }
  else { pushHist(); S.feats.splice(S.sel, 1); S.sel = null; S.selV = null; }
  save(); showSel(); dirty(); return true;
}

// ---------------------------------------------------------------- pointer input (both panes)
let drag = null; const touches = new Map(); let pinch = null;
const centroid = () => { const p = [...touches.values()]; return [(p[0].x + p[1].x) / 2, (p[0].y + p[1].y) / 2]; };
const pDist = () => { const p = [...touches.values()]; return Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y); };
function onDown(e, pane) {
  try { pane.el.setPointerCapture(e.pointerId); } catch (err) {}
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY }); pane.set(e);
  if (touches.size === 2) { pinch = { pane, d: pDist(), c: centroid(), st: pane.panStart(), last: 1 }; drag = null; S.snapHint = null; dirty(); return; }
  if (touches.size > 2) return;
  const touch = e.pointerType === 'touch' || e.pointerType === 'pen';
  const forcePan = e.button === 1 || e.button === 2;
  drag = { pane, x: e.clientX, y: e.clientY, st: pane.panStart(), moved: false, kind: 'pan', touch };
  if (forcePan) return;
  if (S.tool === 'edit') {
    const h = hitTest(pane, touch);
    if (h && h.kind === 'vertex') { drag.kind = 'vertex'; drag.fi = h.fi; drag.vi = h.vi; select(h.fi, h.vi); }
    else if (h && h.kind === 'mid') { const f = S.feats[h.fi], a = f.pts[h.vi], b = f.pts[(h.vi + 1) % f.pts.length];
      pushHist(); f.pts.splice(h.vi + 1, 0, a.map((v, i) => +((v + b[i]) / 2).toFixed(3))); touched(f);
      drag.kind = 'vertex'; drag.fi = h.fi; drag.vi = h.vi + 1; drag.pushed = true; select(h.fi, h.vi + 1); }
    else if (h) { drag.kind = 'select'; drag.fi = h.fi; }
  } else if ((S.tool === 'line' || S.tool === 'poly') && S.trace) { drag.kind = 'trace'; addVertex(pane); drag.last = pane.local().slice(); }
  dirty();
}
function onMove(e, pane) {
  pane.set(e);
  if (touches.has(e.pointerId)) touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pinch && touches.size === 2) {
    const r = pane.el.getBoundingClientRect(), c = centroid();
    if (pane === panes.stereo) S.mouse = [(c[0] - r.left) * dpr(), (c[1] - r.top) * dpr()]; else S.mm = [(c[0] - r.left) * dpr(), (c[1] - r.top) * dpr()];
    pane.panBy(pinch.st, (c[0] - pinch.c[0]) * dpr(), (c[1] - pinch.c[1]) * dpr());
    const f = pDist() / pinch.d; pane.zoomAt(f / pinch.last); pinch.last = f; pinch.st = pane.panStart(); pinch.c = c;
    dirty(); return;
  }
  if (drag && drag.pane === pane) {
    const dx = (e.clientX - drag.x) * dpr(), dy = (e.clientY - drag.y) * dpr();
    if (Math.hypot(dx, dy) > (drag.touch ? 8 : 3) * dpr()) drag.moved = true;
    if (drag.kind === 'pan' || drag.kind === 'select') { if (drag.moved) { drag.kind = 'pan'; pane.panBy(drag.st, dx, dy); } }
    else if (drag.kind === 'vertex' && drag.moved) { const f = S.feats[drag.fi]; if (!f) return;
      if (!drag.pushed) { pushHist(); drag.pushed = true; }
      S.snapHint = snapCandidate(pane, { fi: drag.fi, vi: drag.vi }); f.pts[drag.vi] = pointFor(pane, { fi: drag.fi, vi: drag.vi }); touched(f); }
    else if (drag.kind === 'trace') { const L = pane.local(); if (dist(L, drag.last) > 10 * dpr()) { if (S.cur) S.cur.pts.push(pointFor(pane)); drag.last = L.slice(); } }
  } else if (!drag && S.tool !== 'nav') S.snapHint = (S.tool === 'edit') ? null : snapCandidate(pane);
  dirty();
}
function onUp(e, pane) {
  touches.delete(e.pointerId);
  if (pinch) { if (touches.size < 2) pinch = null; drag = null; return; }
  const d = drag; drag = null; S.snapHint = null;
  if (d && d.pane === pane) {
    if (d.kind === 'vertex' && d.pushed) { save(); showSel(); }
    else if (!d.moved) {
      if (S.tool === 'point' || S.tool === 'line' || S.tool === 'poly') { if (d.kind !== 'trace') addVertex(pane); }
      else if (S.tool === 'edit') { if (d.kind === 'select') select(d.fi); else if (d.kind === 'pan') select(null); }
    }
  }
  if (e.pointerType === 'touch' && S.tool === 'nav') { S.mouse = null; S.mm = null; S.cpane = null; }
  dirty();
}
for (const pane of Object.values(panes)) {
  const el = pane.el;
  el.addEventListener('pointerdown', e => onDown(e, pane));
  el.addEventListener('pointermove', e => onMove(e, pane));
  el.addEventListener('pointerup', e => onUp(e, pane));
  el.addEventListener('pointercancel', e => { touches.delete(e.pointerId); pinch = null; drag = null; });
  el.addEventListener('pointerleave', e => { if (e.pointerType !== 'touch' && !drag && S.cpane === pane.name) { S.cpane = null; S.snapHint = null; dirty(); } });
  el.addEventListener('contextmenu', e => e.preventDefault());
  el.addEventListener('dblclick', e => { e.preventDefault(); if (S.cur) finish(); });
  el.addEventListener('wheel', e => { e.preventDefault(); pane.set(e);
    if (e.altKey && pane === panes.stereo) { if (S.snap) { S.cursorD = cursorUVD()[2]; setSnap(false); } S.cursorD += (e.deltaY < 0 ? 1 : -1) * (e.shiftKey ? 10 : 0.5); dirty(); return; }
    pane.zoomAt(Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0015))); dirty(); }, { passive: false });
}
function zoomView(f) {                     // buttons and keys: about the centre of the pane in use
  const pane = (S.view === 'map' || S.cpane === 'map') ? panes.map : panes.stereo;
  const keep = [S.mouse, S.mm]; S.mouse = null; S.mm = null; pane.zoomAt(f); [S.mouse, S.mm] = keep; dirty();
}

// ---------------------------------------------------------------- readout
const fmtArea = a => a >= 10000 ? (a / 10000).toFixed(2) + ' ha' : a.toFixed(0) + ' m²';
function measure(f) {
  const G = f.pts.map(groundOf); if (G.some(g => !g)) return null;
  if (f.type === 'Polygon') { let a = 0; for (let i = 0, j = G.length - 1; i < G.length; j = i++) a += (G[j][0] * G[i][1] - G[i][0] * G[j][1]); return { area: Math.abs(a) / 2 }; }
  if (f.type === 'LineString') { let l = 0; for (let i = 1; i < G.length; i++) l += Math.hypot(G[i][0] - G[i-1][0], G[i][1] - G[i-1][1]); return { length: l }; }
  return {};
}
function updateInfo() {
  const el = $('info'); if (!S.meta) return; let t = '';
  const c = cursorUVD();
  if (c) { const [u, v, d] = c;
    const M = modelPoint(u, v, d);
    if (M && S.meta.mode === 'eo') { t += `X ${M[0].toFixed(2)}  Y ${M[1].toFixed(2)}  Z ${M[2].toFixed(2)}\n`;
      const Z = utmZone(S.meta.crs); if (Z) { const ll = utmInv(M[0], M[1], Z); t += `lon ${ll[0].toFixed(6)}  lat ${ll[1].toFixed(6)}\n`; } }
    else t += `epipolar ${u.toFixed(0)}, ${v.toFixed(0)}   parallax ${d.toFixed(1)} px\n`;
  }
  const gsd = S.meta.height ? S.meta.height.gsd_m : null;
  t += `zoom ${(S.s*100).toFixed(0)}%${gsd ? `  (${(gsd/S.s).toFixed(2)} m per screen px)` : ''}`;
  if (!S.snap) t += `\ncursor height set by hand (parallax ${S.cursorD.toFixed(1)} px)`;
  if (S.cur) t += `\ndrawing: ${S.cur.pts.length} points`;
  t += `\n${S.feats.length} features, ${S.canSave ? 'saved in this browser' : 'not saved here: export to keep'}`;
  el.textContent = t;
}

// ---------------------------------------------------------------- keys
const modeList = ['anaglyph', 'rows', 'sbs', 'sbs-half', 'tb-half', 'cross', 'cols', 'checker', 'wiggle', 'left', 'right'];
window.addEventListener('keydown', e => {
  const tag = e.target && e.target.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  const k = e.key, big = e.shiftKey ? 10 : 1, pan = 120 / S.s;
  if ((e.ctrlKey || e.metaKey) && (k === 'z' || k === 'Z')) { e.shiftKey ? redo() : undo(); e.preventDefault(); return; }
  if ((e.ctrlKey || e.metaKey) && (k === 'y' || k === 'Y')) { redo(); e.preventDefault(); return; }
  if (e.ctrlKey || e.metaKey) return;
  if (k === 'ArrowUp' && e.shiftKey) { S.dyR -= 0.5; $('dy').value = S.dyR; }
  else if (k === 'ArrowDown' && e.shiftKey) { S.dyR += 0.5; $('dy').value = S.dyR; }
  else if (k === 'ArrowLeft') S.c[0] -= pan; else if (k === 'ArrowRight') S.c[0] += pan;
  else if (k === 'ArrowUp') S.c[1] -= pan; else if (k === 'ArrowDown') S.c[1] += pan;
  else if (k === '+' || k === '=') zoomView(1.25); else if (k === '-' || k === '_') zoomView(0.8);
  else if (k === '[' || k === '{') setP(S.P - big); else if (k === ']' || k === '}') setP(S.P + big);
  else if (k === 'PageUp' || k === 'PageDown') { if (S.snap) { const c = cursorUVD(); S.cursorD = c ? c[2] : S.P; setSnap(false); } S.cursorD += (k === 'PageUp' ? 0.5 : -0.5) * big; }
  else if (k === 'g' || k === 'G') setSnap(!S.snap);
  else if (k === 's' || k === 'S') { S.swap = !S.swap; $('swap').classList.toggle('on', S.swap); }
  else if (k === 'm' || k === 'M') setMode(modeList[(modeList.indexOf(S.mode) + 1) % modeList.length]);
  else if (k === 'v' || k === 'V') setView({ stereo: 'split', split: 'map', map: 'stereo' }[S.view]);
  else if (k === 'n' || k === 'N') setTool('nav'); else if (k === 'p' || k === 'P') setTool('point');
  else if (k === 'l' || k === 'L') setTool('line'); else if (k === 'a' || k === 'A') setTool('poly'); else if (k === 'e' || k === 'E') setTool('edit');
  else if (k === 't' || k === 'T') setTrace(!S.trace);
  else if (k === 'Enter') finish();
  else if (k === 'Escape') { if (S.cur) cancelDraw(); else select(null); $('help').style.display = 'none'; $('exp').style.display = 'none'; closeMenu(); setSettings(false); }
  else if (k === 'Backspace') { if (S.cur) undo(); else deleteSelected(); }
  else if (k === 'Delete') deleteSelected();
  else if (k === 'o' || k === 'O') toggleOv();
  else if (k === 'c' || k === 'C') { document.body.classList.toggle('clean'); setTimeout(layout, 50); }
  else if (k === 'f' || k === 'F') { try { const p = document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen(); if (p && p.catch) p.catch(() => msg('Fullscreen is not allowed here; use the browser\'s own fullscreen (F11).')); } catch (err) {} }
  else if (k === 'h' || k === 'H' || k === '?') { const h = $('help'); h.style.display = h.style.display === 'block' ? 'none' : 'block'; }
  else return;
  e.preventDefault(); dirty();
});
window.addEventListener('resize', () => layout());
document.addEventListener('fullscreenchange', () => setTimeout(layout, 100));

// ---------------------------------------------------------------- UI wiring
function setP(p) { S.P = p; const r = $('par'); const base = S.meta ? Math.round(S.meta.parallax_median || 0) : 0;
  r.min = base - 600; r.max = base + 600; r.value = p; $('parV').textContent = `${Math.round(p - base) >= 0 ? '+' : ''}${Math.round(p - base)} px`; dirty(); }
// Set a button's words without removing its icon.
function setLabel(el, t) { const l = el.querySelector ? el.querySelector('.lab') : null; (l || el).textContent = t; }
function setSnap(v) { S.snap = v; $('snap').classList.toggle('on', v); dirty(); }
function setMode(m) { S.mode = m; $('mode').value = m; $('anaWrap').style.display = m === 'anaglyph' ? '' : 'none';
  if (wigT) { clearInterval(wigT); wigT = 0; } if (m === 'wiggle') wigT = setInterval(() => { S.wig ^= 1; dirty(); }, 160); dirty(); }
let wigT = 0;
function setTool(t) { if (S.cur) finish(); S.tool = t; S.snapHint = null;
  for (const [id, v] of [['tNav', 'nav'], ['tPoint', 'point'], ['tLine', 'line'], ['tPoly', 'poly'], ['tEdit', 'edit']]) $(id).classList.toggle('on', v === t);
  if (t !== 'edit') select(null); showDraw(); dirty(); }
function setTrace(v) { S.trace = v; $('trace').classList.toggle('on', v); }
function setView(v) { S.view = v; $('view').value = v; document.body.classList.remove('view-stereo', 'view-split', 'view-map'); document.body.classList.add('view-' + v);
  for (const [id, w] of [['vStereo', 'stereo'], ['vSplit', 'split'], ['vMap', 'map']]) $(id).classList.toggle('on', v === w); layout(); }
function setOrtho(i) { S.orthoIdx = i; $('orthoSel').value = String(i); dirty(); }
function setLink(v) {
  if (v && !S.map.link && hasEO()) { const p = drape(S.map.c[0], S.map.c[1]); S.c = [p[0], p[1]]; const P = mapParams(); if (P.s > 0) S.s *= S.map.s / P.s; }
  if (!v && S.map.link && hasEO()) { const P = mapParams(); S.map.c = [P.cx, P.cy]; S.map.s = P.s; }
  S.map.link = v; $('mapLink').classList.toggle('on', v); $('mapLink').textContent = v ? 'Linked' : 'Unlinked';
  $('mapNorth').style.display = v ? '' : 'none'; dirty(); }
function setNorth(v) { S.map.north = v; $('mapNorth').classList.toggle('on', v); dirty(); }
function toggleOv() { S.showOv = !S.showOv; setLabel($('ovToggle'), S.showOv ? 'Hide overlays' : 'Show overlays'); dirty(); }
function showDraw() { const on = S.tool === 'point' || S.tool === 'line' || S.tool === 'poly'; $('drawBar').style.display = on ? 'flex' : 'none'; document.body.classList.toggle('drawing', on);
  const lp = S.tool === 'line' || S.tool === 'poly'; for (const id of ['trace', 'dFinish', 'dUndo', 'dCancel']) $(id).style.display = lp ? '' : 'none';
  $('dFinish').disabled = !S.cur; $('dCancel').disabled = !S.cur; $('dUndo').disabled = !S.cur; }
function showSel() {
  const box = $('sel'), f = S.sel !== null ? S.feats[S.sel] : null;
  if (!f) { box.style.display = 'none'; return; }
  box.style.display = 'block'; const m = measure(f) || {};
  $('selTitle').textContent = `${f.type === 'Polygon' ? 'Polygon' : f.type === 'LineString' ? 'Line' : 'Point'} ${f.id}` +
    (m.area !== undefined ? ` · ${fmtArea(m.area)}` : m.length !== undefined ? ` · ${m.length.toFixed(0)} m` : '');
  $('selCls').value = f.props.cls; $('selConf').value = f.props.conf; $('selNote').value = f.props.note || '';
  $('selDelV').style.display = (S.selV !== null && f.type !== 'Point') ? '' : 'none';
}
function layout() { const h = document.body.classList.contains('clean') ? 0 : $('bar').offsetHeight; $('stage').style.top = h + 'px'; $('msg').style.top = (h + 8) + 'px'; dirty(); }

function fillClassSelect(sel) { sel.innerHTML = ''; for (const [code, name] of CLASSES) { const o = document.createElement('option'); o.value = code; o.textContent = code === 'WET' ? name : `${code} ${name}`; sel.appendChild(o); } }
fillClassSelect($('cls')); fillClassSelect($('selCls'));
$('cls').value = S.cls;
$('cls').onchange = e => { S.cls = e.target.value; if (S.cur) S.cur.props.cls = S.cls; dirty(); };
$('conf').onchange = e => { S.conf = e.target.value; if (S.cur) S.cur.props.conf = S.conf; dirty(); };
const selEdit = (k, v) => { const f = S.feats[S.sel]; if (!f || f.props[k] === v) return; pushHist(); f.props[k] = v; touched(f); save(); showSel(); dirty(); };
$('selCls').onchange = e => selEdit('cls', e.target.value);
$('selConf').onchange = e => selEdit('conf', e.target.value);
$('selNote').onchange = e => selEdit('note', e.target.value);
$('selDel').onclick = () => { S.selV = null; deleteSelected(); };
$('selDelV').onclick = () => deleteSelected();
$('selClose').onclick = () => select(null);

$('mode').onchange = e => setMode(e.target.value);
$('view').onchange = e => setView(e.target.value);
$('orthoSel').onchange = e => setOrtho(+e.target.value);
$('orthoA').oninput = e => { S.orthoA = +e.target.value; $('orthoAv').textContent = Math.round(S.orthoA * 100) + '%'; dirty(); };
$('mapLink').onclick = () => setLink(!S.map.link);
$('mapNorth').onclick = () => setNorth(!S.map.north);
$('zIn').onclick = () => zoomView(1.5);
$('zOut').onclick = () => zoomView(1 / 1.5);
for (const [id, v] of [['vStereo', 'stereo'], ['vSplit', 'split'], ['vMap', 'map']]) $(id).onclick = () => setView(v);
// Data menu and settings drawer
const menu = $('dataMenu'), closeMenu = () => menu.classList.remove('open');
$('dataBtn').onclick = e => { e.stopPropagation(); menu.classList.toggle('open'); };
document.addEventListener('pointerdown', e => { const w = $('dataWrap'); if (menu.classList.contains('open') && w.contains && !w.contains(e.target)) closeMenu(); });
function setSettings(v) { $('settings').classList.toggle('open', v); $('more').classList.toggle('on', v); }
$('setClose').onclick = () => setSettings(false);
$('msg').onclick = () => { $('msg').style.display = 'none'; };
if (self.ResizeObserver) { const ro = new ResizeObserver(() => layout()); ro.observe($('bar')); ro.observe($('stage')); }
$('ana').onchange = e => { S.ana = e.target.value; dirty(); };
$('par').oninput = e => setP(+e.target.value);
$('swap').onclick = () => { S.swap = !S.swap; $('swap').classList.toggle('on', S.swap); dirty(); };
$('snap').onclick = () => setSnap(!S.snap);
$('vsnap').onclick = () => { S.vsnap = !S.vsnap; $('vsnap').classList.toggle('on', S.vsnap); };
$('tNav').onclick = () => setTool('nav'); $('tPoint').onclick = () => setTool('point'); $('tLine').onclick = () => setTool('line');
$('tPoly').onclick = () => setTool('poly'); $('tEdit').onclick = () => setTool('edit');
$('undo').onclick = undo; $('redo').onclick = redo;
$('trace').onclick = () => setTrace(!S.trace);
$('dFinish').onclick = finish; $('dUndo').onclick = undo; $('dCancel').onclick = cancelDraw;
$('ovToggle').onclick = () => { toggleOv(); closeMenu(); };
$('more').onclick = () => setSettings(!$('settings').classList.contains('open'));
$('helpBtn').onclick = () => { const h = $('help'); h.style.display = h.style.display === 'block' ? 'none' : 'block'; };
$('help').onclick = () => $('help').style.display = 'none';
for (const [id, key] of [['bri', 'bri'], ['con', 'con'], ['gam', 'gam']]) $(id).oninput = e => { S[key] = +e.target.value; dirty(); };
$('rot').oninput = e => { S.rot = (+e.target.value || 0) * Math.PI / 180; dirty(); };
$('dy').oninput = e => { S.dyR = +e.target.value || 0; dirty(); };
$('rotR').oninput = e => { S.rotR = +e.target.value || 0; dirty(); };
$('flipL').onchange = e => { S.flipL = e.target.checked; dirty(); };
$('flipR').onchange = e => { S.flipR = e.target.checked; dirty(); };
$('parity').onchange = e => { S.parity = e.target.checked; dirty(); };
$('clear').onclick = () => { const b = $('clear');
  if (!S.feats.length) { msg('Nothing to clear.'); return; }
  if (!b.dataset.arm) { b.dataset.arm = 1; setLabel(b, `Click again to delete ${S.feats.length}`); setTimeout(() => { delete b.dataset.arm; setLabel(b, 'Clear all features'); }, 3000); return; }
  delete b.dataset.arm; setLabel(b, 'Clear all features'); closeMenu(); pushHist(); S.feats = []; S.cur = null; select(null); save(); dirty(); msg('All features deleted. Undo brings them back.'); };
$('export').onclick = () => { closeMenu(); showExport(); };
$('loadOv').onclick = () => { closeMenu(); $('fileOv').click(); };
$('fileOv').onchange = async e => { const f = e.target.files[0]; if (!f) return; try { addOverlay(JSON.parse(await f.text()), f.name); } catch (err) { msg('Could not read that file: ' + err.message); } e.target.value = ''; };
$('importBtn').onclick = () => { closeMenu(); $('fileEdit').click(); };
$('fileEdit').onchange = async e => { const f = e.target.files[0]; if (!f) return; try { importFeatures(JSON.parse(await f.text()), f.name); } catch (err) { msg('Could not read that file: ' + err.message); } e.target.value = ''; };
$('openLocal').onclick = () => { closeMenu(); $('fileImgs').click(); };
$('fileImgs').onchange = e => { const fs = [...e.target.files]; if (fs.length !== 2) { msg('Pick exactly two images (left, then right).'); return; } openLocal(fs); e.target.value = ''; };

// ---------------------------------------------------------------- storage
const storeKey = () => 'stereo-viewer:' + (S.meta ? S.meta.name : '');
function testStore() { try { localStorage.setItem('stereo-viewer:test', '1'); localStorage.removeItem('stereo-viewer:test'); return true; } catch (e) { return false; } }
function save() { if (!S.canSave) return; try { localStorage.setItem(storeKey(), JSON.stringify({ v: 2, feats: S.feats, nextId: S.nextId })); } catch (e) { S.canSave = false; msg('This browser stopped saving; use Export to keep your work.', 6000); } }
function load() {
  S.feats = []; S.nextId = 1; S.hist = []; S.redo = [];
  if (!S.canSave) return;
  try { const o = JSON.parse(localStorage.getItem(storeKey()) || 'null'); if (!o) return;
    const arr = Array.isArray(o) ? o : o.feats;                          // older saves were a bare list
    S.feats = arr.map((f, i) => ({ id: f.id || i + 1, type: f.type, pts: f.pts, props: Object.assign({ cls: 'WET', conf: 'high', note: '', created: now(), edited: now() }, f.props || {}) }));
    S.nextId = Math.max(o.nextId || 1, ...S.feats.map(f => f.id + 1));
    if (S.feats.length) msg(`Restored ${S.feats.length} features saved in this browser.`);
  } catch (e) { S.feats = []; }
}

// ---------------------------------------------------------------- export / import
function featureCollection(lonlat) {
  const eo = S.meta.mode === 'eo', Z = eo && utmZone(S.meta.crs);
  const conv = p => { if (!eo) return [p[0], p[1], p[2]]; const M = modelPoint(p[0], p[1], p[2]);
    if (lonlat && Z) { const ll = utmInv(M[0], M[1], Z); return [+ll[0].toFixed(8), +ll[1].toFixed(8), +M[2].toFixed(2)]; } return M.map(v => +v.toFixed(3)); };
  const features = S.feats.map(f => {
    let coords = f.pts.map(conv); const m = eo ? (measure(f) || {}) : {};
    const props = { id: f.id, wetland_code: f.props.cls, wetland_type: (CLS[f.props.cls] || CLS.WET)[1], confidence: f.props.conf, note: f.props.note || '',
      created: f.props.created, edited: f.props.edited, source_pair: S.meta.name };
    if (m.area !== undefined) props.area_m2 = +m.area.toFixed(1); if (m.length !== undefined) props.length_m = +m.length.toFixed(1);
    if (f.type === 'Point') return { type: 'Feature', properties: props, geometry: { type: 'Point', coordinates: coords[0] } };
    if (f.type === 'Polygon') { coords.push(coords[0]); coords = [coords]; }
    return { type: 'Feature', properties: props, geometry: { type: f.type, coordinates: coords } };
  });
  const fc = { type: 'FeatureCollection', name: S.meta.name, features };
  if (eo && !(lonlat && Z) && S.meta.crs) fc.crs = { type: 'name', properties: { name: S.meta.crs.replace('EPSG:', 'urn:ogc:def:crs:EPSG::') } };
  if (!eo) fc.coordinate_space = 'left epipolar image px [u, v, parallax]; see meta.json';
  return fc;
}
function showExport() {
  if (!S.feats.length) { msg('Nothing drawn yet.'); return; }
  const Z = hasEO() && utmZone(S.meta.crs); const crsSel = $('expCrs');
  crsSel.innerHTML = ''; for (const [v, t] of [['crs', hasEO() ? `Frame CRS (${S.meta.crs}), with heights` : 'Image coordinates'], ...(Z ? [['ll', 'Lon/lat (WGS84), with heights']] : [])]) {
    const o = document.createElement('option'); o.value = v; o.textContent = t; crsSel.appendChild(o); }
  const fill = () => { const ll = crsSel.value === 'll'; const text = JSON.stringify(featureCollection(ll), null, 1); $('expText').value = text;
    $('expSave').onclick = () => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'application/geo+json' }));
      a.download = (S.meta.name || 'stereo').replace(/[^\w.-]+/g, '_') + (ll ? '_lonlat' : '') + '_wetlands.geojson'; document.body.appendChild(a); a.click(); a.remove(); }; };
  crsSel.onchange = fill; fill(); $('exp').style.display = 'block';
}
$('expClose').onclick = () => { $('exp').style.display = 'none'; };
$('expCopy').onclick = () => { const t = $('expText'); (navigator.clipboard ? navigator.clipboard.writeText(t.value) : Promise.reject())
  .then(() => msg('Copied.'), () => { t.select(); try { document.execCommand('copy'); msg('Copied.'); } catch (e) { msg('Select the text and copy it.'); } }); };

// GeoJSON in the frame CRS or lon/lat -> rings of map X,Y
function geoParts(fc) {
  const Z = utmZone(S.meta.crs); let lonlat = null; const out = []; let holes = 0;
  const tx = c => { let x = c[0], y = c[1];
    if (lonlat === null) lonlat = Math.abs(x) <= 180 && Math.abs(y) <= 90;
    if (lonlat) { if (!Z) throw new Error('lon/lat data needs a UTM frame CRS; reproject to ' + S.meta.crs); [x, y] = utmFwd(x, y, Z); }
    return [x, y]; };
  for (const ft of (fc.features || [fc])) { const g = ft.geometry || ft; if (!g || !g.coordinates) continue; const props = ft.properties || {};
    const t = g.type, c = g.coordinates;
    const poly = rs => { out.push({ type: 'Polygon', xy: rs[0].map(tx), props }); holes += rs.length - 1; };
    if (t === 'Polygon') poly(c); else if (t === 'MultiPolygon') c.forEach(poly);
    else if (t === 'LineString') out.push({ type: 'LineString', xy: c.map(tx), props }); else if (t === 'MultiLineString') c.forEach(r => out.push({ type: 'LineString', xy: r.map(tx), props }));
    else if (t === 'Point') out.push({ type: 'Point', xy: [tx(c)], props }); else if (t === 'MultiPoint') c.forEach(p => out.push({ type: 'Point', xy: [tx(p)], props })); }
  return { parts: out, holes };
}
const ovColors = ['#3cf0ff', '#9dff4f', '#ff9a3c', '#c88cff'];
function addOverlay(fc, name) {
  if (!hasEO()) { msg('Overlays need a pair prepared with camera orientation (EO).'); return; }
  const { parts } = geoParts(fc);
  const rings = parts.filter(p => p.type !== 'Point').map(p => ({ xy: p.xy, pts: p.xy.map(g => drape(g[0], g[1])), closed: p.type === 'Polygon' }));
  S.overlays.push({ name, color: ovColors[S.overlays.length % ovColors.length], parts: rings }); S.showOv = false; toggleOv();
  msg(`Overlay "${name}": ${rings.length} rings`);
}
function importFeatures(fc, name) {
  if (!hasEO()) { msg('Importing needs a pair prepared with camera orientation (EO).'); return; }
  const { parts, holes } = geoParts(fc); if (parts.length > 5000) { msg(`That file has ${parts.length} features; clip it to the pair's area first.`, 8000); return; }
  pushHist(); let n = 0;
  for (const p of parts) {
    let xy = p.xy; if (p.type === 'Polygon' && xy.length > 1 && dist(xy[0], xy[xy.length - 1]) < 1e-6) xy = xy.slice(0, -1);
    if ((p.type === 'Polygon' && xy.length < 3) || (p.type === 'LineString' && xy.length < 2)) continue;
    const pr = p.props, code = [pr.wetland_code, pr.IT_VALC, pr.class, pr.cls].find(v => v && CLS[v]) || 'WET';
    const f = newFeat(p.type); f.props.cls = code; f.props.conf = ['high', 'medium', 'low'].includes(pr.confidence) ? pr.confidence : 'medium';
    f.props.note = pr.note || (pr.IT_VALDESC ? `imported from ${name}` : '');
    f.pts = xy.map(g => drape(g[0], g[1]).map(v => +v.toFixed(3))); S.feats.push(f); n++;
  }
  save(); dirty(); msg(`Imported ${n} features from ${name} for editing${holes ? ` (${holes} holes left out: draw islands as Upland)` : ''}. Undo removes them.`, 7000);
}

// ---------------------------------------------------------------- loading
function fitView() { const L = S.meta.left; S.c = [L.u0 + L.w / 2, L.v0 + L.h / 2];
  const st = $('stage'); const W = canvas.clientWidth || st.clientWidth, H = canvas.clientHeight || st.clientHeight;
  S.s = (W && H) ? Math.min(W / L.w, H / L.h) * 0.95 * dpr() : 0; }
async function openPair(url) {
  const r = await fetch(url); if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const meta = await r.json(); S.base = url.replace(/[^/]*$/, ''); S.meta = meta; S.local = null;
  $('title').textContent = meta.name || 'Stereo pair'; document.title = (meta.name || 'Stereo') + ' · stereo viewer';
  const os = $('orthoSel'); os.innerHTML = '<option value="-1">No ortho</option>';
  (meta.orthos || []).forEach((o, i) => { const op = document.createElement('option'); op.value = String(i); op.textContent = o.name; os.appendChild(op); });
  const q = new URLSearchParams(location.search);
  setOrtho((meta.orthos || []).length ? 0 : -1);
  setView(q.get('view') || ((meta.orthos || []).length && hasEO() ? 'split' : 'stereo'));
  fitView();
  setP(Math.round(meta.parallax_median || 0)); load();
  if (meta.overlay) { try { const o = await (await fetch(S.base + meta.overlay)).json(); addOverlay(o, meta.overlay_name || 'overlay'); } catch (e) { console.warn(e); } }
  if (q.get('mode')) setMode(q.get('mode'));
  if (q.get('zoom')) S.s = +q.get('zoom');
  if (q.get('at')) { const [u, v] = q.get('at').split(',').map(Number); S.c = [u, v]; }
  dirty();
}
async function openLocal(files) {
  const maxT = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  const ims = [];
  for (const f of files) { let bm = await createImageBitmap(f); let sc = 1;
    if (Math.max(bm.width, bm.height) > maxT) { sc = maxT / Math.max(bm.width, bm.height); bm = await createImageBitmap(f, { resizeWidth: Math.floor(bm.width*sc), resizeHeight: Math.floor(bm.height*sc), resizeQuality: 'high' }); }
    const tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tex); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bm); texParams();
    ims.push({ tex, w: bm.width, h: bm.height, name: f.name, sc }); }
  S.local = { left: ims[0], right: ims[1] };
  S.meta = { name: ims[0].name + ' + ' + ims[1].name, mode: 'local', tile: 0, parallax_median: 0,
    left: { u0: 0, v0: 0, w: ims[0].w, h: ims[0].h, levels: [{ w: ims[0].w, h: ims[0].h, nx: 1, ny: 1 }] },
    right: { u0: 0, v0: 0, w: ims[1].w, h: ims[1].h, levels: [{ w: ims[1].w, h: ims[1].h, nx: 1, ny: 1 }] } };
  S.overlays = []; setOrtho(-1); setView('stereo'); S.c = [ims[0].w / 2, ims[0].h / 2]; S.s = Math.min(canvas.width / ims[0].w, canvas.height / ims[0].h) * 0.95;
  setP(0); setSnap(false); load(); $('title').textContent = S.meta.name; setSettings(true); $('alignSec').open = true;
  msg('Unprepared pair: rotate the view so the flight line runs left to right, then use [ ] and "Right eye y" to fuse. Heights and the map are not available.', 9000);
  dirty();
}

S.canSave = testStore();
setMode(new URLSearchParams(location.search).get('mode') || 'anaglyph');
setTool('nav'); setTrace(false); setLink(true); setNorth(false); showSel(); layout();
const pairMeta = document.querySelector('meta[name="stereo-pair"]');
const pair = new URLSearchParams(location.search).get('pair') || (pairMeta && pairMeta.content) || '../examples/vicksburg/meta.json';
openPair(pair).then(() => { if (MISSING.length) showErr('Some controls are missing from the page (' + MISSING.join(', ') + '); the view still works.'); })
  .catch(err => { msg('Could not open the pair: ' + err.message + '. Use Data, Open two images, or add ?pair=path/to/meta.json to the address', 12000); });
})();
