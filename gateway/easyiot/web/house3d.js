// EASYIoT — 3D house view for the Violet tab (Three.js r170 + addons, vendored under /static/vendor).
//
// One room per node; devices are placed automatically inside their room by kind. The layout
// (room position/size, land size, view options) is a PROTOTYPE kept in this browser's
// localStorage; it is not stored on the gateway yet.
//
// Rendering: physical sky with the real sun position for Vietnam, image-based lighting from that
// sky, soft shadow maps + baked-style contact shadows, HDR bloom, MSAA, ACES tone mapping and
// procedural (canvas-generated) textures. Three quality tiers (auto: phones "medium", desktops by
// core count). Rendering happens on the device viewing the page; the Pi's own kiosk screen
// (?kiosk=1) never loads this module.
//
// Rule (spec §12.1): never show phantom state. A device only glows/spins from values the node
// has confirmed (DATA / CMD_RESULT). When its node is stale or offline the whole room is shown as
// "unknown" (grey, no glow, no motion). Commands go through /api/entities/{id}/command
// (opts.command) and the view only changes when the resulting state.changed event arrives.
// Nothing decorative emits light, so every light in the scene is a real, confirmed device.
//
// Styles (opts.style): "classic" (realistic diorama), "holo" (hologram HUD) and "blueprint"
// (technical drawing). holo and blueprint share the interactive engine (fly-to, radial control,
// reticles, gateway core, packets driven by real events); only materials and decor differ.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { CSS2DRenderer, CSS2DObject } from "three/addons/renderers/CSS2DRenderer.js";
import { Sky } from "three/addons/objects/Sky.js";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { ShaderPass } from "three/addons/postprocessing/ShaderPass.js";
import { GTAOPass } from "three/addons/postprocessing/GTAOPass.js";
import { OutlinePass } from "three/addons/postprocessing/OutlinePass.js";
import { HorizontalTiltShiftShader } from "three/addons/shaders/HorizontalTiltShiftShader.js";
import { VerticalTiltShiftShader } from "three/addons/shaders/VerticalTiltShiftShader.js";

const FLOOR_Y = 0.16;          // top of a room floor (foundation 0..0.12, boards 0.12..0.16)
const WALL_FULL = 2.7;
const WALL_CUT = 1.05;         // "cutaway" walls, like a dollhouse
const WALL_T = 0.12;
const SNAP = 0.25;
const MAX_LAMPS = 6;           // real PointLights; extra lamps only glow (bloom)
const STORE = "easyiot.house.v2";
const TZ = "Asia/Ho_Chi_Minh";
const LAT = 16, LON = 107.5;   // central Vietnam: approximate sun position (UTC+7 meridian = 105°E)
const D2R = Math.PI / 180;
const STATUS_TEXT = { online: "online", stale: "không rõ", offline: "mất kết nối" };
const QUALITY = {
  low: { pr: 1, shadow: 1024, post: false, msaa: 0, grass: 0, wind: false, env: false, ao: false, tilt: 0 },
  medium: { pr: 1.5, shadow: 2048, post: true, msaa: 4, grass: 1800, wind: true, env: true, ao: false, tilt: 1.2 },
  high: { pr: 2, shadow: 4096, post: true, msaa: 4, grass: 6000, wind: true, env: true, ao: true, tilt: 1.5 },
};
// Safety net: one NaN/Inf pixel would be smeared over the whole frame by the bloom blur (black
// frames). Replace them with 0 before any blur. (three r170 compiles ShaderPass as GLSL ES 3.0.)
const SanitizeShader = {
  uniforms: { tDiffuse: { value: null } },
  vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
  fragmentShader: "uniform sampler2D tDiffuse; varying vec2 vUv;\n" +
    "float ok(float v){ return (isnan(v) || isinf(v)) ? 0.0 : v; }\n" +
    "void main(){ vec4 c = texture2D(tDiffuse, vUv); c = vec4(ok(c.r), ok(c.g), ok(c.b), ok(c.a));\n" +
    " gl_FragColor = max(min(c, vec4(6.0e4)), vec4(0.0)); }",
};
// gentle colour grade in linear HDR (before tone mapping): a bit more saturation and contrast
const GradeShader = {
  uniforms: { tDiffuse: { value: null }, sat: { value: 1.12 }, contrast: { value: 1.06 }, tint: { value: new THREE.Vector3(1.0, 0.995, 0.985) } },
  vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
  fragmentShader: "uniform sampler2D tDiffuse; uniform float sat; uniform float contrast; uniform vec3 tint; varying vec2 vUv;" +
    "void main(){ vec4 c = texture2D(tDiffuse, vUv); float l = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722));" +
    " c.rgb = mix(vec3(l), c.rgb, sat); c.rgb = max((c.rgb - 0.18) * contrast + 0.18, 0.0) * tint; gl_FragColor = c; }",
};
const SKY_PRESET = { morning: 9.5, golden: 17.05, night: 21 };
const SKY_LABEL = { auto: "Giờ thật", morning: "Buổi sáng", golden: "Hoàng hôn", night: "Ban đêm" };
const QUALITY_LABEL = { auto: "Đồ hoạ: tự động", high: "Đồ hoạ: cao", medium: "Đồ hoạ: vừa", low: "Đồ hoạ: thấp" };
const WALLS_LABEL = { cut: "Tường thấp", full: "Tường đầy đủ", glass: "Tường kính" };

// ------------------------------------------------------------------ small helpers
function dom(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = String(text);
  return e;
}
function btn(text, onclick, cls) {
  const b = dom("button", cls || "", text);
  b.addEventListener("click", (ev) => { ev.stopPropagation(); onclick(ev); });
  return b;
}
const snap = (v) => Math.round(v / SNAP) * SNAP;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
// radial control geometry (SVG units, 0° = up, clockwise)
const hxP = (r, a) => [r * Math.sin(a * D2R), -r * Math.cos(a * D2R)];
const hxArc = (r0, r1, a0, a1) => {
  const L = a1 - a0 > 180 ? 1 : 0, [x0, y0] = hxP(r1, a0), [x1, y1] = hxP(r1, a1), [x2, y2] = hxP(r0, a1), [x3, y3] = hxP(r0, a0);
  return `M${x0},${y0} A${r1},${r1} 0 ${L} 1 ${x1},${y1} L${x2},${y2} A${r0},${r0} 0 ${L} 0 ${x3},${y3} Z`;
};
const hxLine = (r, a0, a1) => { const L = a1 - a0 > 180 ? 1 : 0, [x0, y0] = hxP(r, a0), [x1, y1] = hxP(r, a1); return `M${x0},${y0} A${r},${r} 0 ${L} 1 ${x1},${y1}`; };
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); };
function ago(ts) {
  if (!ts) return "chưa có dữ liệu";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s} giây trước`;
  if (s < 3600) return `${Math.floor(s / 60)} phút trước`;
  return `${Math.floor(s / 3600)} giờ trước`;
}
function rng(seed) {  // mulberry32: deterministic scenery for a given land size
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hash(s) { let h = 2166136261; for (const c of String(s)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
const val = (ent, m) => (ent.values && ent.values[m] && ent.values[m].value !== undefined ? ent.values[m].value : null);
const fmt = (v, d = 1) => (v === null || v === undefined ? "–" : (Math.round(v * 10 ** d) / 10 ** d).toString());

function vnNow() {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: TZ, year: "numeric", month: "numeric",
      day: "numeric", hour: "numeric", minute: "numeric", hour12: false }).formatToParts(new Date()).map(x => [x.type, x.value]));
    const doy = Math.round((Date.UTC(+p.year, +p.month - 1, +p.day) - Date.UTC(+p.year, 0, 0)) / 864e5);
    return { h: (+p.hour % 24) + (+p.minute) / 60, doy };
  } catch (e) {
    const d = new Date();
    return { h: d.getHours() + d.getMinutes() / 60, doy: 180 };
  }
}
// Approximate solar position (declination + hour angle). Good to a few degrees: enough for light.
function sunPosition(hours, doy) {
  const lat = LAT * D2R;
  const decl = -23.44 * D2R * Math.cos((2 * Math.PI / 365) * (doy + 10));
  const ha = (hours + (LON - 105) / 15 - 12) * 15 * D2R;
  const el = Math.asin(Math.sin(lat) * Math.sin(decl) + Math.cos(lat) * Math.cos(decl) * Math.cos(ha));
  const az = Math.atan2(Math.sin(ha), Math.cos(ha) * Math.sin(lat) - Math.tan(decl) * Math.cos(lat)) + Math.PI;
  return { el, az };
}
const dirFrom = (el, az) => new THREE.Vector3(Math.cos(el) * Math.sin(az), Math.sin(el), -Math.cos(el) * Math.cos(az));

function detectQuality() {
  const ua = navigator.userAgent || "";
  const cores = navigator.hardwareConcurrency || 4;
  if (/Android|iPhone|iPad|Mobile/i.test(ua)) return "medium";
  return cores >= 6 ? "high" : "medium";
}

function category(ent) {
  if (ent.type === "ir_tx" || ent.kind === "tv") return "tv";
  if (ent.type === "dht20" || ent.kind === "sensor_climate") return "climate";
  if (ent.type === "soil_cap" || ent.kind === "sensor_soil") return "soil";
  if (ent.type === "switch_in") return "switch";
  if (ent.kind === "fan") return "fan";
  if (ent.kind === "pump") return "pump";
  if (ent.kind === "light") return "light";
  if (ent.type === "digital_out" || ent.type === "pwm") return "output";
  return "sensor";
}
const MOUNT = { light: "ceil", fan: "ceil", tv: "wall", switch: "wall", climate: "wall", sensor: "wall",
  soil: "floor", pump: "floor", output: "floor" };

// ------------------------------------------------------------------ layout store (browser only)
function loadLayout() {
  let j = {};
  try { j = JSON.parse(localStorage.getItem(STORE) || "{}") || {}; } catch (e) { j = {}; }
  const view = Object.assign({ roof: false, labels: false, sky: "auto", walls: "cut", quality: "auto", mini: true,
    floor: "all", explode: false }, j.view || {});
  if (!SKY_LABEL[view.sky]) view.sky = "auto";          // older prototype values ("day")
  return { land: j.land && j.land.w ? j.land : { w: 28, d: 20 }, rooms: j.rooms || {}, view };
}
// localStorage keeps this browser's copy (drawn at once) and its view options. The land and the rooms
// are shared through the gateway: LAYOUT_SINK (set by the House) sends them after each change.
let LAYOUT_SINK = null;
function saveLayout(L) {
  try { localStorage.setItem(STORE, JSON.stringify(L)); } catch (e) { /* private mode */ }
  if (LAYOUT_SINK) LAYOUT_SINK(L);
}

function overlap(a, b) {
  return Math.abs(a.x - b.x) < (a.w + b.w) / 2 - 0.01 && Math.abs(a.z - b.z) < (a.d + b.d) / 2 - 0.01;
}
function fits(r, land) {
  return Math.abs(r.x) + r.w / 2 <= land.w / 2 - 0.6 && Math.abs(r.z) + r.d / 2 <= land.d / 2 - 0.6;
}
function defaultSize(n) { return n <= 3 ? [5, 4.5] : n <= 6 ? [6, 5] : [7, 5.5]; }  // room for decor too

// ------------------------------------------------------------------ storeys (read from the node's zone)
// Decided with the owner (2026-12-03): the gateway is NOT changed; the 3D view reads the storey from
// the zone text. "floor" or no "floor" word = ground floor (0); "floor1" = first floor above the
// ground, "floor2" = second… (case and spaces ignored, may be combined: "garden floor3").
const STOREY = 3.0;    // floor-to-floor height (m)
const EXPLODE = 2.6;   // extra gap per storey when the floors are pulled apart
const floorOf = (node) => { const m = fold(node && node.zone).match(/\bfloor\s*(\d{1,2})?/); return m && m[1] ? Math.min(20, parseInt(m[1], 10)) : 0; };
const floorName = (f) => (f ? `Lầu ${f}` : "Trệt");
function overlapArea(a, b) {
  const ox = Math.min(a.x + a.w / 2, b.x + b.w / 2) - Math.max(a.x - a.w / 2, b.x - b.w / 2);
  const oz = Math.min(a.z + a.d / 2, b.z + b.d / 2) - Math.max(a.z - a.d / 2, b.z - b.d / 2);
  return ox > 0 && oz > 0 ? ox * oz : 0;
}
// share of a room's area that has a room underneath (rooms of one storey do not overlap)
const support = (r, below) => Math.min(1, below.reduce((s, b) => s + overlapArea(r, b), 0) / (r.w * r.d));
// Upper storey: prefer spots fully carried by the storey below (on top of a room, flush with one of
// its corners), then the usual "next to a room on the same storey" search.
function autoPlaceFloor(w, d, same, below, land) {
  if (!below.length) return autoPlace(w, d, same, land);
  const c = [];
  for (const b of below) {
    const dx = (b.w - w) / 2, dz = (b.d - d) / 2;
    c.push([b.x, b.z], [b.x - dx, b.z - dz], [b.x + dx, b.z - dz], [b.x - dx, b.z + dz], [b.x + dx, b.z + dz]);
  }
  let best = null;
  for (const [x, z] of c) {
    const r = { x: snap(x), z: snap(z), w, d };
    if (!fits(r, land) || same.some(p => overlap(r, p))) continue;
    const s = support(r, below), dist = Math.hypot(r.x, r.z);
    if (!best || s > best.s + 1e-6 || (Math.abs(s - best.s) < 1e-6 && dist < best.dist)) best = { r, s, dist };
  }
  return best && best.s > 0.5 ? best.r : autoPlace(w, d, same, land);
}
// magnetic alignment: move [v0, v1] so one of its edges meets a nearby target edge (within tol)
function magnet(v0, v1, targets, tol = 0.3) {
  let best = 0, bd = tol;
  for (const t of targets) for (const e of [v0, v1]) { const dlt = t - e; if (Math.abs(dlt) < bd) { bd = Math.abs(dlt); best = dlt; } }
  return best;
}
function autoPlace(w, d, placed, land) {
  if (!placed.length) return { x: 0, z: 0, w, d };
  const c = [];
  for (const p of placed) {
    const back = p.z - (p.d - d) / 2, left = p.x - (p.w - w) / 2;
    c.push({ x: p.x + (p.w + w) / 2, z: back }, { x: p.x - (p.w + w) / 2, z: back },
      { x: left, z: p.z + (p.d + d) / 2 }, { x: left, z: p.z - (p.d + d) / 2 });
  }
  c.sort((a, b) => (a.x * a.x + a.z * a.z) - (b.x * b.x + b.z * b.z));
  for (const k of c) {
    const r = { x: snap(k.x), z: snap(k.z), w, d };
    if (fits(r, land) && !placed.some(p => overlap(r, p))) return r;
  }
  for (let z = -land.d / 2 + d / 2 + 0.6; z <= land.d / 2 - d / 2 - 0.6; z += SNAP * 2)
    for (let x = -land.w / 2 + w / 2 + 0.6; x <= land.w / 2 - w / 2 - 0.6; x += SNAP * 2) {
      const r = { x: snap(x), z: snap(z), w, d };
      if (!placed.some(p => overlap(r, p))) return r;
    }
  return { x: 0, z: 0, w, d };
}
function grid(n, x0, x1, z0, z1) {
  if (n <= 0) return [];
  const W = Math.max(0.1, x1 - x0), D = Math.max(0.1, z1 - z0);
  const nx = Math.max(1, Math.round(Math.sqrt(n * W / D))), nz = Math.ceil(n / nx);
  const out = [];
  for (let i = 0; i < n; i++) {
    const ix = i % nx, iz = Math.floor(i / nx), cols = Math.min(nx, n - iz * nx);
    out.push([x0 + W * (ix + 0.5) / cols, z0 + D * (iz + 0.5) / nz]);
  }
  return out;
}

// ------------------------------------------------------------------ procedural textures (cached)
const TEX = {};
let ANISO = 4;
function canvasTex(key, w, h, draw, opts = {}) {
  if (TEX[key]) return TEX[key];
  const c = document.createElement("canvas"); c.width = w; c.height = h;
  draw(c.getContext("2d"), w, h);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = opts.data ? THREE.NoColorSpace : THREE.SRGBColorSpace;
  if (opts.repeat !== false) { t.wrapS = t.wrapT = THREE.RepeatWrapping; }
  t.anisotropy = ANISO;
  TEX[key] = t;
  return t;
}
function noise(g, w, h, n, colorFn, size = [1, 3]) {
  const R = rng(n * 7 + w);
  for (let i = 0; i < n; i++) {
    g.fillStyle = colorFn(R);
    const s = size[0] + R() * (size[1] - size[0]);
    g.fillRect(R() * w, R() * h, s, s);
  }
}
const grassTex = () => canvasTex("grass", 512, 512, (g, w, h) => {
  g.fillStyle = "#5b8c3c"; g.fillRect(0, 0, w, h);
  const R = rng(11);
  for (let i = 0; i < 14000; i++) {  // short blades of many greens
    const x = R() * w, y = R() * h, l = 3 + R() * 7, a = -Math.PI / 2 + (R() - 0.5) * 0.9;
    g.strokeStyle = `hsla(${88 + R() * 26},${38 + R() * 22}%,${24 + R() * 24}%,${0.5 + R() * 0.5})`;
    g.lineWidth = 0.8 + R() * 1.2;
    g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(a) * l, y + Math.sin(a) * l); g.stroke();
  }
  for (let i = 0; i < 60; i++) {  // soft patches break up tiling
    const x = R() * w, y = R() * h, r = 20 + R() * 50, gr = g.createRadialGradient(x, y, 0, x, y, r);
    gr.addColorStop(0, `hsla(${80 + R() * 30},40%,${30 + R() * 20}%,.18)`); gr.addColorStop(1, "hsla(90,40%,40%,0)");
    g.fillStyle = gr; g.fillRect(x - r, y - r, 2 * r, 2 * r);
  }
});
const woodTex = () => canvasTex("wood", 512, 512, (g, w, h) => {
  const R = rng(5), rows = 8, ph = h / rows;
  for (let r = 0; r < rows; r++) {
    let x = -R() * 200;
    while (x < w) {
      const len = 140 + R() * 180, l = 52 + R() * 12;
      g.fillStyle = `hsl(${28 + R() * 8},${42 + R() * 14}%,${l}%)`;
      g.fillRect(x, r * ph, len, ph);
      for (let k = 0; k < 14; k++) {  // grain
        g.strokeStyle = `rgba(80,45,20,${0.05 + R() * 0.09})`; g.lineWidth = 0.6 + R();
        const yy = r * ph + R() * ph;
        g.beginPath(); g.moveTo(x, yy);
        g.bezierCurveTo(x + len * 0.3, yy + (R() - 0.5) * 6, x + len * 0.7, yy + (R() - 0.5) * 6, x + len, yy + (R() - 0.5) * 4);
        g.stroke();
      }
      g.fillStyle = "rgba(60,35,15,.55)"; g.fillRect(x, r * ph, 1.5, ph);  // butt joint
      x += len;
    }
    g.fillStyle = "rgba(50,30,12,.6)"; g.fillRect(0, r * ph, w, 1.5);    // plank seam
  }
});
const plasterTex = () => canvasTex("plaster", 256, 256, (g, w, h) => {
  g.fillStyle = "#efebe4"; g.fillRect(0, 0, w, h);
  noise(g, w, h, 5000, R => `rgba(${R() < 0.5 ? "120,110,95" : "255,255,255"},${0.03 + R() * 0.05})`, [1, 2.5]);
});
const stoneTex = () => canvasTex("stone", 256, 256, (g, w, h) => {
  g.fillStyle = "#a7a39b"; g.fillRect(0, 0, w, h);
  const R = rng(3);
  for (let i = 0; i < 140; i++) {
    const x = R() * w, y = R() * h, r = 4 + R() * 22, gr = g.createRadialGradient(x, y, 0, x, y, r);
    const c = R() < 0.5 ? "70,65,58" : "235,230,220";
    gr.addColorStop(0, `rgba(${c},${0.08 + R() * 0.1})`); gr.addColorStop(1, `rgba(${c},0)`);
    g.fillStyle = gr; g.fillRect(x - r, y - r, 2 * r, 2 * r);
  }
  noise(g, w, h, 3000, R => `rgba(40,38,34,${0.05 + R() * 0.1})`, [1, 2]);
});
const strataTex = () => canvasTex("strata", 128, 512, (g, w, h) => {
  const gr = g.createLinearGradient(0, 0, 0, h);
  gr.addColorStop(0, "#4f7f35"); gr.addColorStop(0.05, "#3f6a2b"); gr.addColorStop(0.07, "#7a5634");
  gr.addColorStop(0.55, "#5e4029"); gr.addColorStop(0.72, "#6d655a"); gr.addColorStop(1, "#4b453e");
  g.fillStyle = gr; g.fillRect(0, 0, w, h);
  const R = rng(9);
  for (let i = 0; i < 260; i++) {  // pebbles and roots
    const y = h * (0.08 + R() * 0.9), r = 1 + R() * (y > h * 0.7 ? 7 : 3);
    g.fillStyle = `rgba(${y > h * 0.7 ? "150,140,128" : "40,26,14"},${0.25 + R() * 0.35})`;
    g.beginPath(); g.ellipse(R() * w, y, r * 1.4, r, 0, 0, 7); g.fill();
  }
  g.fillStyle = "#4a7a31";
  for (let x = 0; x < w; x += 2) g.fillRect(x, 0, 2, h * (0.04 + R() * 0.03));  // ragged grass lip
});
const roofTex = () => canvasTex("roof", 256, 256, (g, w, h) => {
  const R = rng(21), rows = 10, ph = h / rows;
  for (let r = 0; r < rows; r++) {
    for (let x = (r % 2) * 16 - 16; x < w; x += 32) {
      g.fillStyle = `hsl(${12 + R() * 8},${48 + R() * 12}%,${34 + R() * 8}%)`;
      g.fillRect(x, r * ph, 31, ph - 1);
      g.fillStyle = "rgba(0,0,0,.22)"; g.fillRect(x, r * ph + ph - 4, 31, 3);
    }
  }
});
function rugTex(seed) {
  const pal = [["#8c3b2f", "#e9d8b8", "#2f4f6b"], ["#2f5d62", "#f1e3c6", "#c0763f"], ["#5b4a7a", "#efe4d0", "#b8954a"],
    ["#7a5c3c", "#f3ead7", "#3f6b4b"]][seed % 4];
  return canvasTex("rug" + (seed % 4), 256, 176, (g, w, h) => {
    g.fillStyle = pal[0]; g.fillRect(0, 0, w, h);
    g.strokeStyle = pal[1]; g.lineWidth = 6; g.strokeRect(10, 10, w - 20, h - 20);
    g.lineWidth = 2; g.strokeRect(20, 20, w - 40, h - 40);
    g.fillStyle = pal[2];
    for (let i = 0; i < 5; i++) {
      const cx = 40 + i * (w - 80) / 4, cy = h / 2;
      g.beginPath(); g.moveTo(cx, cy - 26); g.lineTo(cx + 18, cy); g.lineTo(cx, cy + 26); g.lineTo(cx - 18, cy); g.fill();
    }
    noise(g, w, h, 2500, R => `rgba(0,0,0,${R() * 0.08})`, [1, 2]);
  }, { repeat: false });
}
const blobTex = () => canvasTex("blob", 128, 128, (g, w) => {
  const gr = g.createRadialGradient(w / 2, w / 2, 0, w / 2, w / 2, w / 2);
  gr.addColorStop(0, "rgba(0,0,0,.6)"); gr.addColorStop(0.45, "rgba(0,0,0,.32)"); gr.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = gr; g.fillRect(0, 0, w, w);
}, { repeat: false });
const edgeTex = () => canvasTex("edge", 4, 64, (g, w, h) => {
  const gr = g.createLinearGradient(0, 0, 0, h);
  gr.addColorStop(0, "rgba(0,0,0,.42)"); gr.addColorStop(0.35, "rgba(0,0,0,.15)"); gr.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = gr; g.fillRect(0, 0, w, h);
}, { repeat: false });
const glowTex = () => canvasTex("glow", 128, 128, (g, w) => {
  const r = g.createRadialGradient(w / 2, w / 2, 0, w / 2, w / 2, w / 2);
  r.addColorStop(0, "rgba(255,236,190,1)"); r.addColorStop(0.3, "rgba(255,205,130,.5)"); r.addColorStop(1, "rgba(255,180,90,0)");
  g.fillStyle = r; g.fillRect(0, 0, w, w);
}, { repeat: false });
const cloudTex = () => canvasTex("cloud", 256, 128, (g, w, h) => {
  const R = rng(41);
  for (let i = 0; i < 34; i++) {
    const x = w * (0.12 + R() * 0.76), base = h * (0.62 - 0.35 * (1 - Math.abs(x - w / 2) / (w / 2)));
    const y = base + R() * h * 0.18, r = 16 + R() * 30, gr = g.createRadialGradient(x, y, 0, x, y, r);
    gr.addColorStop(0, `rgba(255,255,255,${0.55 + R() * 0.35})`); gr.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = gr; g.fillRect(x - r, y - r, 2 * r, 2 * r);
  }
}, { repeat: false });
const moonTex = () => canvasTex("moon", 128, 128, (g, w) => {
  const r = g.createRadialGradient(w / 2, w / 2, 0, w / 2, w / 2, w / 2);
  r.addColorStop(0, "rgba(255,252,240,1)"); r.addColorStop(0.22, "rgba(240,244,255,1)"); r.addColorStop(0.27, "rgba(190,205,255,.35)");
  r.addColorStop(1, "rgba(150,170,255,0)");
  g.fillStyle = r; g.fillRect(0, 0, w, w);
}, { repeat: false });
function texRepeat(base, rx, ry) {  // per-mesh repeat without re-uploading the image
  const t = base.clone(); t.repeat.set(rx, ry); t.needsUpdate = true; t.userData.own = true;
  return t;
}

// ------------------------------------------------------------------ materials and meshes
function std(color, extra) {
  const m = new THREE.MeshStandardMaterial(Object.assign({ color, roughness: 0.8, metalness: 0 }, extra || {}));
  m.userData.own = true;
  return m;
}
function mesh(geo, mat, cast = true, receive = true) {
  const m = new THREE.Mesh(geo, mat);
  m.castShadow = cast; m.receiveShadow = receive;
  return m;
}
function decal(tex, w, d, opacity = 1) {  // flat transparent quad lying on the ground (contact shadows)
  const m = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, opacity });
  m.userData.own = true;
  m.polygonOffset = true; m.polygonOffsetFactor = -2;
  const q = new THREE.Mesh(new THREE.PlaneGeometry(w, d), m);
  q.rotation.x = -Math.PI / 2;
  q.renderOrder = 1;
  return q;
}
const metal = (c, r = 0.35) => std(c, { metalness: 0.85, roughness: r });

// ------------------------------------------------------------------ hologram style (opts.style = "holo")
// Additive fresnel shading with fine scanlines and a slow vertical sweep; grids are procedural.
const HOLO = { cyan: 0x38c8ff, line: 0x38c8ff, on: 0xffb547, unknown: 0x6b7a90, stale: 0xffcf6b, offline: 0xff5470,
  decor: 0x9d7bff, decor2: 0x7fe7ff, ok: 0x3ee8a5, cmd: 0xffd28a };
const HOLO_END = "#include <tonemapping_fragment>\n#include <colorspace_fragment>\n}";
function holoMat(color, opacity, timeU, pw = 2.2, scan = 1) {
  if (BP) return bpFillMat(color, opacity * 0.6);
  const m = new THREE.ShaderMaterial({
    uniforms: { color: { value: new THREE.Color(color) }, opacity: { value: opacity }, time: timeU, pw: { value: pw }, scan: { value: scan } },
    vertexShader: "varying vec3 vN; varying vec3 vV; varying vec3 vW;\n" +
      "void main(){ vec4 wp = modelMatrix * vec4(position, 1.0); vW = wp.xyz; vN = normalize(mat3(modelMatrix) * normal);" +
      " vV = cameraPosition - wp.xyz; gl_Position = projectionMatrix * viewMatrix * wp; }",
    fragmentShader: "uniform vec3 color; uniform float opacity; uniform float time; uniform float pw; uniform float scan;\n" +
      "varying vec3 vN; varying vec3 vV; varying vec3 vW;\n" +
      // clamp before pow(): 1-|dot| can be slightly negative -> NaN, and bloom would smear NaN everywhere
      "void main(){ float f = pow(clamp(1.0 - abs(dot(normalize(vN), normalize(vV))), 0.0, 1.0), pw);\n" +
      " float lines = 0.72 + 0.28 * sin(vW.y * 110.0);\n" +
      " float d = (fract(vW.y * 0.2 - time * 0.11) - 0.5) * 10.0; float sweep = exp(-d * d) * scan;\n" +
      " float a = opacity * ((0.16 + 0.84 * f) * lines + sweep * 0.4);\n" +
      " gl_FragColor = vec4(color * (0.45 + 1.5 * f + sweep * 1.4), a);\n" + HOLO_END,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
  });
  m.userData.own = true;
  return m;
}
function holoGridMat(color, opacity, fadeR) {  // anti-aliased world-space grid (fwidth), optional radial fade
  const m = new THREE.ShaderMaterial({
    uniforms: { color: { value: new THREE.Color(color) }, opacity: { value: opacity }, fadeR: { value: fadeR || 0 } },
    vertexShader: "varying vec3 vW; void main(){ vec4 wp = modelMatrix * vec4(position, 1.0); vW = wp.xyz; gl_Position = projectionMatrix * viewMatrix * wp; }",
    fragmentShader: "uniform vec3 color; uniform float opacity; uniform float fadeR; varying vec3 vW;\n" +
      "float grid(vec2 p, float s){ vec2 q = p / s; vec2 g = abs(fract(q - 0.5) - 0.5) / max(fwidth(q), vec2(1e-4)); return 1.0 - min(min(g.x, g.y), 1.0); }\n" +
      "void main(){ float a = grid(vW.xz, 0.5) * 0.35 + grid(vW.xz, 2.0) * 0.9 + 0.06;\n" +
      " if (fadeR > 0.0) a *= smoothstep(fadeR, fadeR * 0.55, length(vW.xz));\n" +
      " gl_FragColor = vec4(color * (0.6 + a), a * opacity);\n" + HOLO_END,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
  });
  m.userData.own = true;
  return m;
}
function holoHexMat(color, opacity, timeU) {  // hexagon floor tiles + a slow radial pulse
  const m = new THREE.ShaderMaterial({
    uniforms: { color: { value: new THREE.Color(color) }, opacity: { value: opacity }, time: timeU },
    vertexShader: "varying vec3 vW; varying vec3 vL; void main(){ vL = position; vec4 wp = modelMatrix * vec4(position, 1.0); vW = wp.xyz; gl_Position = projectionMatrix * viewMatrix * wp; }",
    fragmentShader: "uniform vec3 color; uniform float opacity; uniform float time; varying vec3 vW; varying vec3 vL;\n" +
      "vec2 hexc(vec2 p){ const vec2 s = vec2(1.0, 1.7320508); vec4 c = floor(vec4(p, p - vec2(0.5, 1.0)) / s.xyxy) + 0.5;\n" +
      " vec4 h = vec4(p - c.xy * s, p - (c.zw + 0.5) * s); return dot(h.xy, h.xy) < dot(h.zw, h.zw) ? h.xy : h.zw; }\n" +
      "void main(){ vec2 p = vW.xz / 0.42; vec2 h = hexc(p); vec2 a = abs(h);\n" +
      " float e = 0.5 - max(dot(a, vec2(0.5, 0.8660254)), a.x); float w = max(fwidth(e), 1e-4) * 1.4;\n" +
      " float line = 1.0 - smoothstep(0.0, w, e);\n" +
      " float pulse = 0.5 + 0.5 * sin(length(vL.xz) * 3.0 - time * 1.6);\n" +
      " float a2 = (line * (0.55 + 0.45 * pulse) + 0.05) * opacity;\n" +
      " gl_FragColor = vec4(color * (0.7 + 0.6 * line), a2);\n" + HOLO_END,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
  });
  m.userData.own = true;
  return m;
}
function linkMat(color, timeU, phase) {  // data link: dim line with bright pulses travelling to the hub
  if (BP) return bpLinkMat(color, timeU, phase);
  const m = new THREE.ShaderMaterial({
    uniforms: { color: { value: new THREE.Color(color) }, time: timeU, phase: { value: phase }, base: { value: 0.18 } },
    vertexShader: "attribute float u; varying float vU; void main(){ vU = u; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
    fragmentShader: "uniform vec3 color; uniform float time; uniform float phase; uniform float base; varying float vU;\n" +
      "void main(){ float d = (fract(vU - time * 0.45 + phase) - 0.5) * 14.0; float p = exp(-d * d);\n" +
      " gl_FragColor = vec4(color * (1.0 + 1.5 * p), base + p * 0.9);\n" + HOLO_END,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  });
  m.userData.own = true;
  return m;
}
// Vertical light column. up=false: bright at the bottom fading upwards; up=true: bright at the top.
// pow() is undefined for a negative base, and interpolated uv can leave [0,1] by a hair -> clamp.
function beamMat(color, opacity, up = false, ex = 2.2) {
  const bp = BP;
  const m = new THREE.ShaderMaterial({
    uniforms: Object.assign({ color: { value: new THREE.Color(color) }, opacity: { value: opacity }, up: { value: up ? 1 : 0 }, ex: { value: ex } },
      bp ? bpUniforms() : {}),
    vertexShader: (bp ? "varying vec3 vBpW;\n" : "") + "varying float vY; void main(){ vY = uv.y;" +
      (bp ? " vBpW = (modelMatrix * vec4(position, 1.0)).xyz;" : "") + " gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
    fragmentShader: (bp ? BP_FRAG : "") + "uniform vec3 color; uniform float opacity; uniform float up; uniform float ex; varying float vY;\n" +
      "void main(){ " + (bp ? "bpTip(); " : "") + "float y = clamp(vY, 0.0, 1.0); float k = pow(mix(1.0 - y, y, up), ex); gl_FragColor = vec4(color, k * opacity);\n" +
      (bp ? BP_END : HOLO_END),
    transparent: true, depthWrite: false, blending: bp ? THREE.NormalBlending : THREE.AdditiveBlending, side: THREE.DoubleSide,
  });
  m.userData.own = true;
  return m;
}
const DEV_RADIUS = { light: 0.42, fan: 0.5, pump: 0.5, soil: 0.36, output: 0.32, tv: 0.8, switch: 0.16, climate: 0.18, sensor: 0.16 };
function glowLine(color, opacity) {
  const m = new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthWrite: false,
    blending: BP ? THREE.NormalBlending : THREE.AdditiveBlending });
  m.userData.own = true;
  return bpPatch(m);
}
function additive(color, opacity, side = THREE.DoubleSide) {
  const m = new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false, side,
    blending: BP ? THREE.NormalBlending : THREE.AdditiveBlending });
  m.userData.own = true;
  return bpPatch(m);
}

// ------------------------------------------------------------------ blueprint style (opts.style = "blueprint")
// A technical drawing in 3D: white ink on blueprint paper, cut walls with hatched sections,
// dimension chains, dashed furniture, a plotter head roaming the sheet. It shares every
// interaction with the hologram style (House.holo is true for both); only the art differs.
// The drawing "plots itself" when it first appears: every blueprint material discards what lies
// beyond a growing radius (BPU.reveal) and brightens the pen tip. Afterwards reveal = 1e4 (no-op).
// Colours follow the same rule as the hologram: amber = on (confirmed), cyan = off, grey = unknown;
// white is structure only and furniture is drawn dashed, so decor never reads as a device state.
let BP = false;  // set by the House constructor before any material is created (one view per page)
const BPU = { reveal: { value: 1e4 }, center: { value: new THREE.Vector2() } };
const BLUE = { cyan: 0x8fdcff, line: 0xe4f0ff, on: 0xffb547, unknown: 0x7b8fae, stale: 0xffcf6b, offline: 0xff6b81,
  decor: 0xa9c8ec, decor2: 0xe4f0ff, ok: 0x7dffc4, cmd: 0xffd28a };
const bpUniforms = () => ({ bpReveal: BPU.reveal, bpCenter: BPU.center });
const BP_TIP = "vec3(0.75, 0.9, 1.0)";  // pen-tip glow while the drawing is plotted
const BP_FRAG = "uniform float bpReveal; uniform vec2 bpCenter; varying vec3 vBpW;\n" +
  "float bpTip(){ float d = length(vBpW.xz - bpCenter) + max(vBpW.y, 0.0) * 0.8; if (d > bpReveal) discard;\n" +
  " return 1.0 - smoothstep(0.0, 0.7, bpReveal - d); }\n" +
  "vec3 bpNorm(vec3 v, vec3 fb){ float l = length(v); return l > 1e-5 ? v / l : fb; }\n";
const BP_END = "#include <colorspace_fragment>\n}";  // ink colours are exact: no tone mapping
// Built-in materials (lines, rings, packets…): inject the reveal into their shaders.
function bpPatch(m) {
  if (!BP || !m || m.isShaderMaterial || m.isSpriteMaterial || m.userData.bp) return m;
  m.userData.bp = true;
  m.toneMapped = false;
  m.onBeforeCompile = (sh) => {
    sh.uniforms.bpReveal = BPU.reveal; sh.uniforms.bpCenter = BPU.center;
    sh.vertexShader = "varying vec3 vBpW;\n" + sh.vertexShader.replace("#include <project_vertex>",
      "#include <project_vertex>\n  vBpW = (modelMatrix * vec4(transformed, 1.0)).xyz;");
    sh.fragmentShader = BP_FRAG + sh.fragmentShader.replace(/\}\s*$/,
      "  gl_FragColor.rgb += " + BP_TIP + " * bpTip() * 1.4 * gl_FragColor.a;\n}");
  };
  m.customProgramCacheKey = () => "bp1";
  m.needsUpdate = true;
  return m;
}
// Translucent fill with optional section hatching (45° world-space lines, 1 px, anti-aliased).
function bpFillMat(color, opacity, hatch = 0, spacing = 0.16) {
  const m = new THREE.ShaderMaterial({
    uniforms: Object.assign({ color: { value: new THREE.Color(color) }, opacity: { value: opacity },
      hatch: { value: hatch }, spacing: { value: spacing } }, bpUniforms()),
    vertexShader: "varying vec3 vN; varying vec3 vV; varying vec3 vBpW;\n" +
      "void main(){ vec4 wp = modelMatrix * vec4(position, 1.0); vBpW = wp.xyz; vN = mat3(modelMatrix) * normal;" +
      " vV = cameraPosition - wp.xyz; gl_Position = projectionMatrix * viewMatrix * wp; }",
    fragmentShader: "uniform vec3 color; uniform float opacity; uniform float hatch; uniform float spacing; varying vec3 vN; varying vec3 vV;\n" + BP_FRAG +
      "void main(){ float tip = bpTip();\n" +
      " float f = pow(clamp(1.0 - abs(dot(bpNorm(vN, vec3(0.0, 1.0, 0.0)), bpNorm(vV, vec3(0.0, 1.0, 0.0)))), 0.0, 1.0), 2.0);\n" +
      " float s = (vBpW.x + vBpW.y + vBpW.z) / max(spacing, 1e-3); float w = max(fwidth(s), 1e-4);\n" +
      " float h = (1.0 - min(abs(fract(s) - 0.5) / w, 1.0)) * hatch;\n" +
      " float a = opacity * (0.07 + 0.42 * f + 0.6 * h);\n" +
      " gl_FragColor = vec4(color * (0.85 + 0.3 * f) + " + BP_TIP + " * tip * 1.4, clamp(a + tip * 0.5, 0.0, 1.0));\n" + BP_END,
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
  });
  m.userData.own = true;
  return m;
}
function bpGridMat(color, opacity, minor, major, base = 0) {  // drafting grid (minor + major lines)
  const m = new THREE.ShaderMaterial({
    uniforms: Object.assign({ color: { value: new THREE.Color(color) }, opacity: { value: opacity },
      minor: { value: minor }, major: { value: major }, base: { value: base } }, bpUniforms()),
    vertexShader: "varying vec3 vBpW; void main(){ vec4 wp = modelMatrix * vec4(position, 1.0); vBpW = wp.xyz; gl_Position = projectionMatrix * viewMatrix * wp; }",
    fragmentShader: "uniform vec3 color; uniform float opacity; uniform float minor; uniform float major; uniform float base;\n" + BP_FRAG +
      "float grid(vec2 p, float s){ vec2 q = p / max(s, 1e-3); vec2 g = abs(fract(q - 0.5) - 0.5) / max(fwidth(q), vec2(1e-4)); return 1.0 - min(min(g.x, g.y), 1.0); }\n" +
      "void main(){ float tip = bpTip(); float a = grid(vBpW.xz, minor) * 0.3 + grid(vBpW.xz, major) * 0.8 + base;\n" +
      " gl_FragColor = vec4(color + " + BP_TIP + " * tip * 1.4, clamp(a * opacity + tip * 0.35, 0.0, 1.0));\n" + BP_END,
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
  });
  m.userData.own = true;
  return m;
}
function bpLinkMat(color, timeU, phase) {  // "marching ants" link with a pulse travelling to the hub
  const m = new THREE.ShaderMaterial({
    uniforms: Object.assign({ color: { value: new THREE.Color(color) }, time: timeU, phase: { value: phase }, base: { value: 0.18 } }, bpUniforms()),
    vertexShader: "attribute float u; varying float vU; varying vec3 vBpW;\n" +
      "void main(){ vU = u; vec4 wp = modelMatrix * vec4(position, 1.0); vBpW = wp.xyz; gl_Position = projectionMatrix * viewMatrix * wp; }",
    fragmentShader: "uniform vec3 color; uniform float time; uniform float phase; uniform float base; varying float vU;\n" + BP_FRAG +
      "void main(){ float tip = bpTip(); float dash = step(0.45, fract(vU * 24.0 - time * 1.5 + phase * 5.0));\n" +
      " float d = (fract(vU - time * 0.45 + phase) - 0.5) * 14.0; float p = exp(-d * d);\n" +
      " gl_FragColor = vec4(color * (1.0 + 0.5 * p) + " + BP_TIP + " * tip, clamp((base * 2.5 + p * 0.7) * mix(0.25, 1.0, dash) + tip * 0.5, 0.0, 1.0));\n" + BP_END,
    transparent: true, depthWrite: false,
  });
  m.userData.own = true;
  return m;
}
function bpDashLine(color, opacity, dash = 0.07, gap = 0.05) {  // furniture / construction: dashed ink
  const m = new THREE.LineDashedMaterial({ color, transparent: true, opacity, dashSize: dash, gapSize: gap, depthWrite: false });
  m.userData.own = true;
  return bpPatch(m);
}
const fmtM = (v) => (Math.round(v * 100) / 100).toFixed(2);

// ------------------------------------------------------------------ device models
// builder(dev, ctx) -> { group, update(st, env), animate(dt, t) -> bool (keeps rendering) }.
// ctx = { wallH, cut } ; st = { unknown, on, level, temp, hum, moist, input } ; env = { night }.
function makeLight(dev, ctx) {
  const g = new THREE.Group();
  const shadeMat = std(0xf2e6d0, { roughness: 0.9, side: THREE.DoubleSide, emissive: 0xffb860, emissiveIntensity: 0 });
  const bulbMat = std(0xffffff, { emissive: 0xffc878, emissiveIntensity: 0, roughness: 0.2 });
  let bulbY;
  if (ctx.cut) {  // floor lamp (cutaway walls have no ceiling)
    const base = mesh(new THREE.CylinderGeometry(0.15, 0.17, 0.03, 32), metal(0x2b2b30, 0.3));
    base.position.y = 0.015;
    const pole = mesh(new THREE.CylinderGeometry(0.012, 0.012, 1.42, 12), metal(0xb8a27a, 0.25));
    pole.position.y = 0.72;
    const shade = mesh(new THREE.CylinderGeometry(0.15, 0.22, 0.3, 36, 1, true), shadeMat);
    shade.position.y = 1.43;
    const rim = mesh(new THREE.TorusGeometry(0.22, 0.006, 6, 40), metal(0xb8a27a, 0.25), false);
    rim.rotation.x = Math.PI / 2; rim.position.y = 1.28;
    bulbY = 1.36;
    g.add(base, pole, shade, rim, decal(blobTex(), 0.7, 0.7, 0.8));
  } else {        // pendant
    const y = ctx.wallH;
    const cord = mesh(new THREE.CylinderGeometry(0.006, 0.006, 0.6, 6), std(0x222222), false);
    cord.position.y = y - 0.3;
    const shade = mesh(new THREE.ConeGeometry(0.25, 0.22, 40, 1, true), std(0x1f2937, { metalness: 0.6, roughness: 0.35, side: THREE.DoubleSide }));
    shade.position.y = y - 0.68;
    const inner = mesh(new THREE.ConeGeometry(0.245, 0.215, 40, 1, true), shadeMat, false);
    inner.material.side = THREE.BackSide; inner.position.y = y - 0.68;
    bulbY = y - 0.76;
    g.add(cord, shade, inner);
  }
  const bulb = mesh(new THREE.SphereGeometry(0.06, 20, 14), bulbMat, false, false);
  bulb.position.y = bulbY;
  const glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex(), transparent: true, depthWrite: false,
    blending: THREE.AdditiveBlending, opacity: 0 }));
  glow.material.userData.own = true;
  glow.scale.setScalar(1.1); glow.position.y = bulbY;
  const pool = decal(glowTex(), 2.8, 2.8, 0);
  pool.material.blending = THREE.AdditiveBlending;
  pool.position.y = 0.004;
  g.add(bulb, glow, pool);
  dev.labelY = ctx.cut ? 1.7 : ctx.wallH - 0.1;
  dev.lampAt = new THREE.Vector3(0, bulbY - 0.05, 0);
  return {
    group: g,
    update(st, env) {
      const f = st.unknown || !st.on ? 0 : (st.level != null ? Math.max(0.15, st.level / 100) : 1);
      bulbMat.emissiveIntensity = f * 9;
      bulbMat.color.setHex(f ? 0xfff8e8 : st.unknown ? 0x8b8f96 : 0xd9d9d9);
      shadeMat.emissiveIntensity = f * (ctx.cut ? 1.6 : 0.9);
      shadeMat.color.setHex(st.unknown ? 0xa3a3a3 : 0xf2e6d0);
      const k = ctx.holo ? 0.45 : 1;  // hologram: keep glows soft so the wireframe stays readable
      glow.material.opacity = f * lerp(0.35, 0.8, env.night) * k;
      glow.visible = f > 0;
      pool.material.opacity = f * lerp(0.3, 0.5, env.night) * k;
      pool.visible = f > 0;
      if (dev.lamp) dev.lamp.intensity = f * lerp(2.5, 4.5, env.night);
    },
    animate() { return false; },
  };
}

function makeFan(dev, ctx) {
  const g = new THREE.Group();
  const bladeMat = std(0xe8e3da, { roughness: 0.45 });
  const rotor = new THREE.Group();
  const head = new THREE.Group();
  const blurMat = new THREE.MeshBasicMaterial({ color: ctx.holo ? 0xffb547 : 0xffffff, transparent: true, opacity: 0, depthWrite: false,
    blending: ctx.holo ? THREE.AdditiveBlending : THREE.NormalBlending });
  const blurMax = ctx.holo ? 0.14 : 0.38;
  blurMat.userData.own = true;
  let spinAxis;
  if (ctx.cut) {  // pedestal fan: blades spin around the local z axis, head oscillates
    const base = mesh(new THREE.CylinderGeometry(0.19, 0.21, 0.04, 32), std(0xf1f1f1, { roughness: 0.4 }));
    base.position.y = 0.02;
    const pole = mesh(new THREE.CylinderGeometry(0.018, 0.022, 0.95, 12), metal(0xd6d6d6, 0.25));
    pole.position.y = 0.5;
    head.position.y = 1.02;
    const motor = mesh(new RoundedBoxGeometry(0.16, 0.16, 0.2, 3, 0.06), std(0xf3f3f3, { roughness: 0.35 }));
    motor.position.z = -0.1;
    const cageMat = metal(0xd9d9d9, 0.3);
    for (const z of [0.0, 0.11]) {
      const ring = mesh(new THREE.TorusGeometry(0.27, 0.006, 6, 48), cageMat, false);
      ring.position.z = z; head.add(ring);
    }
    for (let i = 0; i < 16; i++) {
      const sp = mesh(new THREE.BoxGeometry(0.004, 0.27, 0.004), cageMat, false);
      const a = (i / 16) * Math.PI * 2;
      sp.position.set(Math.sin(a) * 0.135, Math.cos(a) * 0.135, 0.11); sp.rotation.z = -a;
      head.add(sp);
    }
    rotor.position.z = 0.055;
    for (let i = 0; i < 3; i++) {
      const arm = new THREE.Group();
      const blade = mesh(new THREE.SphereGeometry(0.12, 16, 8), bladeMat, false);
      blade.scale.set(0.75, 1.0, 0.08); blade.position.y = 0.13; blade.rotation.y = 0.35;
      arm.add(blade); arm.rotation.z = (i * Math.PI * 2) / 3;
      rotor.add(arm);
    }
    const blur = new THREE.Mesh(new THREE.CircleGeometry(0.26, 48), blurMat);
    blur.position.z = 0.056;
    head.add(motor, rotor, blur);
    g.add(base, pole, head, decal(blobTex(), 0.8, 0.8, 0.8));
    spinAxis = "z";
    dev.labelY = 1.45;
  } else {        // ceiling fan
    const y = ctx.wallH;
    const rod = mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.32, 8), metal(0x4b5563), false);
    rod.position.y = y - 0.16;
    const hub = mesh(new THREE.CylinderGeometry(0.1, 0.08, 0.1, 24), metal(0x9ca3af, 0.3));
    hub.position.y = y - 0.35;
    rotor.position.y = y - 0.36;
    const wood = std(0x9a6b45, { roughness: 0.55 });
    for (let i = 0; i < 4; i++) {
      const arm = new THREE.Group();
      const blade = mesh(new RoundedBoxGeometry(0.52, 0.014, 0.13, 2, 0.006), wood);
      blade.position.x = 0.35; blade.rotation.x = 0.14;
      arm.add(blade); arm.rotation.y = (i * Math.PI) / 2;
      rotor.add(arm);
    }
    const blur = new THREE.Mesh(new THREE.CircleGeometry(0.62, 48), blurMat);
    blur.rotation.x = -Math.PI / 2; blur.position.y = y - 0.37;
    g.add(rod, hub, rotor, blur);
    spinAxis = "y";
    dev.labelY = y - 0.05;
  }
  let speed = 0, target = 0, osc = 0, oscAmp = 0;
  return {
    group: g,
    update(st) {
      target = st.unknown || !st.on ? 0 : 14 * (st.level != null ? Math.max(0.25, st.level / 100) : 1);
      bladeMat.color.setHex(st.unknown ? 0x9ca3af : 0xe8e3da);
    },
    animate(dt) {
      speed += (target - speed) * Math.min(1, dt * 1.5);
      oscAmp += ((target > 0 ? 0.55 : 0) - oscAmp) * Math.min(1, dt * 0.8);
      if (speed < 0.02 && target === 0 && oscAmp < 0.01) { speed = 0; blurMat.opacity = 0; return false; }
      rotor.rotation[spinAxis] += speed * dt;
      blurMat.opacity = Math.min(blurMax, (speed / 14) * blurMax);
      if (spinAxis === "z") { osc += dt * 0.5; head.rotation.y = Math.sin(osc) * oscAmp; }
      return true;
    },
  };
}

function makePump(dev) {
  const g = new THREE.Group();
  const paint = std(0x1d5b94, { metalness: 0.55, roughness: 0.32, emissive: 0x38bdf8, emissiveIntensity: 0 });
  const plate = mesh(new RoundedBoxGeometry(0.62, 0.04, 0.36, 2, 0.015), metal(0x3a3f47, 0.5));
  plate.position.y = 0.02;
  const motor = mesh(new THREE.CylinderGeometry(0.12, 0.12, 0.3, 32), paint);
  motor.rotation.z = Math.PI / 2; motor.position.set(-0.1, 0.17, 0);
  for (let i = 0; i < 6; i++) {
    const fin = mesh(new THREE.TorusGeometry(0.122, 0.008, 6, 32), paint, false);
    fin.rotation.y = Math.PI / 2; fin.position.set(-0.22 + i * 0.045, 0.17, 0);
    g.add(fin);
  }
  const volute = mesh(new THREE.CylinderGeometry(0.14, 0.14, 0.1, 32), metal(0x6b7280, 0.3));
  volute.rotation.z = Math.PI / 2; volute.position.set(0.12, 0.17, 0);
  const pipeMat = metal(0xb8bec7, 0.25);
  const up = mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.22, 16), pipeMat);
  up.position.set(0.12, 0.38, 0);
  const elbow = mesh(new THREE.TorusGeometry(0.06, 0.035, 12, 16, Math.PI / 2), pipeMat);
  elbow.position.set(0.18, 0.49, 0); elbow.rotation.z = Math.PI / 2;
  const ledMat = std(0x111827, { emissive: 0x22c55e, emissiveIntensity: 0 });
  const led = mesh(new THREE.SphereGeometry(0.012, 10, 8), ledMat, false);
  led.position.set(-0.1, 0.3, 0.06);
  const ringMat = new THREE.MeshBasicMaterial({ color: 0x7dd3fc, transparent: true, opacity: 0, depthWrite: false });
  ringMat.userData.own = true;
  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.28, 0.012, 8, 48), ringMat);
  ring.rotation.x = Math.PI / 2; ring.position.y = 0.02;
  g.add(plate, motor, volute, up, elbow, led, ring, decal(blobTex(), 0.95, 0.65, 0.9));
  dev.labelY = 0.7;
  let on = false, ph = 0;
  return {
    group: g,
    update(st) {
      on = !st.unknown && !!st.on;
      paint.emissiveIntensity = on ? 0.12 : 0;
      paint.color.setHex(st.unknown ? 0x6b7280 : 0x1d5b94);
      ledMat.emissiveIntensity = on ? 6 : 0;
      if (!on) ringMat.opacity = 0;
    },
    animate(dt) {
      if (!on) return false;
      ph = (ph + dt * 0.7) % 1;
      ring.scale.setScalar(1 + ph * 1.5);
      ringMat.opacity = 0.7 * (1 - ph);
      return true;
    },
  };
}

function makeTv(dev) {  // media cabinet against the back wall + TV (IR is one-way: no state)
  const g = new THREE.Group();
  const cab = mesh(new RoundedBoxGeometry(1.3, 0.42, 0.38, 2, 0.02), std(0x3b2a20, { roughness: 0.55 }));
  cab.position.set(0, 0.21, 0.22);
  const stand = mesh(new THREE.BoxGeometry(0.3, 0.06, 0.18), metal(0x1f2937));
  stand.position.set(0, 0.45, 0.22);
  const panel = mesh(new RoundedBoxGeometry(1.15, 0.67, 0.04, 2, 0.01), std(0x0b0d12, { roughness: 0.25, metalness: 0.3 }));
  panel.position.set(0, 0.84, 0.2);
  const scrMat = std(0x05070b, { emissive: 0x2a4a8a, emissiveIntensity: 0.25, roughness: 0.08, metalness: 0.2 });
  const scr = mesh(new THREE.PlaneGeometry(1.09, 0.61), scrMat, false, false);
  scr.position.set(0, 0.84, 0.221);
  g.add(cab, stand, panel, scr, decal(blobTex(), 1.6, 0.7, 0.8));
  g.children[g.children.length - 1].position.z = 0.22;
  dev.labelY = 1.3;
  return { group: g, update(st) { scrMat.emissiveIntensity = st.unknown ? 0 : 0.25; }, animate() { return false; } };
}

function makeSwitch(dev, ctx) {
  const g = new THREE.Group();
  const y = Math.min(1.2, ctx.wallH - 0.25);
  const plate = mesh(new RoundedBoxGeometry(0.1, 0.15, 0.02, 2, 0.008), std(0xfafafa, { roughness: 0.35 }), false);
  plate.position.set(0, y, 0.01);
  const rocker = mesh(new RoundedBoxGeometry(0.05, 0.085, 0.022, 2, 0.006), std(0xeeeeee, { roughness: 0.3 }), false);
  rocker.position.set(0, y, 0.022);
  const ledMat = std(0x334155, { emissive: 0x22c55e, emissiveIntensity: 0 });
  const led = mesh(new THREE.SphereGeometry(0.007, 8, 6), ledMat, false);
  led.position.set(0, y + 0.058, 0.026);
  g.add(plate, rocker, led);
  dev.labelY = y + 0.2;
  return {
    group: g,
    update(st) {
      const on = !st.unknown && !!st.input;
      rocker.rotation.x = on ? -0.28 : 0.28;
      ledMat.emissiveIntensity = on ? 6 : 0;
    },
    animate() { return false; },
  };
}

function makeClimate(dev, ctx) {
  const g = new THREE.Group();
  const y = Math.min(1.55, ctx.wallH - 0.25);
  const box = mesh(new RoundedBoxGeometry(0.15, 0.15, 0.045, 3, 0.02), std(0xfafafa, { roughness: 0.3 }), false);
  box.position.set(0, y, 0.022);
  const faceMat = std(0x06121a, { emissive: 0x22d3ee, emissiveIntensity: 0.9, roughness: 0.1 });
  const face = mesh(new THREE.PlaneGeometry(0.1, 0.06), faceMat, false, false);
  face.position.set(0, y + 0.01, 0.046);
  g.add(box, face);
  dev.labelY = y + 0.22;
  return { group: g, update(st) { faceMat.emissiveIntensity = st.unknown || st.temp == null ? 0 : 0.9; }, animate() { return false; } };
}

function makeSoil(dev) {
  const g = new THREE.Group();
  const prof = [[0, 0], [0.14, 0], [0.16, 0.02], [0.19, 0.28], [0.215, 0.29], [0.215, 0.33], [0.19, 0.33], [0.18, 0.3]]
    .map(([x, y]) => new THREE.Vector2(x, y));
  const pot = mesh(new THREE.LatheGeometry(prof, 36), std(0xb8613a, { roughness: 0.85 }));
  const soilMat = std(0x6b4a30, { roughness: 1 });
  const soil = mesh(new THREE.CylinderGeometry(0.182, 0.182, 0.015, 32), soilMat, false);
  soil.position.y = 0.3;
  const plant = new THREE.Group(); plant.position.y = 0.3;
  const leafA = std(0x3f8f45, { roughness: 0.6 }), leafB = std(0x2f7a3a, { roughness: 0.6 });
  const leaves = [];
  for (let i = 0; i < 11; i++) {
    const arm = new THREE.Group();
    const leaf = mesh(new THREE.SphereGeometry(0.1, 14, 8), i % 2 ? leafA : leafB);
    leaf.scale.set(1.35, 0.18, 0.5); leaf.position.x = 0.13;
    arm.add(leaf);
    arm.position.y = 0.04 + (i / 11) * 0.28;
    arm.rotation.y = i * 2.4;
    arm.rotation.z = 0.5 - (i / 11) * 0.6;
    arm.userData.z0 = arm.rotation.z;
    plant.add(arm); leaves.push(arm);
  }
  g.add(pot, soil, plant, decal(blobTex(), 0.65, 0.65, 0.85));
  dev.labelY = 0.85;
  const dry = new THREE.Color(0xc7a77a), wet = new THREE.Color(0x3a2818);
  const greenA = new THREE.Color(0x3f8f45), greenB = new THREE.Color(0x2f7a3a), wilt = new THREE.Color(0xb3a24e);
  return {
    group: g,
    update(st) {
      if (st.unknown || st.moist == null) { soilMat.color.setHex(0x8b8b8b); leafA.color.setHex(0x8fa18a); leafB.color.setHex(0x8a9a86); return; }
      const m = clamp(st.moist / 100, 0, 1), k = Math.min(1, m * 2.5);
      soilMat.color.copy(dry).lerp(wet, m);
      leafA.color.copy(wilt).lerp(greenA, k); leafB.color.copy(wilt).lerp(greenB, k);
      const droop = m < 0.2 ? (0.2 - m) * 3.5 : 0;  // dry soil: leaves hang down
      leaves.forEach(a => { a.rotation.z = a.userData.z0 - droop; });
    },
    animate() { return false; },
  };
}

function makeOutput(dev) {
  const g = new THREE.Group();
  const box = mesh(new RoundedBoxGeometry(0.3, 0.22, 0.24, 3, 0.03), std(0xf4f4f5, { roughness: 0.35 }));
  box.position.y = 0.11;
  const ledMat = std(0x111827, { emissive: 0x22c55e, emissiveIntensity: 0 });
  const led = mesh(new THREE.SphereGeometry(0.018, 12, 8), ledMat, false);
  led.position.set(0, 0.17, 0.12);
  g.add(box, led, decal(blobTex(), 0.55, 0.5, 0.8));
  dev.labelY = 0.45;
  return { group: g, update(st) { ledMat.emissiveIntensity = !st.unknown && st.on ? 6 : 0; }, animate() { return false; } };
}

function makeSensor(dev, ctx) {
  const g = new THREE.Group();
  const y = Math.min(1.5, ctx.wallH - 0.25);
  const box = mesh(new RoundedBoxGeometry(0.12, 0.12, 0.04, 2, 0.015), std(0xe5e7eb, { roughness: 0.4 }), false);
  box.position.set(0, y, 0.02);
  g.add(box);
  dev.labelY = y + 0.2;
  return { group: g, update() {}, animate() { return false; } };
}

// Garden irrigation head: in a garden node the PUMP is drawn as a rotor sprinkler. It is the same
// real device (same entity, same commands); water only sprays while the node confirms it is on.
function makeSprinkler(dev) {
  const g = new THREE.Group();
  const box = mesh(new RoundedBoxGeometry(0.34, 0.06, 0.26, 2, 0.015), std(0x26322a, { roughness: 0.7 }));
  box.position.y = 0.03;
  const riser = mesh(new THREE.CylinderGeometry(0.03, 0.035, 0.44, 16), metal(0x9aa3ad, 0.35));
  riser.position.y = 0.28;
  const head = new THREE.Group(); head.position.y = 0.5;
  const body = std(0x2e6b3a, { roughness: 0.45, emissive: 0x38bdf8, emissiveIntensity: 0 });
  const cap = mesh(new THREE.CylinderGeometry(0.065, 0.08, 0.09, 24), body);
  const arm = mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.2, 8), metal(0xb8bec7, 0.25));
  arm.rotation.z = Math.PI / 2 - 0.45; arm.position.set(0.09, 0.07, 0);
  const nozzle = mesh(new THREE.SphereGeometry(0.024, 12, 8), metal(0xb8bec7, 0.25));
  nozzle.position.set(0.18, 0.115, 0);
  head.add(cap, arm, nozzle);
  // water jet: particles on ballistic arcs leaving the rotating nozzle
  const N = 240, pos = new Float32Array(N * 3), ph = [], off = [], sp = [];
  const R = rng(hash(dev.ent.entity_id));
  for (let i = 0; i < N; i++) { ph.push(R()); off.push((R() - 0.5) * 0.35); sp.push(0.55 + R() * 0.45); }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  const waterMat = new THREE.PointsMaterial({ color: 0x9adcff, size: 0.05, transparent: true, opacity: 0.85, depthWrite: false });
  waterMat.userData.own = true;
  const water = new THREE.Points(geo, waterMat);
  water.visible = false; water.frustumCulled = false;
  const wetMat = new THREE.MeshBasicMaterial({ color: 0x7dd3fc, transparent: true, opacity: 0, depthWrite: false });
  wetMat.userData.own = true;
  const wet = new THREE.Mesh(new THREE.RingGeometry(0.25, 1.75, 64), wetMat);
  wet.rotation.x = -Math.PI / 2; wet.position.y = 0.012;
  g.add(box, riser, head, water, wet, decal(blobTex(), 0.8, 0.8, 0.8));
  dev.labelY = 0.95;
  dev.sprayR = 1.75;
  let on = false, ang = 0;
  return {
    group: g,
    update(st) {
      on = !st.unknown && !!st.on;
      body.emissiveIntensity = on ? 0.15 : 0;
      water.visible = on;
      if (!on) wetMat.opacity = 0;
    },
    animate(dt, t) {
      if (!on) return false;
      ang += dt * 1.4;
      head.rotation.y = -ang;
      wetMat.opacity = Math.min(0.14, wetMat.opacity + dt * 0.1);
      const p = geo.attributes.position;
      for (let i = 0; i < N; i++) {
        const life = (t * 0.85 + ph[i]) % 1, a = ang + off[i] * (0.4 + life);
        const r = 0.18 + 1.55 * sp[i] * life, y = 0.615 + 0.9 * sp[i] * life - (0.6 + 0.9 * sp[i]) * life * life;
        p.setXYZ(i, Math.cos(a) * r, Math.max(0.02, y), Math.sin(a) * r);
      }
      p.needsUpdate = true;
      return true;
    },
  };
}

// Garden decor (no state, never lit): a big tree and a bonsai pot. Crowns are separate groups so
// they can sway; returns { group, crown, r } (r = footprint radius).
function makeTree(R, s) {
  const g = new THREE.Group();
  const trunk = mesh(new THREE.CylinderGeometry(0.07 * s, 0.15 * s, 1.5 * s, 8), std(0x6b4b32, { roughness: 0.95 }));
  trunk.position.y = 0.75 * s;
  const crown = new THREE.Group(); crown.position.y = 1.55 * s;
  const greens = [0x3f7f3a, 0x4a8c3f, 0x36703a, 0x5a9445];
  const k = 4 + Math.floor(R() * 3);
  for (let i = 0; i < k; i++) {
    const b = mesh(new THREE.IcosahedronGeometry(0.55, 1), std(greens[Math.floor(R() * greens.length)], { roughness: 0.85 }));
    const a = R() * Math.PI * 2, r = i ? 0.35 + R() * 0.3 : 0;
    b.position.set(Math.cos(a) * r * s, (i ? R() * 0.55 : 0.35) * s, Math.sin(a) * r * s);
    b.scale.setScalar(s * (i ? 0.7 + R() * 0.35 : 1.05));
    crown.add(b);
  }
  g.add(trunk, crown, decal(blobTex(), 2.2 * s, 2.2 * s, 0.55));
  return { group: g, crown, trunk, r: 0.95 * s };
}
function makeBonsai(R) {
  const g = new THREE.Group();
  const pot = mesh(new RoundedBoxGeometry(0.46, 0.11, 0.32, 2, 0.02), std([0x2b4f7a, 0x8a3b2a, 0x3d3d44][Math.floor(R() * 3)], { roughness: 0.4 }));
  pot.position.y = 0.075;
  const feet = [[-0.17, -0.1], [0.17, -0.1], [-0.17, 0.1], [0.17, 0.1]].map(([x, z]) => {
    const f = mesh(new THREE.BoxGeometry(0.04, 0.02, 0.04), std(0x222222), false); f.position.set(x, 0.01, z); return f;
  });
  const soil = mesh(new THREE.BoxGeometry(0.4, 0.01, 0.26), std(0x4a3626, { roughness: 1 }), false);
  soil.position.y = 0.13;
  // twisted trunk + flat foliage pads at the branch tips (classic informal-upright shape)
  const lean = (R() - 0.5) * 0.25;
  const pts = [[0, 0.13, 0], [0.05 + lean, 0.24, 0.02], [-0.04 + lean, 0.36, -0.01], [0.06 + lean * 2, 0.47, 0.01]].map(p => new THREE.Vector3(...p));
  const trunk = mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 16, 0.026, 6, false), std(0x5b4636, { roughness: 0.9 }));
  const crown = new THREE.Group();
  const leaf = std(0x2f6b34, { roughness: 0.8 });
  for (const [x, y, z, sc] of [[0.06 + lean * 2, 0.52, 0.01, 1], [-0.12 + lean, 0.4, 0.04, 0.75], [0.17 + lean, 0.34, -0.03, 0.65]]) {
    const pad = mesh(new THREE.SphereGeometry(0.13, 12, 8), leaf);
    pad.scale.set(sc, sc * 0.42, sc * 0.85); pad.position.set(x, y, z);
    crown.add(pad);
  }
  g.add(pot, ...feet, soil, trunk, crown, decal(blobTex(), 0.7, 0.55, 0.7));
  return { group: g, crown, r: 0.32 };
}
// zone "garden" (or "vườn"/"vuon", any case or accents) → the node is drawn as an outdoor garden plot
const fold = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[đĐ]/g, "d").toLowerCase();
const isGarden = (node) => /\b(garden|vuon)\b/.test(fold(node.zone));

const BUILDERS = { light: makeLight, fan: makeFan, pump: makePump, tv: makeTv, switch: makeSwitch,
  climate: makeClimate, soil: makeSoil, output: makeOutput, sensor: makeSensor };

function deviceState(ent, node) {
  const st = { unknown: !node || node.status !== "online" };
  if (ent.type === "pwm") { st.level = val(ent, "level"); st.on = st.level != null && st.level > 0; if (st.level == null) st.unknown = true; }
  else if (ent.type === "digital_out") { const s = val(ent, "state"); st.on = s != null && s > 0; if (s == null) st.unknown = true; }
  st.temp = val(ent, "temperature"); st.hum = val(ent, "humidity");
  st.moist = val(ent, "moisture"); st.input = val(ent, "input");
  return st;
}
function chipText(ent, cat, st) {
  if (cat === "climate") return st.unknown || st.temp == null ? "?" : `${fmt(st.temp)}°C · ${fmt(st.hum, 0)}%`;
  if (cat === "soil") return st.unknown || st.moist == null ? "?" : `ẩm ${fmt(st.moist, 0)}%`;
  if (cat === "switch") return st.unknown || st.input == null ? "?" : (st.input ? "BẬT" : "TẮT");
  if (cat === "tv") return "IR";
  if (cat === "sensor") return "";
  if (st.unknown) return "?";
  if (ent.type === "pwm") return st.on ? `${fmt(st.level, 0)}%` : "TẮT";
  return st.on ? "BẬT" : "TẮT";
}

// ------------------------------------------------------------------ furniture (decor only)
// Purely decorative: no light, no state, never pickable. Chosen from the room name, placed in the
// floor space left free by the devices and the doorway. Local frame: footprint centred on the
// origin, standing on the floor, front facing +z.
// Spotlight caption: only outcomes the node confirmed (kind "ok"), a failure, or a pending question
function spotText(it) {
  if (it.kind === "ask") return "CHỜ XÁC NHẬN";
  if (it.kind === "fail") return "THẤT BẠI";
  const v = it.value;
  if (it.action === "set_level") return v === null || v === undefined ? "ĐÃ CHỈNH" : `ĐÃ CHỈNH ${fmt(Number(v), 0)}%`;
  if (it.action === "on_for") return "ĐÃ BẬT HẸN GIỜ";
  if (it.action === "press") return "ĐÃ PHÁT LỆNH";
  if (v !== null && v !== undefined && !isNaN(Number(v))) return Number(v) ? "ĐÃ BẬT" : "ĐÃ TẮT";
  return it.action === "turn_on" ? "ĐÃ BẬT" : it.action === "turn_off" ? "ĐÃ TẮT" : "ĐÃ THỰC HIỆN";
}
function roomKind(name, zone) {
  const s = ` ${`${name} ${zone || ""}`.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d")} `;
  if (/\bngu\b|bedroom/.test(s)) return "bed";
  if (/\bkhach\b|living/.test(s)) return "living";
  if (/\ban\b|dining/.test(s)) return "dining";
  if (/\bbep\b|kitchen/.test(s)) return "kitchen";
  if (/\btam\b|ve sinh|\bwc\b|toilet|bath/.test(s)) return "bath";
  if (/lam viec|\bhoc\b|office|study/.test(s)) return "office";
  return "generic";
}
const ROOM_ITEMS = {
  bed: [["bed", "wall"], ["nightstand", "wall"], ["wardrobe", "wall"], ["nightstand", "wall"]],
  living: [["sofa", "wall"], ["coffeeTable", "center"], ["bookshelf", "wall"], ["armchair", "wall"]],
  dining: [["diningSet", "center"], ["sideboard", "wall"], ["bookshelf", "wall"]],
  kitchen: [["counter", "wall"], ["fridge", "wall"], ["diningSmall", "center"]],
  bath: [["bathtub", "wall"], ["vanity", "wall"], ["toilet", "wall"]],
  office: [["desk", "wall"], ["bookshelf", "wall"], ["armchair", "wall"]],
  generic: [["armchair", "wall"], ["sideTable", "wall"], ["bookshelf", "wall"], ["armchair", "wall"]],
};
const FABRICS = [0x4b6584, 0x9a5b45, 0x5f8a66, 0x7a68b0, 0xb08a2e, 0x3f6f7a];
function furnMats(seed) {
  return {
    wood: std(0x8a5a3b, { roughness: 0.55 }), woodLight: std(0xc49a6c, { roughness: 0.6 }),
    fabric: std(FABRICS[seed % FABRICS.length], { roughness: 0.95 }),
    fabric2: std(FABRICS[(seed >>> 3) % FABRICS.length], { roughness: 0.95 }),
    white: std(0xf4f2ee, { roughness: 0.5 }), linen: std(0xfbf8f2, { roughness: 0.9 }),
    porcelain: std(0xfafafa, { roughness: 0.12, metalness: 0.05 }), steel: metal(0xc7cbd1, 0.25),
    dark: std(0x2a2d33, { roughness: 0.4 }), stoneTop: std(0x3b3d42, { roughness: 0.3 }),
    water: std(0x9fd3e8, { roughness: 0.04, metalness: 0.1 }),
  };
}
const rb = (w, h, d, r = 0.03) => new RoundedBoxGeometry(w, h, d, 2, Math.min(r, w / 2, h / 2, d / 2));
function put(g, geo, mat, x, y, z) { const m = mesh(geo, mat); m.position.set(x, y, z); g.add(m); return m; }
function legs(g, mat, w, d, h, inset = 0.05, r = 0.022) {
  for (const sx of [-1, 1]) for (const sz of [-1, 1])
    put(g, new THREE.CylinderGeometry(r, r * 0.8, h, 10), mat, sx * (w / 2 - inset), h / 2, sz * (d / 2 - inset));
}
function chair(g, M, x, z, rot) {
  const c = new THREE.Group(); c.position.set(x, 0, z); c.rotation.y = rot;
  put(c, rb(0.42, 0.05, 0.42, 0.015), M.woodLight, 0, 0.45, 0);
  put(c, rb(0.42, 0.42, 0.04, 0.015), M.woodLight, 0, 0.7, -0.19);
  legs(c, M.wood, 0.42, 0.42, 0.44, 0.04, 0.016);
  g.add(c);
}
// Each returns [group, width, depth]. `tall` items are skipped with cutaway walls.
const FURN = {
  bed(M, s) {
    const w = s.w < 3.2 ? 1.2 : 1.5, d = 2.0, g = new THREE.Group();
    put(g, rb(w, 0.26, d, 0.04), M.wood, 0, 0.15, 0);
    put(g, rb(w - 0.06, 0.2, d - 0.1, 0.06), M.linen, 0, 0.37, 0.03);
    put(g, rb(w + 0.02, 0.07, d * 0.6, 0.03), M.fabric, 0, 0.47, d * 0.19);
    for (const x of w > 1.3 ? [-w / 4, w / 4] : [0]) put(g, rb(w > 1.3 ? 0.55 : 0.7, 0.12, 0.32, 0.05), M.white, x, 0.52, -d / 2 + 0.32);
    put(g, rb(w + 0.08, 0.95, 0.08, 0.03), M.wood, 0, 0.48, -d / 2 + 0.04);
    return [g, w + 0.08, d];
  },
  nightstand(M) {
    const g = new THREE.Group();
    put(g, rb(0.45, 0.5, 0.4, 0.02), M.woodLight, 0, 0.25, 0);
    put(g, new THREE.BoxGeometry(0.4, 0.008, 0.005), M.wood, 0, 0.3, 0.201);
    put(g, new THREE.SphereGeometry(0.015, 8, 6), M.steel, 0, 0.38, 0.205);
    return [g, 0.45, 0.4];
  },
  wardrobe(M) {
    const g = new THREE.Group();
    put(g, rb(1.1, 1.95, 0.55, 0.02), M.woodLight, 0, 0.975, 0);
    put(g, new THREE.BoxGeometry(0.006, 1.85, 0.005), M.wood, 0, 0.98, 0.276);
    for (const x of [-0.05, 0.05]) put(g, new THREE.BoxGeometry(0.015, 0.3, 0.02), M.steel, x, 1.05, 0.285);
    return [g, 1.1, 0.55, true];
  },
  sofa(M, s) {
    const w = s.w < 3.6 ? 1.6 : 2.0, d = 0.88, g = new THREE.Group(), n = w > 1.8 ? 3 : 2;
    put(g, rb(w, 0.2, d, 0.05), M.fabric2, 0, 0.18, 0);
    const cw = (w - 0.32) / n;
    for (let i = 0; i < n; i++) put(g, rb(cw - 0.02, 0.15, d - 0.26, 0.06), M.fabric, -w / 2 + 0.16 + cw * (i + 0.5), 0.35, 0.09);
    put(g, rb(w - 0.3, 0.46, 0.22, 0.08), M.fabric, 0, 0.52, -d / 2 + 0.13);
    for (const sx of [-1, 1]) put(g, rb(0.16, 0.46, d, 0.07), M.fabric2, sx * (w / 2 - 0.08), 0.33, 0);
    return [g, w, d];
  },
  armchair(M) {
    const g = new THREE.Group(), w = 0.85, d = 0.82;
    put(g, rb(w, 0.2, d, 0.05), M.fabric2, 0, 0.18, 0);
    put(g, rb(w - 0.3, 0.15, d - 0.24, 0.06), M.fabric, 0, 0.35, 0.08);
    put(g, rb(w - 0.28, 0.48, 0.2, 0.08), M.fabric, 0, 0.53, -d / 2 + 0.12);
    for (const sx of [-1, 1]) put(g, rb(0.15, 0.44, d, 0.07), M.fabric2, sx * (w / 2 - 0.075), 0.32, 0);
    return [g, w, d];
  },
  coffeeTable(M) {
    const g = new THREE.Group();
    put(g, rb(1.0, 0.05, 0.55, 0.02), M.woodLight, 0, 0.4, 0);
    legs(g, M.wood, 1.0, 0.55, 0.38);
    return [g, 1.0, 0.55];
  },
  sideTable(M) {
    const g = new THREE.Group();
    put(g, new THREE.CylinderGeometry(0.25, 0.25, 0.04, 32), M.woodLight, 0, 0.55, 0);
    put(g, new THREE.CylinderGeometry(0.03, 0.03, 0.53, 10), M.dark, 0, 0.27, 0);
    put(g, new THREE.CylinderGeometry(0.16, 0.18, 0.025, 24), M.dark, 0, 0.0125, 0);
    return [g, 0.5, 0.5];
  },
  bookshelf(M, s) {
    const g = new THREE.Group(), w = 0.9, d = 0.3, h = s.cut ? 0.95 : 1.8, shelves = s.cut ? 3 : 5;
    for (const sx of [-1, 1]) put(g, new THREE.BoxGeometry(0.03, h, d), M.wood, sx * (w / 2 - 0.015), h / 2, 0);
    put(g, new THREE.BoxGeometry(w, h, 0.02), M.wood, 0, h / 2, -d / 2 + 0.01);
    const R = rng(s.seed);
    for (let i = 0; i <= shelves; i++) {
      const y = 0.02 + (i * (h - 0.04)) / shelves;
      put(g, new THREE.BoxGeometry(w - 0.06, 0.025, d - 0.02), M.wood, 0, y, 0.01);
      if (i === shelves) break;
      let x = -w / 2 + 0.06;
      while (x < w / 2 - 0.1) {
        const bw = 0.03 + R() * 0.04, bh = 0.16 + R() * 0.1;
        const b = put(g, new THREE.BoxGeometry(bw, bh, 0.2), std(new THREE.Color().setHSL(R(), 0.35 + R() * 0.3, 0.3 + R() * 0.3), { roughness: 0.8 }),
          x + bw / 2, y + 0.0125 + bh / 2, 0.02);
        b.rotation.z = R() < 0.1 ? 0.15 : 0;
        x += bw + 0.004 + (R() < 0.12 ? 0.08 : 0);
      }
    }
    return [g, w, d];
  },
  diningSet(M) {
    const g = new THREE.Group(), w = 1.3, d = 0.8;
    put(g, rb(w, 0.05, d, 0.02), M.woodLight, 0, 0.75, 0);
    legs(g, M.wood, w, d, 0.73, 0.08, 0.03);
    for (const x of [-0.33, 0.33]) { chair(g, M, x, -d / 2 - 0.12, 0); chair(g, M, x, d / 2 + 0.12, Math.PI); }
    return [g, w + 0.1, d + 0.85];
  },
  diningSmall(M) {
    const g = new THREE.Group();
    put(g, new THREE.CylinderGeometry(0.4, 0.4, 0.04, 32), M.woodLight, 0, 0.75, 0);
    put(g, new THREE.CylinderGeometry(0.04, 0.04, 0.73, 10), M.dark, 0, 0.365, 0);
    chair(g, M, 0, -0.55, 0); chair(g, M, 0, 0.55, Math.PI);
    return [g, 0.8, 1.55];
  },
  sideboard(M) {
    const g = new THREE.Group();
    put(g, rb(1.2, 0.75, 0.45, 0.02), M.wood, 0, 0.45, 0);
    legs(g, M.dark, 1.2, 0.45, 0.1, 0.06, 0.015);
    for (const x of [-0.3, 0, 0.3]) put(g, new THREE.BoxGeometry(0.004, 0.65, 0.005), M.woodLight, x, 0.45, 0.226);
    return [g, 1.2, 0.45];
  },
  counter(M, s) {
    const w = s.w < 3.6 ? 1.5 : 2.0, g = new THREE.Group();
    put(g, rb(w, 0.86, 0.6, 0.015), M.white, 0, 0.43, 0);
    put(g, rb(w + 0.02, 0.04, 0.62, 0.01), M.stoneTop, 0, 0.88, 0);
    put(g, new THREE.BoxGeometry(0.45, 0.02, 0.36), M.steel, -w / 4, 0.895, 0);
    const stove = put(g, new THREE.BoxGeometry(0.55, 0.012, 0.5), M.dark, w / 4, 0.906, 0);
    stove.castShadow = false;
    for (const [x, z] of [[-0.13, -0.12], [0.13, -0.12], [-0.13, 0.12], [0.13, 0.12]])
      put(g, new THREE.TorusGeometry(0.07, 0.008, 6, 24), M.steel, w / 4 + x, 0.915, z).rotation.x = Math.PI / 2;
    for (let i = 0; i < Math.round(w / 0.5); i++) put(g, new THREE.BoxGeometry(0.004, 0.75, 0.005), M.stoneTop, -w / 2 + 0.5 * (i + 1), 0.43, 0.301);
    return [g, w, 0.6];
  },
  fridge(M) {
    const g = new THREE.Group();
    put(g, rb(0.7, 1.8, 0.68, 0.04), M.steel, 0, 0.9, 0);
    put(g, new THREE.BoxGeometry(0.66, 0.006, 0.005), M.dark, 0, 1.2, 0.342);
    put(g, new THREE.BoxGeometry(0.02, 0.5, 0.03), M.dark, 0.28, 1.45, 0.35);
    return [g, 0.7, 0.68, true];
  },
  bathtub(M) {
    const g = new THREE.Group(), w = 1.6, d = 0.75;
    put(g, rb(w, 0.56, d, 0.12), M.porcelain, 0, 0.28, 0);
    const water = put(g, rb(w - 0.16, 0.02, d - 0.16, 0.06), M.water, 0, 0.52, 0);
    water.castShadow = false;
    put(g, new THREE.CylinderGeometry(0.02, 0.02, 0.16, 10), M.steel, w / 2 - 0.12, 0.62, 0);
    return [g, w, d];
  },
  vanity(M) {
    const g = new THREE.Group();
    put(g, rb(0.8, 0.82, 0.5, 0.02), M.woodLight, 0, 0.41, 0);
    const basin = put(g, new THREE.CylinderGeometry(0.2, 0.17, 0.1, 32), M.porcelain, 0, 0.87, 0.02);
    basin.scale.z = 0.75;
    put(g, new THREE.CylinderGeometry(0.012, 0.012, 0.16, 10), M.steel, 0, 0.98, -0.17);
    return [g, 0.8, 0.5];
  },
  toilet(M) {
    const g = new THREE.Group();
    put(g, new THREE.CylinderGeometry(0.16, 0.13, 0.38, 24), M.porcelain, 0, 0.19, 0.06).scale.z = 1.3;
    put(g, rb(0.4, 0.36, 0.18, 0.04), M.porcelain, 0, 0.56, -0.2);
    put(g, rb(0.38, 0.03, 0.46, 0.05), M.porcelain, 0, 0.395, 0.06);
    return [g, 0.42, 0.68];
  },
  desk(M) {
    const g = new THREE.Group(), w = 1.2, d = 0.6;
    put(g, rb(w, 0.04, d, 0.015), M.woodLight, 0, 0.75, 0);
    legs(g, M.dark, w, d, 0.73, 0.04, 0.02);
    put(g, rb(0.55, 0.32, 0.03, 0.01), M.dark, 0, 1.0, -0.15);        // monitor (off: decor only)
    put(g, new THREE.BoxGeometry(0.06, 0.12, 0.06), M.dark, 0, 0.83, -0.15);
    const c = new THREE.Group(); c.position.set(0, 0, 0.48);
    put(c, rb(0.48, 0.07, 0.46, 0.03), M.fabric, 0, 0.48, 0);
    put(c, rb(0.46, 0.5, 0.06, 0.03), M.fabric, 0, 0.78, 0.22);
    put(c, new THREE.CylinderGeometry(0.025, 0.025, 0.4, 10), M.steel, 0, 0.25, 0);
    put(c, new THREE.CylinderGeometry(0.26, 0.26, 0.03, 5), M.dark, 0, 0.04, 0);
    g.add(c);
    return [g, w, d + 0.75];
  },
};

// Pick spots for decor items: against walls (back, sides, front beside the door) or in the open,
// never on top of a device, never in the doorway.
function furnish(room, lay, blocked, ctx, seed, add) {
  const kind = roomKind(room.node.name, room.node.zone);
  const M = furnMats(seed);
  const x0 = -lay.w / 2 + WALL_T + 0.02, x1 = lay.w / 2 - WALL_T - 0.02;
  const z0 = -lay.d / 2 + WALL_T + 0.02, z1 = lay.d / 2 - WALL_T - 0.02;
  const taken = blocked.slice();
  const free = (r) => r.x0 >= x0 && r.x1 <= x1 && r.z0 >= z0 && r.z1 <= z1 &&
    !taken.some(t => r.x0 < t.x1 && r.x1 > t.x0 && r.z0 < t.z1 && r.z1 > t.z0);
  for (const [name, where] of ROOM_ITEMS[kind]) {
    const made = FURN[name](M, { w: lay.w, d: lay.d, cut: ctx.cut, seed: seed + taken.length });
    const [g, fw, fd, tall] = made;
    if (tall && ctx.cut) continue;
    const cands = [];
    if (where === "wall") {
      for (let x = x0 + fw / 2; x <= x1 - fw / 2 + 1e-6; x += SNAP) cands.push([x, z0 + fd / 2, 0, fw, fd]);
      for (let z = z0 + fw / 2; z <= z1 - fw / 2 + 1e-6; z += SNAP) {
        cands.push([x0 + fd / 2, z, Math.PI / 2, fd, fw]);
        cands.push([x1 - fd / 2, z, -Math.PI / 2, fd, fw]);
      }
      for (let x = x0 + fw / 2; x <= x1 - fw / 2 + 1e-6; x += SNAP) cands.push([x, z1 - fd / 2, Math.PI, fw, fd]);
    } else {
      for (let z = -0.25; Math.abs(z) < lay.d / 2; z = z <= 0 ? -z + SNAP : -z)
        for (let x = 0; Math.abs(x) < lay.w / 2; x = x <= 0 ? -x + SNAP : -x) cands.push([x, z, 0, fw, fd]);
    }
    for (const [x, z, rot, ew, ed] of cands) {
      const r = { x0: x - ew / 2, x1: x + ew / 2, z0: z - ed / 2, z1: z + ed / 2 };
      if (!free(r)) continue;
      g.position.set(x, FLOOR_Y, z); g.rotation.y = rot;
      g.add(Object.assign(decal(blobTex(), fw * 1.15, fd * 1.15, 0.55), {}));
      add(g, name, fw, fd);
      taken.push({ x0: r.x0 - 0.12, x1: r.x1 + 0.12, z0: r.z0 - 0.12, z1: r.z1 + 0.12 });  // walking gap
      break;
    }
  }
}

// ------------------------------------------------------------------ the view
export function createHouse(root, opts) { return new House(root, opts || {}); }

class House {
  constructor(root, opts) {
    this.root = root;
    this.opts = opts;
    // "holo" and "blueprint" share the interactive engine (zoom, radial control, gateway core,
    // packets, sounds); this.bp switches the art style.
    this.bp = BP = opts.style === "blueprint";
    this.holo = opts.style === "holo" || this.bp;
    this.C = this.bp ? BLUE : HOLO;
    this.holoTime = { value: 0 };
    this.packets = []; this.waves = []; this.decorAnim = []; this.blink = [];
    let fresh = true;
    try { fresh = !localStorage.getItem(STORE); } catch (e) { /* ignore */ }
    this.L = loadLayout();
    if (this.holo) {  // hologram: full-height glowing walls; blueprint: walls cut like a floor plan
      const def = this.bp ? "cut" : "full";
      if (fresh) this.L.view.walls = def;
      if (this.L.view.walls === "glass") this.L.view.walls = def;
      this.L.view.mini = false;
    }
    this.ov = null;
    this.sig = "";
    this.rooms = new Map();
    this.devs = new Map();
    this.pickDevs = [];
    this.pickFloors = [];
    this.sway = [];
    this.edit = false;
    this.selDev = null;
    this.selRoom = null;
    this.hoverDev = null;
    this.pending = new Set();
    this.dirty = true;
    this.running = false;
    this.tween = null;
    this.framed = false;
    this.time = 0;
    this.envKey = "";
    // shared layout (gateway): nothing is sent before the gateway copy has been read (ready)
    this.sync = { ready: false, sent: "", timer: 0, retry: 0, remote: false };
    LAYOUT_SINK = (L) => this._layoutChanged(L);
    this._loadShared();

    const r = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFSoftShadowMap;
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = 1.0;
    this.renderer = r;
    ANISO = Math.min(8, r.capabilities.getMaxAnisotropy());
    this.labels = new CSS2DRenderer();
    // zIndex 0 = own stacking context: the per-label z-indexes CSS2DRenderer assigns stay below the
    // HTML overlays (toolbar, panels, title block) appended after it
    Object.assign(this.labels.domElement.style, { position: "absolute", inset: "0", pointerEvents: "none", zIndex: "0" });

    root.replaceChildren();
    root.classList.add("h3");
    root.classList.toggle("h3-holo", this.holo);
    root.classList.toggle("h3-bp", this.bp);
    this.ui = this._buildUi();
    root.append(r.domElement, this.labels.domElement, ...this.ui);

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.Fog(0xd6e6f3, 70, 260);
    this.camera = new THREE.PerspectiveCamera(38, 1, 0.1, 1200);
    this.camera.position.set(14, 13, 18);
    this.controls = new OrbitControls(this.camera, r.domElement);
    Object.assign(this.controls, { enableDamping: true, dampingFactor: 0.08, maxPolarAngle: Math.PI * 0.47,
      minDistance: 2.5, maxDistance: 110, screenSpacePanning: false });
    this.controls.addEventListener("change", () => { this.dirty = true; });

    this._buildSkyDome();
    this.hemi = new THREE.HemisphereLight(0xcfe6ff, 0x6b5a40, 0.4);
    this.key = new THREE.DirectionalLight(0xfff4e6, 3);
    this.key.castShadow = true;
    this.key.shadow.bias = -0.0004;
    this.key.shadow.normalBias = 0.025;
    this.scene.add(this.hemi, this.key, this.key.target);

    this.world = new THREE.Group();
    this.house = new THREE.Group();
    this.scene.add(this.world, this.house);
    this.lamps = [];
    for (let i = 0; i < MAX_LAMPS; i++) {  // fixed count: switching lights never recompiles shaders
      const p = new THREE.PointLight(0xffc27a, 0, 7, 2);
      p.position.set(0, -50, 0);
      this.lamps.push(p); this.scene.add(p);
    }
    this.pmrem = new THREE.PMREMGenerator(r);

    this.ray = new THREE.Raycaster();
    this.ndc = new THREE.Vector2();
    this.groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    this._bindPointer();
    this._applyQuality();
    this.ro = new ResizeObserver(() => this._resize());
    this.ro.observe(root);
    this.clock = new THREE.Clock();
    this.tick = setInterval(() => this._everySecond(), 1000);
    this._applySky();
    if (this.holo) {
      this.retHover = this._buildReticle(this.C.cyan);
      this.retSel = this._buildReticle(0xffd28a, 0.14);
      this._onKey = (e) => { if (e.key === "Escape" && this.hxDev && this.root.isConnected) this._closeHx(true); };
      window.addEventListener("keydown", this._onKey);
      window.addEventListener("pointermove", (e) => {
        if (!this.hxDrag) return;
        const lv = this._hxLevelAt(e);
        if (lv !== this.hxDrag.level) { this.hxDrag.level = lv; this._sfx("tick"); this._renderHx(); }
      });
      window.addEventListener("pointerup", () => {
        if (!this.hxDrag) return;
        const { ent, level } = this.hxDrag;
        this.hxDrag = null;
        this._sfx(level > 0 ? "on" : "off");
        this._cmd(ent, "set_level", { level });
      });
    }
  }

  // ---------------------------------------------------------------- public
  update(ov) {
    if (!ov) return;
    this.ov = ov;
    this._ensureLayout();
    const v = this.L.view;
    const sig = JSON.stringify([this.L.land, v.roof, v.walls, v.explode, this.qName, this.L.rooms,
      ov.nodes.map(n => [n.mac, n.name, n.zone]),
      ov.entities.map(e => [e.entity_id, e.node_id, e.type, e.kind, e.name])]);
    if (sig !== this.sig) { this.sig = sig; this._build(); }
    this._refresh();
    this.resume();
  }
  resume() {
    this.dirty = true;
    this._resize();
    if (!this.running && this.root.isConnected) { this.running = true; this.clock.getDelta(); this._loop(); }
  }
  dispose() {
    if (this.spot) this._spotEnd(false);
    clearTimeout(this.sync.timer); clearTimeout(this.sync.retry);
    if (LAYOUT_SINK) LAYOUT_SINK = null;
    clearInterval(this.tick);
    this.ro.disconnect();
    this._clear(this.house); this._clear(this.world);
    if (this.envRT) this.envRT.dispose();
    this.pmrem.dispose();
    this.controls.dispose();
    this.renderer.dispose();
  }

  // ---------------------------------------------------------------- quality
  _applyQuality() {
    const want = this.L.view.quality === "auto" ? detectQuality() : this.L.view.quality;
    this.qName = QUALITY[want] ? want : "medium";
    const Q = this.Q = QUALITY[this.qName];
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, Q.pr));
    this.key.shadow.mapSize.set(Q.shadow, Q.shadow);
    if (this.key.shadow.map) { this.key.shadow.map.dispose(); this.key.shadow.map = null; }
    if (this.composer) { this.composer.renderTarget1.dispose(); this.composer.renderTarget2.dispose(); this.composer = null; }
    this.gtao = this.outline = this.bloom = this.tiltH = this.tiltV = null;
    if (Q.post) {
      const rt = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: Q.msaa });
      this.composer = new EffectComposer(this.renderer, rt);
      this.composer.addPass(new RenderPass(this.scene, this.camera));
      if (Q.ao && !this.holo) {  // ground-truth ambient occlusion: contact shading in corners and under objects
        const ao = new GTAOPass(this.scene, this.camera, 4, 4);
        ao.updateGtaoMaterial({ radius: 0.45, distanceExponent: 1.4, thickness: 1.2, scale: 1.15, samples: 16,
          distanceFallOff: 1, screenSpaceRadius: false });
        ao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 5, radiusExponent: 1, rings: 2, samples: 16 });
        ao.blendIntensity = 0.95;
        const hide = ao.overrideVisibility.bind(ao);  // sprites, decals, glass and the sky must not occlude
        ao.overrideVisibility = () => {
          hide();
          this.scene.traverse(o => {
            if (o.isSprite || o.isSky || o.isCSS2DObject || (o.material && !Array.isArray(o.material) && o.material.transparent)) o.visible = false;
          });
        };
        this.gtao = ao;
        this.composer.addPass(ao);
      }
      this.composer.addPass(new ShaderPass(SanitizeShader));
      this.outline = new OutlinePass(new THREE.Vector2(4, 4), this.scene, this.camera);
      Object.assign(this.outline, { edgeStrength: 4, edgeThickness: 1.2, edgeGlow: 0.25 });
      this.outline.visibleEdgeColor.setHex(0x9cc8ff);
      this.outline.hiddenEdgeColor.setHex(0x34507a);
      this.composer.addPass(this.outline);
      this.bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.3, 0.55, 1.0);
      this.composer.addPass(this.bloom);
      this.tiltH = new ShaderPass(HorizontalTiltShiftShader);
      this.tiltV = new ShaderPass(VerticalTiltShiftShader);
      this.composer.addPass(this.tiltH);
      this.composer.addPass(this.tiltV);
      this.composer.addPass(new ShaderPass(GradeShader));
      this.composer.addPass(new OutputPass());
    }
    this._w = this._h = 0;
    this.envKey = "";
    this._resize();
  }

  // ---------------------------------------------------------------- sky, sun, environment
  _buildSkyDome() {
    this.sky = new Sky();
    this.sky.scale.setScalar(900);
    Object.assign(this.sky.material.uniforms.mieCoefficient, { value: 0.004 });
    this.sky.material.uniforms.mieDirectionalG.value = 0.82;
    this.scene.add(this.sky);
    this.envSky = new Sky();                          // twin used only to bake the environment map
    this.envSky.scale.setScalar(50);
    this.envScene = new THREE.Scene();
    this.envScene.add(this.envSky);
    // backdrop dome: below the horizon a studio-like gradient (the diorama floats in front of it);
    // above the horizon it only fades in at night (dark blue over the black night sky)
    this.nightMat = new THREE.ShaderMaterial({
      uniforms: { top: { value: new THREE.Color(0x01030b) }, bottom: { value: new THREE.Color(0x0b1838) },
        horizon: { value: new THREE.Color(0xa9c3dc) }, deep: { value: new THREE.Color(0x2c3e55) }, opacity: { value: 0 } },
      vertexShader: "varying vec3 vP; void main(){ vP = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
      fragmentShader: "uniform vec3 top; uniform vec3 bottom; uniform vec3 horizon; uniform vec3 deep; uniform float opacity; varying vec3 vP;" +
        "void main(){ float h = clamp(vP.y * 1.6 + 0.08, 0.0, 1.0); vec3 night = mix(bottom, top, h);" +
        " float b = smoothstep(0.02, -0.45, vP.y); vec3 below = mix(horizon, deep, b);" +
        " float a = max(opacity, smoothstep(0.03, -0.04, vP.y));" +
        " vec3 c = vP.y < 0.0 ? mix(below, night * 0.6, opacity * 0.85) : night; gl_FragColor = vec4(c, a); }",
      side: THREE.BackSide, transparent: true, depthWrite: false, fog: false });
    const dome = new THREE.Mesh(new THREE.SphereGeometry(500, 32, 16), this.nightMat);
    dome.renderOrder = -2;
    this.scene.add(dome);
    const R = rng(77), pts = [];
    for (let i = 0; i < 1800; i++) {
      const u = R(), v = 0.04 + R() * 0.96, th = u * Math.PI * 2, phi = Math.acos(v);
      pts.push(Math.sin(phi) * Math.cos(th) * 460, Math.cos(phi) * 460, Math.sin(phi) * Math.sin(th) * 460);
    }
    const sg = new THREE.BufferGeometry();
    sg.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
    this.starMat = new THREE.PointsMaterial({ color: 0xffffff, size: 1.6, sizeAttenuation: false, transparent: true,
      opacity: 0, depthWrite: false, fog: false });
    const stars = new THREE.Points(sg, this.starMat);
    stars.renderOrder = -1;
    this.scene.add(stars);
    this.moonDir = dirFrom(38 * D2R, 205 * D2R);
    this.moon = new THREE.Sprite(new THREE.SpriteMaterial({ map: moonTex(), transparent: true, depthWrite: false, fog: false, opacity: 0 }));
    this.moon.position.copy(this.moonDir).multiplyScalar(440);
    this.moon.scale.setScalar(34);
    this.moon.renderOrder = -1;
    this.scene.add(this.moon);
    this.clouds = new THREE.Group();  // soft billboards drifting slowly around the horizon
    this.cloudMats = [];
    const R2 = rng(5150);
    for (let i = 0; i < 18; i++) {
      const m = new THREE.SpriteMaterial({ map: cloudTex(), transparent: true, depthWrite: false, fog: false, opacity: 0.85 });
      const s = new THREE.Sprite(m);
      const a = R2() * Math.PI * 2, dist = 250 + R2() * 140;
      s.position.set(Math.cos(a) * dist, 40 + R2() * 80, Math.sin(a) * dist);
      s.scale.set(95 + R2() * 80, 42 + R2() * 26, 1);
      s.renderOrder = -1;
      this.clouds.add(s); this.cloudMats.push(m);
    }
    this.scene.add(this.clouds);
  }
  _sunNow() {
    const s = this.L.view.sky, now = vnNow();
    return sunPosition(s === "auto" ? now.h : SKY_PRESET[s], now.doy);
  }
  _applyHolo() {  // fixed "lab" look: dark backdrop, no sun, bloom does the glow
    for (const o of [this.sky, this.moon, this.clouds]) o.visible = false;
    const u = this.nightMat.uniforms;
    u.opacity.value = 1;
    u.top.value.setHex(0x010309); u.bottom.value.setHex(0x05213d);
    u.horizon.value.setHex(0x041a30); u.deep.value.setHex(0x010208);
    this.starMat.opacity = 0.35; this.starMat.color.setHex(0x7fd6ff);
    this.key.intensity = 0; this.key.castShadow = false;
    this.hemi.intensity = 0.35;
    this.scene.environment = null; this.scene.environmentIntensity = 0;
    this.scene.fog.color.setHex(0x03101f); this.scene.fog.near = 45; this.scene.fog.far = 170;
    this.renderer.toneMappingExposure = 0.92;
    if (this.bloom) { this.bloom.threshold = 1.15; this.bloom.strength = 0.4; this.bloom.radius = 0.35; }  // glow only on hot spots
    this.root.classList.add("night");
    this.env = { night: 1, deg: -30 };
    this.dirty = true;
  }
  _applySky() {
    if (this.holo) { if (BP) this._applyBlueprint(); else this._applyHolo(); return; }
    const { el, az } = this._sunNow();
    const deg = el / D2R;
    const n = smooth(4, -8, deg);                       // 0 = day, 1 = night
    const low = 1 - smooth(4, 22, deg);                 // warm light near the horizon
    const sunDir = dirFrom(el, az);
    const u = this.sky.material.uniforms;
    u.sunPosition.value.copy(sunDir);
    u.turbidity.value = lerp(3.5, 8, low);
    u.rayleigh.value = lerp(1.1, 2.8, low);
    const eu = this.envSky.material.uniforms;
    for (const k of ["sunPosition", "turbidity", "rayleigh", "mieCoefficient", "mieDirectionalG"])
      eu[k].value = u[k].value.clone ? u[k].value.clone() : u[k].value;
    this.nightMat.uniforms.opacity.value = n;
    this.starMat.opacity = n;
    this.moon.material.opacity = n;
    const cc = new THREE.Color(1.25, 1.25, 1.3).lerp(new THREE.Color(1.35, 0.82, 0.62), low).lerp(new THREE.Color(0.1, 0.12, 0.18), n);
    for (const m of this.cloudMats) { m.color.copy(cc); m.opacity = lerp(0.85, 0.35, n); }

    const useMoon = deg < -2;
    const kd = useMoon ? this.moonDir : sunDir;
    const span = Math.max(this.L.land.w, this.L.land.d);
    this.key.position.copy(kd).multiplyScalar(span * 1.6);
    this.key.target.position.set(0, 0, 0);
    if (useMoon) { this.key.color.setHex(0xa9bfff); this.key.intensity = 0.55 * n; }
    else {
      this.key.color.setHex(0xfff3e3).lerp(new THREE.Color(0xff9448), low);
      this.key.intensity = 2.6 * clamp(Math.sin(el) * 4 + 0.2, 0, 1) * (1 - n);
    }
    const env = this.Q.env;
    this.hemi.color.setHex(0xcfe6ff).lerp(new THREE.Color(0xffc7a0), low * (1 - n)).lerp(new THREE.Color(0x4a5d93), n);
    this.hemi.groundColor.setHex(0x6b5a40).lerp(new THREE.Color(0x141b2a), n);
    this.hemi.intensity = env ? lerp(0.3, 0.75, n) : lerp(1.1, 0.8, n);
    this.scene.environmentIntensity = env ? lerp(lerp(0.6, 0.3, low), 0.12, n) : 0;
    this.renderer.toneMappingExposure = lerp(lerp(0.82, 0.95, low), 1.3, n);
    const horizon = new THREE.Color(0xc9dbea).lerp(new THREE.Color(0xe7b48c), low * (1 - n)).lerp(new THREE.Color(0x0b1430), n);
    this.scene.fog.color.copy(horizon);
    this.nightMat.uniforms.horizon.value.copy(horizon);
    this.nightMat.uniforms.deep.value.setHex(0x7590ad).lerp(new THREE.Color(0x6a4a3e), low * (1 - n)).lerp(new THREE.Color(0x03060f), n);
    if (this.bloom) {  // only lamps/screens bloom (the HDR sky and lit walls must not haze the scene)
      this.bloom.threshold = lerp(4.0, 1.7, n);
      this.bloom.strength = lerp(0.35, 0.6, n);
      this.bloom.radius = lerp(0.4, 0.5, n);
    }
    this.root.classList.toggle("night", n > 0.5);
    this.env = { night: n, deg };
    // re-bake image-based lighting when the sun moved enough (cheap, but not every second)
    const keyEnv = env ? `${Math.round(deg / 1.5)}:${Math.round(az / D2R / 5)}:${this.qName}` : "off";
    if (keyEnv !== this.envKey) {
      this.envKey = keyEnv;
      if (this.envRT) { this.envRT.dispose(); this.envRT = null; }
      if (env) { this.envRT = this.pmrem.fromScene(this.envScene, 0, 0.1, 200); this.scene.environment = this.envRT.texture; }
      else this.scene.environment = null;
    }
    this.dirty = true;
  }

  // ---------------------------------------------------------------- layout
  // Every node has a layout entry {x, z, w, d, f}. f = the storey it was placed for: a new node, or
  // one whose zone moved it to another storey, is (re)placed on that storey, lowest storeys first so
  // an upper room can sit on top of the rooms below it.
  _ensureLayout() {
    const L = this.L;
    let changed = false;
    const byFloor = new Map(), todo = [];
    for (const n of this.ov.nodes) {
      const f = floorOf(n), lay = L.rooms[n.mac];
      if (lay && (lay.f || 0) === f) { lay.f = f; (byFloor.get(f) || byFloor.set(f, []).get(f)).push(lay); } else todo.push([n, f]);
    }
    todo.sort((a, b) => a[1] - b[1]);
    for (const [n, f] of todo) {
      const cur = L.rooms[n.mac];
      const [w, d] = cur ? [cur.w, cur.d] : defaultSize(this.ov.entities.filter(e => e.node_id === n.id).length);
      const same = byFloor.get(f) || [], below = byFloor.get(f - 1) || [];
      const r = Object.assign(f > 0 ? autoPlaceFloor(w, d, same, below, L.land) : autoPlace(w, d, same, L.land), { f });
      L.rooms[n.mac] = r; byFloor.set(f, [...same, r]); changed = true;
    }
    if (changed) saveLayout(L);
  }
  // ---- shared layout on the gateway (opts.layout = { client, load(), save(house) } from app.js)
  // One house for every browser: the land and each node's room (by MAC). The gateway copy wins when
  // it is read; a browser that finds none sends its own. Saves go ~1 s after the last change, last
  // write wins. A layout saved elsewhere is reloaded at once, but never while this browser is
  // arranging rooms, has a change of its own pending, has a radial control open or a spotlight on.
  _houseJson(L) { return JSON.stringify({ land: L.land, rooms: L.rooms }); }
  async _loadShared() {
    const api = this.opts.layout;
    if (!api) return;
    let res;
    try { res = await api.load(); } catch (e) {  // gateway unreachable: keep the local copy, try again
      clearTimeout(this.sync.retry);
      this.sync.retry = setTimeout(() => this._loadShared(), 10000);
      return;
    }
    this.sync.ready = true;
    if (res && res.layout) this._applyShared(res.layout);
    else if (Object.keys(this.L.rooms).length) this._pushShared();  // first browser: its layout becomes the house
  }
  _applyShared(lay) {
    if (!lay || !lay.land) return;
    this.L.land = lay.land;
    this.L.rooms = lay.rooms || {};
    this.sync.sent = this._houseJson(this.L);  // already on the gateway: caching it sends nothing
    saveLayout(this.L);
    this.undo = [];
    if (this.ov) { this.sig = ""; this.update(this.ov); }
  }
  _layoutChanged(L) {  // every saveLayout(): view-only changes (walls, storey shown…) send nothing
    if (!this.opts.layout || !this.sync.ready || this._houseJson(L) === this.sync.sent) return;
    clearTimeout(this.sync.timer);
    this.sync.timer = setTimeout(() => this._pushShared(), 1000);
  }
  async _pushShared() {
    clearTimeout(this.sync.timer);
    this.sync.timer = 0;
    const body = this._houseJson(this.L);
    if (body === this.sync.sent) return;
    try {
      const r = await this.opts.layout.save(JSON.parse(body));
      if (!r || !r.ok) console.warn("gateway rejected the house layout", r);  // invalid: do not retry
      this.sync.sent = body;
      this.sync.remote = false;  // ours is now the latest (last write wins)
    } catch (e) {
      this.sync.timer = setTimeout(() => this._pushShared(), 5000);  // gateway unreachable: retry
    }
  }
  onLayoutChanged(evt) {  // WebSocket "house.layout": some browser saved the shared layout
    if (!this.opts.layout || !evt || evt.client === this.opts.layout.client) return;
    this.sync.remote = true;
    this._maybeReload();
  }
  _maybeReload() {
    const S = this.sync;
    if (!S.remote || !S.ready || this.edit || S.timer || this.hxDev || this.spot) return;
    S.remote = false;
    this.opts.layout.load().then(res => {
      if (this.edit || this.sync.timer || this.hxDev || this.spot) { this.sync.remote = true; return; }
      if (res && res.layout && JSON.stringify({ land: res.layout.land, rooms: res.layout.rooms }) !== this.sync.sent) this._applyShared(res.layout);
    }).catch(() => { this.sync.remote = true; });
  }
  _autoArrangeAll() {
    this._pushUndo();
    const byFloor = new Map();
    const nodes = this.ov.nodes.slice().sort((a, b) => floorOf(a) - floorOf(b));
    for (const n of nodes) {
      const f = floorOf(n), cur = this.L.rooms[n.mac];
      const same = byFloor.get(f) || [], below = byFloor.get(f - 1) || [];
      const r = Object.assign(f > 0 ? autoPlaceFloor(cur.w, cur.d, same, below, this.L.land) : autoPlace(cur.w, cur.d, same, this.L.land), { f });
      this.L.rooms[n.mac] = r; byFloor.set(f, [...same, r]);
    }
    saveLayout(this.L);
    this.sig = "";
    this.update(this.ov);
    this._frame();
  }
  // ---- storeys: elevation, which storey is shown, undo for the arrange mode
  _base(f) { return f * (STOREY + (this.L.view.explode ? EXPLODE : 0)); }
  _floors() { return [...new Set([...this.rooms.values()].map(r => r.f))].sort((a, b) => a - b); }
  _fsel() {  // "all" or a storey number that exists
    const v = this.L.view.floor;
    return v !== "all" && this._floors().includes(v) ? v : "all";
  }
  _activeFloor() {  // storey being arranged
    const s = this._fsel();
    return s === "all" ? 0 : s;
  }
  _sameFloor(room) { return [...this.rooms.values()].filter(o => o !== room && o.f === room.f); }
  _below(room) { return [...this.rooms.values()].filter(o => o.f === room.f - 1).map(o => o.lay); }
  _layStatus(room) {  // "out" (off the plot), "overlap", "float" (partly unsupported), "ok"
    const lay = room.lay;
    if (!fits(lay, this.L.land)) return { k: "out", s: 1 };
    if (this._sameFloor(room).some(o => overlap(o.lay, lay))) return { k: "overlap", s: 1 };
    const s = room.f > 0 ? support(lay, this._below(room)) : 1;
    return { k: s < 0.995 ? "float" : "ok", s };
  }
  _pushUndo() {
    this.undo = this.undo || [];
    this.undo.push(JSON.stringify({ land: this.L.land, rooms: this.L.rooms }));
    if (this.undo.length > 60) this.undo.shift();
  }
  _undo() {
    if (!this.undo || !this.undo.length) return;
    const s = JSON.parse(this.undo.pop());
    this.L.land = s.land; this.L.rooms = s.rooms;
    saveLayout(this.L);
    this.sig = "";
    this.update(this.ov);
    this._showSelection();
    this._sfx("close");
  }
  _setFloor(v, temp) {  // storey selector: "all" or a storey number; temp = spotlight, not saved
    this.L.view.floor = v;
    if (!temp) saveLayout(this.L);
    if (this.hxDev && !this._interactiveRoom(this.hxDev.room)) this._closeHx(false);
    if (this.edit) {  // arranging another storey: select one of its rooms
      const r = this.selRoom && this.rooms.get(this.selRoom), f = this._activeFloor();
      if (!r || r.f !== f) { const first = [...this.rooms.values()].find(x => x.f === f); this.selRoom = first ? first.mac : null; }
      this._showSelection();
    }
    this._applyVis();
    this._refresh();
    this._renderFloors();
    this._renderPanels();
    if (this.plan) this._planView(true);
    if (!temp) this._sfx("select");
  }
  _interactiveRoom(room) {  // visible and not a context (lower) storey
    if (!room || !room.group.visible || room.lower) return false;
    return !this.edit || room.f === this._activeFloor();
  }
  _applyVis() {  // storey selection + plan view
    const sel = this._fsel();
    for (const r of this.rooms.values()) {
      r.group.visible = sel === "all" || r.f <= sel;
      r.lower = sel !== "all" && r.f < sel;  // shown for context only: no labels, not clickable
      r.labelEl.classList.toggle("lower", r.lower);
    }
    if (this.gw) {
      const hide = this.plan || this.edit;  // the floating core would cover the rooms being arranged / the plan
      this.gw.g.visible = !hide;
      for (const l of this.gw.links) l.visible = !hide && l.userData.room.group.visible && !l.userData.room.lower;
    }
    if (this.editGrid) this.editGrid.position.y = this._base(this._activeFloor());
    this._buildGuides();
    this.root.classList.toggle("bp-plan", !!this.plan);
    this.dirty = true;
  }
  _buildGuides() {  // arrange mode: dashed outline of the storey below, drawn on the storey being arranged
    if (this.guides) { this._clear(this.guides); this.world.remove(this.guides); this.guides = null; }
    const f = this._activeFloor();
    if (!this.edit || f === 0) return;
    this.guides = new THREE.Group();
    const y = this._base(f) + FLOOR_Y + 0.03, col = this.holo ? this.C.line : 0x2563eb;
    for (const r of this.rooms.values()) {
      if (r.f !== f - 1) continue;
      const { x, z, w, d } = r.lay;
      const pts = [[-w / 2, -d / 2], [w / 2, -d / 2], [w / 2, d / 2], [-w / 2, d / 2], [-w / 2, -d / 2]].map(([a, b]) => new THREE.Vector3(x + a, y, z + b));
      const m = new THREE.LineDashedMaterial({ color: col, dashSize: 0.25, gapSize: 0.15, transparent: true, opacity: 0.85, depthTest: false });
      m.userData.own = true;
      const l = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), m);
      l.computeLineDistances(); l.renderOrder = 5;
      this.guides.add(l);
    }
    this.world.add(this.guides);
  }

  // ---------------------------------------------------------------- scene build
  _clear(group) {
    group.traverse(o => {
      if (o.isCSS2DObject && o.element) o.element.remove();
      if (o.geometry) o.geometry.dispose();
      const mats = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
      mats.forEach(m => {
        if (m.map && m.map.userData.own) m.map.dispose();
        if (m.userData && m.userData.own) m.dispose();
      });
    });
    group.clear();
  }
  _wallMode() { return this.L.view.roof ? "full" : this.L.view.walls; }
  _build() {
    if (this.spot) this._spotEnd(false);  // its device objects are about to be replaced
    this._clear(this.house);
    this._clear(this.world);
    this.rooms.clear(); this.devs.clear();
    this.pickDevs = []; this.pickFloors = []; this.sway = [];
    this.decorAnim = []; this.blink = []; this.gw = null; this.plotter = null; this.scanner = null;
    if (this.holo) this._clearPackets();
    const { land } = this.L;
    const ov = this.ov;
    const mode = this._wallMode();
    const ctx = { cut: mode === "cut", wallH: mode === "cut" ? WALL_CUT : WALL_FULL, holo: this.holo };
    this.wallH = ctx.wallH;

    if (this.holo) { if (BP) this._bpSheet(land); else this._buildPlatform(land); }
    else {  // land: a floating diorama plot with a soil cross-section
      const side = std(0xffffff, { map: texRepeat(strataTex(), Math.round(land.w / 4), 1), roughness: 1 });
      const top = std(0xffffff, { map: texRepeat(grassTex(), land.w / 3.2, land.d / 3.2), roughness: 0.95 });
      const plot = mesh(new RoundedBoxGeometry(land.w, 1.6, land.d, 4, 0.22), [side, side, top, side, side, side], true, true);
      plot.position.y = -0.8;
      this.world.add(plot);
    }
    this.editGrid = this._gridLines(land);
    this.editGrid.visible = this.edit;
    this.world.add(this.editGrid);

    let lampIdx = 0;
    const box = new THREE.Box2();
    for (const n of ov.nodes) {
      const lay = this.L.rooms[n.mac];
      if (!lay) continue;
      const garden = isGarden(n);  // zone "garden": an outdoor plot, not a room
      const f = floorOf(n);        // zone "floorN": storey N above the ground floor
      // a roof only where nothing stands on top of the room
      const roofed = !ov.nodes.some(o => o !== n && floorOf(o) === f + 1 && this.L.rooms[o.mac] && overlapArea(this.L.rooms[o.mac], lay) > 0.25);
      const room = garden ? this._buildGardenPlot(n, lay) : this._buildRoom(n, lay, ctx, roofed);
      room.f = f;
      room.group.position.y = this._base(f);
      room.handles.forEach(h => { h.userData.room = room; });
      if (room.floorEl) room.floorEl.textContent = floorName(f);
      box.expandByPoint(new THREE.Vector2(lay.x - lay.w / 2, lay.z - lay.d / 2));
      box.expandByPoint(new THREE.Vector2(lay.x + lay.w / 2, lay.z + lay.d / 2));
      const ents = ov.entities.filter(e => e.node_id === n.id);
      const by = { ceil: [], wall: [], floor: [] };
      ents.forEach(e => by[MOUNT[category(e)]].push(e));
      if (garden) this._fillGarden(room, by, ctx, hash(n.mac));
      else {
        // Lay devices out like a person would, keeping the middle and the back wall free for decor:
        // wall devices on the side walls (then the back wall), standing devices in the corners, then
        // beside the door, then along the side walls; ceiling devices only use the ceiling.
        const hw = lay.w / 2, hd = lay.d / 2, c = 0.5, doorHalf = Math.min(0.95, lay.w * 0.3) / 2;
        const left = [], right = [], back = [];
        for (let z = -hd + 0.9; z <= hd - 1.1; z += 0.9) { left.push([-hw + WALL_T, z, Math.PI / 2]); right.push([hw - WALL_T, z, -Math.PI / 2]); }
        for (let x = -hw + 0.9; x <= hw - 0.9; x += 0.9) back.push([x, -hd + WALL_T, 0]);
        const wallSlots = [];
        for (let i = 0; i < Math.max(left.length, right.length); i++) { if (left[i]) wallSlots.push(left[i]); if (right[i]) wallSlots.push(right[i]); }
        wallSlots.push(...back);
        const wallPts = [];
        by.wall.forEach((e, i) => {
          const s = wallSlots[i] || [0, -hd + WALL_T, 0];
          this._addDevice(room, e, s[0], s[1], s[2], ctx);
          wallPts.push([s[0] + Math.sin(s[2]) * 0.4, s[1] + Math.cos(s[2]) * 0.4]);  // floor point in front of it
        });
        const standing = ctx.cut ? [...by.ceil, ...by.floor] : by.floor;
        const pref = [[-hw + c, -hd + c], [hw - c, -hd + c], [-hw + c, hd - c], [hw - c, hd - c],
          [-(doorHalf + 0.55), hd - c], [doorHalf + 0.55, hd - c], [-hw + c, 0], [hw - c, 0],
          [-hw + c, -hd / 2], [hw - c, -hd / 2], [-hw + c, hd / 2], [hw - c, hd / 2]];
        const pts = [];
        for (const s of [...pref, ...grid(standing.length, -hw + c, hw - c, -hd + c, hd - c)]) {
          const near = (p) => Math.hypot(p[0] - s[0], p[1] - s[1]) < 0.75;
          if (Math.abs(s[0]) <= hw - 0.3 && Math.abs(s[1]) <= hd - 0.3 && !pts.some(near) && !wallPts.some(near)) pts.push(s);
        }
        standing.forEach((e, i) => { const p = pts[i] || [0, 0]; this._addDevice(room, e, p[0], p[1], 0, ctx); });
        if (!ctx.cut) {
          const cg = grid(by.ceil.length, -hw + 0.8, hw - 0.8, -hd + 0.8, hd - 0.8);
          by.ceil.forEach((e, i) => this._addDevice(room, e, cg[i][0], cg[i][1], 0, ctx));
        }
        // decor furniture in the space the devices and the doorway leave free
        const blocked = [{ x0: -0.8, x1: 0.8, z0: lay.d / 2 - 1.2, z1: lay.d / 2 }];
        for (const dev of room.devs) {
          const p = dev.group.position, mount = MOUNT[dev.cat];
          if (mount === "ceil" && !ctx.cut) continue;  // pendants / ceiling fans leave the floor free
          let ax = 0.4, az = 0.4;
          if (mount === "wall") { ax = dev.cat === "tv" ? 0.75 : 0.3; az = dev.cat === "tv" ? 0.55 : 0.35; }
          if (Math.abs(Math.abs(dev.group.rotation.y) - Math.PI / 2) < 0.1) [ax, az] = [az, ax];
          blocked.push({ x0: p.x - ax, x1: p.x + ax, z0: p.z - az, z1: p.z + az });
        }
        furnish(room, lay, blocked, ctx, hash(n.mac), (g, name, fw, fd) => {
          room.group.add(g);
          if (BP) {  // furniture drawn dashed, as on a plan: never mistaken for a device
            this._holoize(g, { color: this.C.decor, opacity: 0, edges: 0.55, fill: false, merge: true, dashed: true });
          } else if (this.holo) {  // decor in violet so it never reads as a device state (amber = on, cyan = off)
            this._holoize(g, { color: this.C.decor, opacity: 0.22, edges: 0.4, scan: 0.4, fill: false, merge: true });
            this._holoDecor(g, name, fw, fd);
          }
        });
      }
      if (this.holo) this._holoRoom(room);
      room.group.updateMatrixWorld(true);
      for (const dev of room.devs) {
        if (dev.lampAt && lampIdx < MAX_LAMPS) {
          const p = this.lamps[lampIdx++];
          p.position.copy(dev.lampAt).applyMatrix4(dev.group.matrixWorld);
          dev.lamp = p;
        }
      }
    }
    for (let i = lampIdx; i < MAX_LAMPS; i++) { this.lamps[i].intensity = 0; this.lamps[i].position.set(0, -50, 0); }
    this.houseBox = ov.nodes.length && !box.isEmpty() ? box : null;
    this.topBase = Math.max(0, ...[...this.rooms.values()].map(r => r.group.position.y));  // highest storey
    if (!this.holo) this._buildGarden(land, this.houseBox);
    else if (BP) { this._bpDims(this.houseBox); this._bpPlotter(this.houseBox); this._buildGateway(this.houseBox); }
    else { this._buildScanner(this.houseBox); this._buildGateway(this.houseBox); }
    if (BP) {  // every built-in material gets the "plotting" reveal; plot the sheet the first time
      for (const grp of [this.house, this.world]) grp.traverse(o => {
        if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach(bpPatch);
      });
      if (!this.revealed && ov.nodes.length) { this.revealed = true; this._bpStartReveal(); }
    }
    if (this.hxDev) this.hxDev = this.devs.get(this.hxDev.ent.entity_id) || null;
    if (this.retHover) this._placeReticle(this.retHover, null);
    this._fitShadow(land);
    this.empty.hidden = ov.nodes.length > 0;
    if (this.gtao) {
      this.gtao.enabled = mode !== "glass";  // see-through glass would occlude what is behind it
      this.gtao.setSceneClipBox(new THREE.Box3(new THREE.Vector3(-land.w / 2, -2, -land.d / 2), new THREE.Vector3(land.w / 2, 6 + this.topBase, land.d / 2)));
    }
    if (!this.framed) { this._frame(false, true); this.framed = true; }
    if (this.selRoom && !this.rooms.has(this.selRoom)) this.selRoom = null;
    if (this.selDev && !this.devs.has(this.selDev)) this.selDev = null;
    this._applyVis();
    this._renderFloors();
    this._renderPanels();
  }

  _buildRoom(node, lay, ctx, roofed = true) {
    const g = new THREE.Group();
    g.position.set(lay.x, 0, lay.z);
    this.house.add(g);
    const mode = this._wallMode();
    const H = ctx.wallH;

    const found = mesh(new RoundedBoxGeometry(lay.w + 0.24, 0.12, lay.d + 0.24, 2, 0.03),
      std(0xffffff, { map: texRepeat(stoneTex(), lay.w / 2, lay.d / 2), color: 0xc9c4ba, roughness: 0.9 }));
    found.position.y = 0.06;
    const floorMat = std(0xffffff, { map: texRepeat(woodTex(), lay.w / 2.2, lay.d / 2.2), roughness: 0.5 });
    const floor = mesh(new THREE.BoxGeometry(lay.w, 0.04, lay.d), floorMat, false, true);
    floor.position.y = FLOOR_Y - 0.02;
    g.add(found, floor);
    // soft dark band where floor meets walls (inside) and where the house meets the grass (outside)
    const hw = lay.w / 2, hd = lay.d / 2;
    const band = (len, w, x, z, rot, y, op) => {
      const q = decal(edgeTex(), len, w, op);
      q.rotation.z = rot; q.position.set(x, y, z);
      g.add(q);
    };
    band(lay.w - 2 * WALL_T, 0.45, 0, -hd + WALL_T + 0.225, 0, FLOOR_Y + 0.002, 0.9);
    band(lay.w - 2 * WALL_T, 0.45, 0, hd - WALL_T - 0.225, Math.PI, FLOOR_Y + 0.002, 0.9);
    band(lay.d - 2 * WALL_T, 0.45, -hw + WALL_T + 0.225, 0, -Math.PI / 2, FLOOR_Y + 0.002, 0.9);
    band(lay.d - 2 * WALL_T, 0.45, hw - WALL_T - 0.225, 0, Math.PI / 2, FLOOR_Y + 0.002, 0.9);
    band(lay.w + 0.24, 0.8, 0, -hd - 0.12 - 0.4, Math.PI, 0.003, 0.8);
    band(lay.w + 0.24, 0.8, 0, hd + 0.12 + 0.4, 0, 0.003, 0.8);
    band(lay.d + 0.24, 0.8, -hw - 0.12 - 0.4, 0, Math.PI / 2, 0.003, 0.8);
    band(lay.d + 0.24, 0.8, hw + 0.12 + 0.4, 0, -Math.PI / 2, 0.003, 0.8);
    if (lay.w >= 3 && lay.d >= 3) {
      const rug = decal(rugTex(hash(node.mac)), Math.min(lay.w * 0.45, 2.4), Math.min(lay.d * 0.38, 1.6));
      rug.material.transparent = false; rug.material.depthWrite = true;
      const rm = std(0xffffff, { map: rug.material.map, roughness: 1 });
      rug.material.dispose(); rug.material = rm; rug.receiveShadow = true;
      rug.position.set(0, FLOOR_Y + 0.004, 0.2);
      g.add(rug);
    }

    // walls with a doorway (front) and windows (full height only)
    const glass = mode === "glass";
    const wallMat = glass
      ? std(0xe8f1ff, { transparent: true, opacity: 0.16, roughness: 0.04, metalness: 0.1, depthWrite: false, side: THREE.DoubleSide })
      : std(0xffffff, { map: texRepeat(plasterTex(), 1, 1), roughness: 0.92 });
    const trimMat = std(0x6b5444, { roughness: 0.6 });
    const paneMat = std(0xcfe3ff, { transparent: true, opacity: 0.22, roughness: 0.03, metalness: 0.2, depthWrite: false });
    const frameMat = std(0xf7f7f5, { roughness: 0.5 });
    const door = { s: -Math.min(0.95, lay.w * 0.3) / 2, e: Math.min(0.95, lay.w * 0.3) / 2, b: 0, t: 2.1 };
    const win = (L) => (H > 2 && L >= 2.6 && !glass ? [{ s: -Math.min(1.4, L * 0.35) / 2, e: Math.min(1.4, L * 0.35) / 2, b: 0.95, t: 2.05 }] : []);
    const walls = [];
    const wall = (L, cx, cz, rotY, openings) => {
      const wg = new THREE.Group();
      wg.position.set(cx, FLOOR_Y, cz); wg.rotation.y = rotY;
      const piece = (x0, x1, y0, y1, cap) => {
        if (x1 - x0 < 0.01 || y1 - y0 < 0.01) return;
        const m = mesh(new THREE.BoxGeometry(x1 - x0, y1 - y0, WALL_T), wallMat, !glass, !glass);
        m.position.set((x0 + x1) / 2, (y0 + y1) / 2, 0);
        if (glass) m.renderOrder = 2;
        wg.add(m); walls.push(m);
        if (cap && !glass) {
          const c = mesh(new THREE.BoxGeometry(x1 - x0 + 0.02, 0.035, WALL_T + 0.04), trimMat);
          c.position.set((x0 + x1) / 2, y1 + 0.0175, 0);
          wg.add(c);
        }
      };
      let x = -L / 2;
      for (const o of openings.sort((a, b) => a.s - b.s)) {
        piece(x, o.s, 0, H, true);
        if (o.b > 0) piece(o.s, o.e, 0, Math.min(o.b, H), o.b <= H);
        if (o.t < H) piece(o.s, o.e, o.t, H, true);
        if (o.b > 0 && o.t <= H) {  // window: glass pane + frame
          const pane = mesh(new THREE.PlaneGeometry(o.e - o.s, o.t - o.b), paneMat, false, false);
          pane.position.set((o.s + o.e) / 2, (o.b + o.t) / 2, 0); pane.renderOrder = 2;
          const fr = (w, h, px, py) => { const f = mesh(new THREE.BoxGeometry(w, h, WALL_T + 0.02), frameMat, false); f.position.set(px, py, 0); wg.add(f); };
          fr(o.e - o.s + 0.06, 0.05, (o.s + o.e) / 2, o.b); fr(o.e - o.s + 0.06, 0.05, (o.s + o.e) / 2, o.t);
          fr(0.05, o.t - o.b, o.s, (o.b + o.t) / 2); fr(0.05, o.t - o.b, o.e, (o.b + o.t) / 2);
          fr(0.03, o.t - o.b, (o.s + o.e) / 2, (o.b + o.t) / 2);
          wg.add(pane);
        }
        x = o.e;
      }
      piece(x, L / 2, 0, H, true);
      g.add(wg);
    };
    wall(lay.w, 0, -hd + WALL_T / 2, 0, win(lay.w));
    wall(lay.w, 0, hd - WALL_T / 2, Math.PI, [door]);
    wall(lay.d - 2 * WALL_T, -hw + WALL_T / 2, 0, Math.PI / 2, win(lay.d));
    wall(lay.d - 2 * WALL_T, hw - WALL_T / 2, 0, -Math.PI / 2, win(lay.d));
    if (glass) {  // slim corner posts so glass rooms still read as architecture
      for (const [px, pz] of [[-hw, -hd], [hw, -hd], [-hw, hd], [hw, hd]]) {
        const p = mesh(new THREE.BoxGeometry(0.07, H, 0.07), metal(0x9aa3ad, 0.4));
        p.position.set(px, FLOOR_Y + H / 2, pz); g.add(p);
      }
    }
    if (this.L.view.roof && roofed) g.add(this._roof(lay, H));

    const room = Object.assign(this._roomTag(g, node, lay, FLOOR_Y + H + (this.L.view.roof ? 2.2 : 0.75)),
      { mac: node.mac, node, lay, group: g, floor, floorMat, devs: [], walls });
    floor.userData.room = room;
    this.pickFloors.push(floor);
    this.rooms.set(node.mac, room);
    return room;
  }
  _roomTag(g, node, lay, labelY) {  // floating name tag + the edit-mode selection outline
    const hw = lay.w / 2, hd = lay.d / 2;
    const labelEl = dom("div", "h3-room");
    const dot = dom("span", "dot"), name = dom("b", "", node.name), sub = dom("span", "h3-sub");
    const floorEl = dom("span", "h3-floor");  // storey tag, shown when the house has several storeys
    labelEl.append(dot, floorEl, name, sub);
    const label = new CSS2DObject(labelEl);
    label.position.set(0, labelY, 0);
    g.add(label);

    // arrange mode: outline + tint of the selected room, 8 resize handles (corners and edge middles)
    // and a live size tag. Geometry follows lay.w / lay.d (see _layoutSel) so it can preview a resize.
    const sel = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints([0, 1, 2, 3].map(() => new THREE.Vector3())),
      new THREE.LineBasicMaterial({ color: 0x2563eb, depthTest: false }));
    sel.material.userData.own = true;
    sel.renderOrder = 6;
    const fillMat = new THREE.MeshBasicMaterial({ color: 0x2563eb, transparent: true, opacity: 0.25, depthWrite: false });
    fillMat.userData.own = true;
    const fill = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), fillMat);
    fill.rotation.x = -Math.PI / 2; fill.position.y = FLOOR_Y + 0.015;
    sel.add(fill);
    const hMat = new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false });
    hMat.userData.own = true;
    const handles = [];
    for (const [sx, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1], [0, -1], [1, 0], [0, 1], [-1, 0]]) {
      const h = new THREE.Mesh(new THREE.BoxGeometry(sx && sz ? 0.26 : 0.2, 0.08, sx && sz ? 0.26 : 0.2), hMat);
      h.userData.handle = { sx, sz }; h.renderOrder = 7;
      sel.add(h); handles.push(h);
    }
    const selTag = new CSS2DObject(dom("div", "h3-seltag"));
    sel.add(selTag);
    sel.visible = false;
    g.add(sel);
    const out = { labelEl, dot, sub, sel, fillMat, floorEl, handles, selTag, fill };
    this._layoutSel(out, lay);
    return out;
  }
  _layoutSel(room, lay) {  // place the selection outline / handles for a w × d room (local coords)
    const hw = lay.w / 2, hd = lay.d / 2, y = FLOOR_Y + 0.03;
    const p = room.sel.geometry.attributes.position;
    [[-hw, -hd], [hw, -hd], [hw, hd], [-hw, hd]].forEach(([x, z], i) => p.setXYZ(i, x, y, z));
    p.needsUpdate = true;
    room.sel.geometry.computeBoundingSphere();
    room.fill.scale.set(lay.w, lay.d, 1);
    for (const h of room.handles) h.position.set(h.userData.handle.sx * hw, y + 0.03, h.userData.handle.sz * hd);
    room.selTag.position.set(0, y + 0.05, hd + 0.55);
    room.selTag.element.textContent = `${fmtM(lay.w)} × ${fmtM(lay.d)} m`;
  }

  // ---------------------------------------------------------------- garden plot (node with zone "garden")
  // An outdoor rectangle instead of a room: raised bed with a low stone curb (opening at the front),
  // no walls, no roof. Its devices stand in the bed (wall-type devices on short posts), its pump is
  // drawn as a sprinkler, and big trees / bonsai pots fill the space the devices leave free.
  _buildGardenPlot(node, lay) {
    const g = new THREE.Group();
    g.position.set(lay.x, 0, lay.z);
    this.house.add(g);
    const hw = lay.w / 2, hd = lay.d / 2, gap = Math.min(1.2, lay.w * 0.3) / 2;
    const bed = mesh(new RoundedBoxGeometry(lay.w + 0.24, 0.12, lay.d + 0.24, 2, 0.03), std(0x5b4030, { roughness: 1 }));
    bed.position.y = 0.06;
    const floorMat = std(0xffffff, { map: texRepeat(grassTex(), lay.w / 2.6, lay.d / 2.6), roughness: 0.95 });
    const floor = mesh(new THREE.BoxGeometry(lay.w, 0.04, lay.d), floorMat, false, true);
    floor.position.y = FLOOR_Y - 0.02;
    g.add(bed, floor);
    const curbMat = std(0xffffff, { map: texRepeat(stoneTex(), 1, 1), color: 0xbdb6a8, roughness: 0.9 });
    const curb = (w, d, x, z) => { const m = mesh(new THREE.BoxGeometry(w, 0.16, d), curbMat); m.position.set(x, 0.2, z); g.add(m); };
    const t = 0.12;
    curb(lay.w + 0.24, t, 0, -hd - 0.06);
    curb(t, lay.d + 0.24, -hw - 0.06, 0); curb(t, lay.d + 0.24, hw + 0.06, 0);
    curb(hw - gap + 0.12, t, -(gap + hw + 0.12) / 2, hd + 0.06); curb(hw - gap + 0.12, t, (gap + hw + 0.12) / 2, hd + 0.06);
    // stepping stones from the opening towards the middle
    const stone = std(0xb9b2a5, { roughness: 0.9 });
    for (let z = hd - 0.3, i = 0; z > 0.6; z -= 0.55, i++) {
      const s = mesh(new THREE.CylinderGeometry(0.2, 0.22, 0.03, 16), stone, false, true);
      s.position.set((i % 2 ? 0.08 : -0.08), FLOOR_Y + 0.005, z);
      g.add(s);
    }
    const room = Object.assign(this._roomTag(g, node, lay, FLOOR_Y + 2.6),
      { mac: node.mac, node, lay, group: g, floor, floorMat, devs: [], walls: [], garden: true });
    room.labelEl.classList.add("garden");
    floor.userData.room = room;
    this.pickFloors.push(floor);
    this.rooms.set(node.mac, room);
    return room;
  }
  _fillGarden(room, by, ctx, seed) {
    const { lay } = room, hw = lay.w / 2, hd = lay.d / 2, gap = Math.min(1.2, lay.w * 0.3) / 2;
    const gctx = Object.assign({}, ctx, { cut: true, wallH: WALL_CUT, garden: true });  // outdoor: floor lamps, no ceiling
    // wall-type devices (switch, climate sensor…) on posts along the front edge, facing the viewer
    const front = [];
    for (let x = hw - 0.45; x > gap + 0.25; x -= 0.75) front.push(-x, x);
    by.wall.forEach((e, i) => this._addDevice(room, e, front[i] ?? -hw + 0.45 + i * 0.5, hd - 0.3, 0, gctx));
    // standing devices in the bed: front and sides first, the back half is kept for the trees
    const c = 0.6, standing = [...by.ceil, ...by.floor];
    const pref = [[-hw + c, hd - c - 0.4], [hw - c, hd - c - 0.4], [-hw + c, 0], [hw - c, 0],
      [-hw / 2, hd - c - 0.4], [hw / 2, hd - c - 0.4], [-hw + c, -hd / 2], [hw - c, -hd / 2], [-hw + c, -hd + c], [hw - c, -hd + c]];
    const pts = [];
    for (const s of [...pref, ...grid(standing.length, -hw + c, hw - c, -hd + c, hd - c - 0.4)]) {
      const near = (p) => Math.hypot(p[0] - s[0], p[1] - s[1]) < 0.85;
      if (Math.abs(s[0]) <= hw - 0.3 && Math.abs(s[1]) <= hd - 0.3 && !pts.some(near) && Math.hypot(s[0], s[1]) > 0.6) pts.push(s);
    }
    // the sprinkler (pump) wants open lawn around it: it picks first, the most central free spot
    standing.sort((a, b) => (category(b) === "pump") - (category(a) === "pump"));
    const central = pts.slice().sort((a, b) => Math.hypot(a[0], a[1] + hd * 0.2) - Math.hypot(b[0], b[1] + hd * 0.2));
    const used = new Set();
    standing.forEach((e, i) => {
      const p = (category(e) === "pump" ? central : pts).find(q => !used.has(q));
      if (p) used.add(p);
      const [x, z] = p || [-hw + 0.5 + (i % 4) * 0.6, -hd + 0.5];
      this._addDevice(room, e, x, z, 0, gctx);
    });
    this._plantGarden(room, seed);
  }
  _plantGarden(room, seed) {
    const { lay, group: g } = room, hw = lay.w / 2, hd = lay.d / 2, R = rng(seed);
    // collisions use the ground footprint (trunk / pot); a tree crown may overhang low devices
    const taken = room.devs.map(d => ({ x: d.group.position.x, z: d.group.position.z, r: 0.45 }));
    taken.push({ x: 0, z: 0, r: 0.4 }, { x: 0, z: hd - 0.5, r: 0.5 });  // room hub, entrance
    const free = (x, z, r) => Math.abs(x) <= hw - r * 0.7 && Math.abs(z) <= hd - r * 0.7 && taken.every(t => Math.hypot(t.x - x, t.z - z) >= t.r + r);
    const cand = [];
    for (let x = -hw + 0.5; x <= hw - 0.5; x += 0.35) for (let z = -hd + 0.5; z <= hd - 0.5; z += 0.35) cand.push([x, z, R()]);
    const decor = (obj) => {
      g.add(obj.group);
      // wireframe only: edges are merged into the (visible) crown group so they sway with it, then
      // the rest (trunk, pot) into the object group. Edges must not hang under hidden meshes.
      // (foliage is rounded: a low angle threshold keeps every facet edge, i.e. a full wire mesh)
      const wire = (o) => { this._holoize(obj.crown, Object.assign({}, o, { thresh: 1, edges: o.edges * 0.7 })); this._holoize(obj.group, o); };
      if (BP) {  // plan symbol: dashed outline of the crown footprint + centre cross, and a dashed 3D sketch
        wire({ color: this.C.decor, opacity: 0, edges: 0.55, fill: false, merge: true, dashed: true });
        const ring = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(Array.from({ length: 49 }, (_, i) => {
          const a = (i / 48) * Math.PI * 2, rr = obj.r * (1 + 0.07 * Math.sin(a * 9));  // scalloped canopy outline
          return new THREE.Vector3(Math.cos(a) * rr, 0.02, Math.sin(a) * rr);
        })), bpDashLine(this.C.decor, 0.6, 0.08, 0.05));
        ring.computeLineDistances();
        const cross = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(-0.15, 0.02, 0), new THREE.Vector3(0.15, 0.02, 0), new THREE.Vector3(0, 0.02, -0.15), new THREE.Vector3(0, 0.02, 0.15)]),
        glowLine(this.C.decor, 0.6));
        obj.group.add(ring, cross);
      } else if (this.holo) {  // violet wireframe, like the indoor decor
        wire({ color: this.C.decor, opacity: 0.18, edges: 0.45, scan: 0.4, fill: false, merge: true });
      }
      this.sway.push({ o: obj.crown, ph: R() * 6.28, a: obj.r > 0.5 ? 0.025 + R() * 0.02 : 0.008 });
    };
    // big trees, preferably towards the back of the plot
    const nTree = clamp(Math.round((lay.w * lay.d) / 14), 1, 4);
    let trees = 0;
    for (const [x, z] of cand.slice().sort((a, b) => (a[1] + a[2] * 1.5) - (b[1] + b[2] * 1.5))) {
      if (trees >= nTree) break;
      const s = 0.85 + R() * 0.35, foot = 0.5 * s;
      if (!free(x, z, foot) || taken.some(t => t.tree && Math.hypot(t.x - x, t.z - z) < 1.7 * s)) continue;  // crowns apart
      const t = makeTree(R, s);
      t.group.position.set(x, FLOOR_Y, z); t.group.rotation.y = R() * 6.28;
      decor(t); taken.push({ x, z, r: foot, tree: true }); trees++;
    }
    // bonsai pots near the edges and the entrance
    const nB = clamp(Math.round((lay.w + lay.d) / 3), 2, 5);
    let pots = 0;
    for (const [x, z] of cand.slice().sort((a, b) => (Math.min(hw - Math.abs(a[0]), hd - Math.abs(a[1])) + a[2] * 0.4) -
      (Math.min(hw - Math.abs(b[0]), hd - Math.abs(b[1])) + b[2] * 0.4))) {
      if (pots >= nB) break;
      if (!free(x, z, 0.36)) continue;
      const b = makeBonsai(R);
      b.group.position.set(x, FLOOR_Y, z); b.group.rotation.y = R() * 6.28;
      decor(b); taken.push({ x, z, r: 0.36 }); pots++;
    }
  }

  _roof(lay, H) {
    const span = Math.min(lay.w, lay.d) + 0.6, len = Math.max(lay.w, lay.d) + 0.6, rh = span * 0.34;
    const s = new THREE.Shape();
    s.moveTo(-span / 2, 0); s.lineTo(span / 2, 0); s.lineTo(0, rh); s.closePath();
    const geo = new THREE.ExtrudeGeometry(s, { depth: len, bevelEnabled: false });
    geo.translate(0, 0, -len / 2);
    const m = mesh(geo, std(0xffffff, { map: texRepeat(roofTex(), span / 2, len / 2), roughness: 0.8 }));
    m.position.y = FLOOR_Y + H + 0.04;
    if (lay.w > lay.d) m.rotation.y = Math.PI / 2;
    return m;
  }

  // ---------------------------------------------------------------- hologram helpers
  // Swap every lit material under `root` for one shared hologram material (+ glowing edges).
  // Light pools / rings / blur discs (MeshBasic) stay; dark contact-shadow decals are hidden.
  // o.fill=false: wireframe only (no fill = far less overdraw); o.merge: all edges of the (static)
  // group baked into ONE LineSegments draw call instead of one per mesh.
  _holoize(root, o) {
    const targets = [];
    root.traverse(m => { if (m.isMesh) targets.push(m); });
    const mat = BP ? bpFillMat(o.color, o.opacity, o.hatch || 0, o.spacing) : holoMat(o.color, o.opacity, this.holoTime, 2.2, o.scan);
    const edge = o.edges ? (BP && o.dashed ? bpDashLine(o.color, o.edges) : glowLine(o.color, o.edges)) : null;
    const lines = (geo) => { const ls = new THREE.LineSegments(geo, edge); if (edge.isLineDashedMaterial) ls.computeLineDistances(); return ls; };
    const done = [];
    for (const m of targets) {
      const mt = m.material;
      if (Array.isArray(mt) || mt.isShaderMaterial) continue;
      if (mt.isMeshBasicMaterial) {
        if (mt.map && (mt.map === TEX.blob || mt.map === TEX.edge)) m.visible = false;
        continue;
      }
      m.material = mat;
      m.castShadow = m.receiveShadow = false;
      if (o.fill === false) m.visible = false;
      done.push(m);
    }
    if (edge && o.merge) {
      root.updateWorldMatrix(true, true);
      const inv = root.matrixWorld.clone().invert(), mm = new THREE.Matrix4(), v = new THREE.Vector3(), pos = [];
      for (const m of done) {
        const eg = new THREE.EdgesGeometry(m.geometry, o.thresh ?? 30), a = eg.attributes.position;
        mm.multiplyMatrices(inv, m.matrixWorld);
        for (let i = 0; i < a.count; i++) { v.fromBufferAttribute(a, i).applyMatrix4(mm); pos.push(v.x, v.y, v.z); }
        eg.dispose();
      }
      const lg = new THREE.BufferGeometry();
      lg.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
      root.add(lines(lg));
    } else if (edge) for (const m of done) m.add(lines(new THREE.EdgesGeometry(m.geometry, o.thresh ?? 30)));
    return { mat, edge };
  }
  _holoRoom(room) {
    const { lay, group: g } = room, hw = lay.w / 2, hd = lay.d / 2, H = this.wallH, y0 = FLOOR_Y + 0.012;
    room.extraMats = [];
    if (BP) this._bpRoom(room);
    else {
      // rooms: hexagon floor; garden: square planting grid
      room.gridMat = room.garden ? holoGridMat(this.C.cyan, 0.3, 0) : holoHexMat(this.C.cyan, 0.3, this.holoTime);
      room.floor.material = room.gridMat;
      // walls stay faint (many overlapping additive layers blow out close-ups); the edges carry the shape
      room.holo = this._holoize(room.group, { color: this.C.cyan, opacity: 0.07, edges: 0.5, scan: 0.5, merge: true });
      // glowing corner posts with a cap (rooms only)
      const postMat = additive(this.C.cyan, 0.55);
      room.extraMats.push(postMat);
      for (const [x, z] of room.garden ? [] : [[-hw, -hd], [hw, -hd], [-hw, hd], [hw, hd]]) {
        const p = new THREE.Mesh(new THREE.BoxGeometry(0.025, H + 0.35, 0.025), postMat);
        p.position.set(x, FLOOR_Y + (H + 0.35) / 2, z);
        const cap = new THREE.Mesh(new THREE.OctahedronGeometry(0.06), postMat);
        cap.position.set(x, FLOOR_Y + H + 0.42, z);
        g.add(p, cap);
      }
    }
    // hub in the middle of the room + data links from every device, pulses travel towards the hub
    // (hologram: hexagonal pad; blueprint: a round junction symbol)
    const hub = new THREE.Group();
    hub.position.set(0, y0, 0);
    const flat = (geo, mat) => { const m = new THREE.Mesh(geo, mat); m.rotation.x = -Math.PI / 2; return m; };
    const hubMat = additive(this.C.line, BP ? 0.8 : 0.5), sides = BP ? 48 : 6;
    room.extraMats.push(hubMat);
    hub.add(flat(new THREE.CircleGeometry(0.16, sides), additive(this.C.line, BP ? 0.1 : 0.18)), flat(new THREE.RingGeometry(0.2, 0.215, sides), hubMat));
    if (BP) {  // crosshair through the junction
      hub.add(flat(new THREE.PlaneGeometry(0.62, 0.008), hubMat), flat(new THREE.PlaneGeometry(0.008, 0.62), hubMat));
    }
    const spin = flat(new THREE.RingGeometry(0.28, BP ? 0.29 : 0.3, sides, 1, 0, Math.PI * 1.2), hubMat);
    hub.add(spin);
    room.hubSpin = spin;
    g.add(hub);
    room.devs.forEach((d, i) => {
      const p = d.group.position;
      const end = new THREE.Vector3(p.x, y0, p.z);
      if (MOUNT[d.cat] === "wall") end.add(new THREE.Vector3(Math.sin(d.group.rotation.y) * 0.25, 0, Math.cos(d.group.rotation.y) * 0.25));
      const start = new THREE.Vector3(0, y0, 0), mid = start.clone().lerp(end, 0.5);
      mid.y += 0.25 + start.distanceTo(end) * 0.12;
      const curve = new THREE.QuadraticBezierCurve3(end, mid, start);
      const pts = curve.getPoints(32), us = pts.map((_, k) => k / 32);
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      geo.setAttribute("u", new THREE.Float32BufferAttribute(us, 1));
      d.linkMat = linkMat(this.C.cyan, this.holoTime, i * 0.37);
      g.add(new THREE.Line(geo, d.linkMat));
    });
  }
  // ---------------------------------------------------------------- blueprint helpers
  _bpRoom(room) {
    const C = this.C, { lay, group: g } = room, hw = lay.w / 2, hd = lay.d / 2, H = this.wallH;
    // finer drafting grid inside a room; a coarser planting grid with a light tint in a garden
    room.gridMat = room.garden ? bpGridMat(C.line, 0.4, 0.5, 1.0, 0.06) : bpGridMat(C.line, 0.5, 0.25, 1.0, 0.035);
    room.floor.material = room.gridMat;
    // wall faces: faint ink with sparse hatching; the edges carry the shape
    room.holo = this._holoize(g, { color: C.line, opacity: 0.12, edges: 0.85, hatch: 0.3, spacing: 0.24, merge: true });
    // section poché: the cut top of every wall piece is densely hatched, as on a floor plan
    room.capMat = bpFillMat(C.line, 0.95, 1, 0.06);
    for (const w of room.walls) {
      const p = w.geometry.parameters;
      const cap = new THREE.Mesh(new THREE.PlaneGeometry(p.width, p.depth), room.capMat);
      cap.rotation.x = -Math.PI / 2; cap.position.y = p.height / 2 + 0.003;
      w.add(cap);
    }
    // construction lines: the outline overshoots the corners (floor and cut height) + corner bubbles
    const V = (x, y, z) => new THREE.Vector3(x, y, z), pts = [];
    for (const [y, e] of [[FLOOR_Y + 0.004, 0.5], [FLOOR_Y + H + 0.006, 0.22]]) {
      for (const z of [-hd, hd]) pts.push(V(-hw - e, y, z), V(hw + e, y, z));
      for (const x of [-hw, hw]) pts.push(V(x, y, -hd - e), V(x, y, hd + e));
    }
    const cl = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(pts), bpDashLine(C.line, 0.4, 0.12, 0.06));
    cl.computeLineDistances();
    g.add(cl);
    const bubble = additive(C.line, 0.7);
    room.extraMats.push(bubble);
    for (const [x, z] of [[-hw, -hd], [hw, -hd], [-hw, hd], [hw, hd]]) {
      const b = new THREE.Mesh(new THREE.RingGeometry(0.085, 0.095, 40), bubble);
      b.rotation.x = -Math.PI / 2; b.position.set(x, FLOOR_Y + 0.006, z);
      g.add(b);
    }
    // room tag: real size of the room as laid out (metres)
    const size = dom("span", "h3-size", `${fmtM(lay.w)} × ${fmtM(lay.d)} m · ${(lay.w * lay.d).toFixed(1)} m²`);
    room.labelEl.append(size);
  }
  _bpSheet(land) {  // the drawing sheet: board, drafting grid, frame, grid references, scale bar
    const C = this.C, M = 2.6, W = land.w + 2 * M, D = land.d + 2 * M;
    const flat = (geo, mat, y) => { const m = new THREE.Mesh(geo, mat); m.rotation.x = -Math.PI / 2; m.position.y = y; return m; };
    const boardMat = bpPatch(new THREE.MeshBasicMaterial({ color: 0x0b3260 }));
    boardMat.userData.own = true;
    const board = new THREE.Mesh(new THREE.BoxGeometry(W + 0.4, 0.3, D + 0.4), boardMat);
    board.position.y = -0.155;
    this.world.add(board, flat(new THREE.PlaneGeometry(W, D), bpGridMat(C.line, 0.34, 0.5, 2.5), 0.002));
    const ink = additive(C.line, 0.85), thin = additive(C.line, 0.55);
    const frame = (w, d, t, mat) => {  // a rectangle drawn with thin quads (GL lines are 1 px)
      this.world.add(flat(new THREE.PlaneGeometry(w + t, t), mat, 0.006).translateY(d / 2), flat(new THREE.PlaneGeometry(w + t, t), mat, 0.006).translateY(-d / 2),
        flat(new THREE.PlaneGeometry(t, d), mat, 0.006).translateX(w / 2), flat(new THREE.PlaneGeometry(t, d), mat, 0.006).translateX(-w / 2));
    };
    const o = 0.35, i = 1.05;  // outer frame inset, inner frame inset: the band between holds references
    frame(W - 2 * o, D - 2 * o, 0.06, ink);
    frame(W - 2 * i, D - 2 * i, 0.018, thin);
    // grid references (columns A, B, C… along x; rows 1, 2, 3… along z), as on a real sheet
    const iw = W - 2 * i, id = D - 2 * i, nx = Math.max(2, Math.round(iw / 3.2)), nz = Math.max(2, Math.round(id / 3.2));
    const band = (o + i) / 2;
    const ref = (text, x, z) => { const l = new CSS2DObject(dom("div", "h3-ref", text)); l.position.set(x, 0.02, z); this.world.add(l); };
    for (let k = 0; k <= nx; k++) {
      const x = -iw / 2 + (k * iw) / nx;
      for (const s of [-1, 1]) this.world.add(flat(new THREE.PlaneGeometry(0.018, i - o), thin, 0.006).translateX(x).translateY(s * (D / 2 - band)));
      if (k < nx) for (const s of [-1, 1]) ref(String.fromCharCode(65 + (k % 26)), x + iw / nx / 2, s * (D / 2 - band));
    }
    for (let k = 0; k <= nz; k++) {
      const z = -id / 2 + (k * id) / nz;
      for (const s of [-1, 1]) this.world.add(flat(new THREE.PlaneGeometry(i - o, 0.018), thin, 0.006).translateX(s * (W / 2 - band)).translateY(-z));
      if (k < nz) for (const s of [-1, 1]) ref(String(k + 1), s * (W / 2 - band), z + id / nz / 2);
    }
    // scale bar 0–5 m (world units are metres), bottom-left inside the frame
    const sx = -W / 2 + i + 0.5, sz = D / 2 - i - 0.55, fill = additive(C.line, 0.75);
    for (let k = 0; k < 5; k++) {
      const seg = flat(new THREE.PlaneGeometry(1, 0.12), k % 2 ? thin : fill, 0.008);
      seg.position.x = sx + k + 0.5; seg.position.z = sz;
      if (k % 2) seg.material = additive(C.line, 0.12);
      this.world.add(seg);
    }
    frame(5, 0.12, 0.012, thin);
    this.world.children.slice(-4).forEach(m => { m.position.x += sx + 2.5; m.position.z += sz; });
    for (const k of [0, 1, 2, 5]) ref(k === 5 ? "5 m" : String(k), sx + k, sz + 0.32);
    this.sheet = { W, D };
  }
  _bpDims(hb) {  // dimension chains outside the house: front (x) and right side (z), plus overall
    if (!hb) return;
    const C = this.C, y = 0.014, V = (x, z) => new THREE.Vector3(x, y, z), pts = [];
    const r2 = (v) => Math.round(v * 100) / 100;
    const xs = new Set(), zs = new Set();
    for (const r of this.rooms.values()) {
      const l = r.lay;
      xs.add(r2(l.x - l.w / 2)); xs.add(r2(l.x + l.w / 2)); zs.add(r2(l.z - l.d / 2)); zs.add(r2(l.z + l.d / 2));
    }
    const X = [...xs].sort((a, b) => a - b), Z = [...zs].sort((a, b) => a - b);
    const label = (text, x, z, cls) => { const l = new CSS2DObject(dom("div", "h3-dim " + cls, text)); l.position.set(x, y, z); this.world.add(l); };
    const tick = (x, z) => pts.push(V(x - 0.11, z + 0.11), V(x + 0.11, z - 0.11));  // 45° architectural tick
    const chain = (vals, at, at2, base, alongX) => {
      const P = (a, b) => (alongX ? V(a, b) : V(b, a));
      const first = vals[0], last = vals[vals.length - 1];
      pts.push(P(first - 0.3, at), P(last + 0.3, at), P(first - 0.3, at2), P(last + 0.3, at2));
      vals.forEach((v, k) => {
        const ext = k === 0 || k === vals.length - 1 ? at2 : at;
        pts.push(P(v, base + 0.15), P(v, ext + 0.15));
        const [tx, tz] = alongX ? [v, at] : [at, v]; tick(tx, tz);
      });
      const [ax, az] = alongX ? [first, at2] : [at2, first], [bx, bz] = alongX ? [last, at2] : [at2, last];
      tick(ax, az); tick(bx, bz);
      for (let k = 0; k + 1 < vals.length; k++) {
        const len = vals[k + 1] - vals[k], m = (vals[k] + vals[k + 1]) / 2;
        if (len >= 0.6) { const [lx, lz] = alongX ? [m, at] : [at, m]; label(fmtM(len), lx, lz, alongX ? "h" : "v"); }
      }
      const m = (first + last) / 2, [lx, lz] = alongX ? [m, at2] : [at2, m];
      label(fmtM(last - first) + " m", lx, lz, (alongX ? "h" : "v") + " total");
    };
    chain(X, hb.max.y + 0.95, hb.max.y + 1.75, hb.max.y, true);
    chain(Z, hb.max.x + 0.95, hb.max.x + 1.75, hb.max.x, false);
    this.world.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(pts), glowLine(C.line, 0.75)));
  }
  _bpPlotter(hb) {  // a plotter head that glides between real device positions, with live coordinates
    this.plotter = null;
    if (!hb || !this.sheet) return;
    const C = this.C, y = 0.03, { W, D } = this.sheet;
    const mk = (a, b) => {
      const l = new THREE.Line(new THREE.BufferGeometry().setFromPoints([a, b]), bpDashLine(C.cyan, 0.45, 0.18, 0.1));
      l.computeLineDistances(); this.world.add(l); return l;
    };
    const lx = mk(new THREE.Vector3(-W / 2 + 0.35, y, 0), new THREE.Vector3(W / 2 - 0.35, y, 0));  // moves along z
    const lz = mk(new THREE.Vector3(0, y, -D / 2 + 0.35), new THREE.Vector3(0, y, D / 2 - 0.35));  // moves along x
    const head = new THREE.Group();
    const flat = (geo, mat) => { const m = new THREE.Mesh(geo, mat); m.rotation.x = -Math.PI / 2; m.position.y = y + 0.002; return m; };
    const hm = additive(C.cyan, 0.95);
    head.add(flat(new THREE.RingGeometry(0.16, 0.175, 48), hm), flat(new THREE.RingGeometry(0.03, 0.045, 24), hm));
    const sq = flat(new THREE.RingGeometry(0.26, 0.272, 4, 1), hm); sq.rotation.z = Math.PI / 4; head.add(sq);
    const lab = dom("div", "h3-coord");
    const lo = new CSS2DObject(lab); lo.position.set(0.32, y, -0.32); head.add(lo);
    this.world.add(head);
    const targets = [];
    for (const d of this.devs.values()) { const p = new THREE.Vector3(); d.group.getWorldPosition(p); targets.push(new THREE.Vector2(p.x, p.z)); }
    for (const r of this.rooms.values()) targets.push(new THREE.Vector2(r.lay.x, r.lay.z));
    if (!targets.length) targets.push(new THREE.Vector2());
    const start = new THREE.Vector2((hb.min.x + hb.max.x) / 2, (hb.min.y + hb.max.y) / 2);
    this.plotter = { lx, lz, head, lab, from: start.clone(), to: start.clone(), at: start.clone(), t0: 0, wait: 0, targets, k: 0, txt: "" };
  }
  _animatePlotter() {
    const P = this.plotter;
    if (!P) return;
    const now = performance.now();
    const k = P.t0 ? clamp((now - P.t0) / 1600, 0, 1) : 1;
    if (k >= 1 && now > P.wait) {  // next target: devices and room centres in a shuffled-but-stable order
      P.from.copy(P.at); P.k = (P.k + 5) % P.targets.length; P.to.copy(P.targets[P.k]);
      P.t0 = now; P.wait = now + 1600 + 1900;
    }
    const e = k < 0.5 ? 4 * k ** 3 : 1 - (-2 * k + 2) ** 3 / 2;
    P.at.lerpVectors(P.from, P.to, e);
    P.lx.position.z = P.at.y; P.lz.position.x = P.at.x;
    P.head.position.set(P.at.x, 0, P.at.y);
    const txt = `X ${P.at.x >= 0 ? "+" : "−"}${fmtM(Math.abs(P.at.x))}   Z ${P.at.y >= 0 ? "+" : "−"}${fmtM(Math.abs(P.at.y))}`;
    if (txt !== P.txt) { P.txt = txt; P.lab.textContent = txt; }
  }
  _bpStartReveal() {  // the drawing plots itself outwards from the house centre (wall clock, ~3.2 s)
    const hb = this.houseBox, { W, D } = this.sheet || { W: 20, D: 20 };
    BPU.center.value.set(hb ? (hb.min.x + hb.max.x) / 2 : 0, hb ? (hb.min.y + hb.max.y) / 2 : 0);
    this.revealMax = Math.hypot(W, D) / 2 + Math.abs(BPU.center.value.x) + Math.abs(BPU.center.value.y) + (this.wallH + 6 + (this.topBase || 0)) * 0.8;
    BPU.reveal.value = 0;
    this.revealAt = performance.now();
    this.root.classList.add("bp-drawing");
  }
  _bpAnimateReveal() {
    if (!this.revealAt) return;
    const k = (performance.now() - this.revealAt) / 3200;
    if (k >= 1) { BPU.reveal.value = 1e4; this.revealAt = 0; this.root.classList.remove("bp-drawing"); return; }
    BPU.reveal.value = (1 - (1 - k) ** 2.2) * this.revealMax;
  }
  _applyBlueprint() {  // blueprint paper: flat blue backdrop, no sun, almost no bloom (crisp ink)
    for (const o of [this.sky, this.moon, this.clouds]) o.visible = false;
    const u = this.nightMat.uniforms;
    u.opacity.value = 1;
    u.top.value.setHex(0x082a52); u.bottom.value.setHex(0x0f3d72);
    u.horizon.value.setHex(0x0e3a6c); u.deep.value.setHex(0x061f40);
    this.starMat.opacity = 0;
    this.key.intensity = 0; this.key.castShadow = false;
    this.hemi.intensity = 0.5;
    this.scene.environment = null; this.scene.environmentIntensity = 0;
    this.scene.fog.color.setHex(0x0c3666); this.scene.fog.near = 55; this.scene.fog.far = 200;
    this.renderer.toneMappingExposure = 1.0;
    if (this.bloom) { this.bloom.threshold = 1.1; this.bloom.strength = 0.28; this.bloom.radius = 0.3; }  // pen tip + lit devices only
    if (this.outline) { this.outline.visibleEdgeColor.setHex(0xffffff); this.outline.hiddenEdgeColor.setHex(0x5b84bd); }
    this.root.classList.add("night");
    this.env = { night: 1, deg: -30 };
    this.dirty = true;
  }
  _applyPlanVis() { this._applyVis(); }
  _planView(on) {  // top-down plan (looking straight down) or back to the perspective view
    this.plan = on;
    this._applyPlanVis();
    if (!on) { this._frame(); this._renderBar(); return; }
    const hb = this.houseBox, land = this.L.land;
    // frame the house plus its dimension chains (front and right side) and leave room for the
    // title block in the bottom-right corner
    const x0 = hb ? hb.min.x - 0.8 : -land.w / 2, x1 = hb ? hb.max.x + 2.6 : land.w / 2;
    const z0 = hb ? hb.min.y - 0.8 : -land.d / 2, z1 = (hb ? hb.max.y + 2.3 : land.d / 2) + (hb ? (hb.max.y - hb.min.y) * 0.12 : 0);
    // arranging: the panel covers ~320 px on the left, frame the plan in the remaining width
    const cover = this.edit && this._w > 520 ? 320 / this._w : 0, aspect = Math.max(0.3, this.camera.aspect);
    const half = Math.max((z1 - z0) / 2, (x1 - x0) / 2 / (aspect * (1 - cover)));
    const dist = half / Math.tan((this.camera.fov / 2) * D2R) * 1.08;
    const visW = 2 * dist * Math.tan((this.camera.fov / 2) * D2R) * aspect;
    const target = new THREE.Vector3((x0 + x1) / 2 - (visW * cover) / 2, this._base(this._fsel() === "all" ? 0 : this._fsel()), (z0 + z1) / 2);
    this._flyTo(target.clone().add(new THREE.Vector3(0, dist, 0.01)), target);
    this.tween.dur = 1.3;
    this._sfx("zoom");
    this._renderBar();
  }
  _renderTitle() {  // title block: only real data (date, counts, bridge state)
    if (!this.titleEl || !this.ov) return;
    const ov = this.ov, online = ov.nodes.filter(n => n.status === "online").length;
    const bridgeOk = (ov.bridges || []).some(x => x.connected);
    let date = "";
    try { date = new Intl.DateTimeFormat("vi-VN", { timeZone: TZ, day: "2-digit", month: "2-digit", year: "numeric" }).format(new Date()); } catch (e) { date = new Date().toLocaleDateString(); }
    const T = this.titleCells;
    T.date.textContent = date;
    T.rooms.textContent = String(ov.nodes.length);
    T.devs.textContent = String(ov.entities.length);
    T.nodes.textContent = `${online}/${ov.nodes.length}`;
    T.bridge.textContent = bridgeOk ? "ONLINE" : "MẤT KẾT NỐI";
    T.bridge.className = bridgeOk ? "ok" : "bad";
  }
  _buildScanner(hb) {  // horizontal laser sheet sweeping up and down through the house
    if (!hb) { this.scanner = null; return; }
    const w = hb.max.x - hb.min.x + 0.8, d = hb.max.y - hb.min.y + 0.8;
    const g = new THREE.Group();
    g.position.set((hb.min.x + hb.max.x) / 2, FLOOR_Y, (hb.min.y + hb.max.y) / 2);
    const sheet = new THREE.Mesh(new THREE.PlaneGeometry(w, d), additive(this.C.cyan, 0.035));
    sheet.rotation.x = -Math.PI / 2;
    const pts = [[-w / 2, -d / 2], [w / 2, -d / 2], [w / 2, d / 2], [-w / 2, d / 2]].map(([x, z]) => new THREE.Vector3(x, 0, z));
    const edge = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts), glowLine(0x9fe6ff, 0.7));
    g.add(sheet, edge);
    this.world.add(g);
    this.scanner = g;
  }
  _buildReticle(color, beamOp = 0.35) {  // hover / selection marker: rings, ticks, rotating dashes and a light column
    const g = new THREE.Group();
    g.visible = false;
    const flat = (geo, mat) => { const m = new THREE.Mesh(geo, mat); m.rotation.x = -Math.PI / 2; return m; };
    const mats = [];
    const A = (op) => { const m = additive(color, op); mats.push(m); return m; };
    const ring = new THREE.Group();
    ring.add(flat(new THREE.RingGeometry(0.5, 0.52, 64), A(0.95)), flat(new THREE.RingGeometry(0.4, 0.405, 64), A(0.45)));
    for (let i = 0; i < 4; i++) {
      const t = flat(new THREE.PlaneGeometry(0.03, 0.12), A(0.9));
      const a = (i * Math.PI) / 2;
      t.position.set(Math.sin(a) * 0.6, 0, Math.cos(a) * 0.6); t.rotation.z = -a;
      ring.add(t);
    }
    const dash = new THREE.Group();
    for (let i = 0; i < 6; i++) dash.add(flat(new THREE.RingGeometry(0.66, 0.69, 10, 1, i * Math.PI / 3, Math.PI / 6), A(0.85)));
    const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 1, true), beamMat(color, beamOp));
    mats.push(beam.material);
    beam.position.y = 0.5;
    g.add(ring, dash, beam);
    g.userData = { dash, beam, mats, t: 0, beamOp };
    this.scene.add(g);
    return g;
  }
  _placeReticle(r, dev) {
    if (!dev) { r.visible = false; r.userData.dev = null; return; }
    if (r.userData.dev !== dev) { r.userData.t = 0; r.userData.dev = dev; }
    const rad = DEV_RADIUS[dev.cat] || 0.4, wall = MOUNT[dev.cat] === "wall";
    const p = new THREE.Vector3();
    dev.group.getWorldPosition(p);
    r.quaternion.identity();
    if (wall) {  // stand the rings up on the wall: their normal (+Y) points the way the device faces
      p.y += Math.max(0.3, dev.labelY - 0.22);  // p.y = storey base + FLOOR_Y
      const ry = dev.group.rotation.y;
      r.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(Math.sin(ry), 0, Math.cos(ry)));
      p.add(new THREE.Vector3(Math.sin(ry), 0, Math.cos(ry)).multiplyScalar(0.06));
    } else if (MOUNT[dev.cat] === "ceil" && !this._cutNow()) p.y += this.wallH - 0.95;  // just under a pendant / ceiling fan
    else p.y += 0.02;
    r.position.copy(p);
    r.userData.base = rad / 0.5;
    r.userData.beam.visible = !wall && !(MOUNT[dev.cat] === "ceil" && !this._cutNow());
    r.userData.beam.scale.y = MOUNT[dev.cat] === "ceil" && !this._cutNow() ? this.wallH : Math.max(0.8, dev.labelY);
    r.visible = true;
  }
  _cutNow() { return this._wallMode() === "cut"; }
  _animateReticle(r, dt) {
    if (!r || !r.visible) return;
    const u = r.userData;
    u.t = Math.min(1, u.t + dt / 0.28);
    const e = 1 - Math.pow(1 - u.t, 3);
    const s = u.base * (1.6 - 0.6 * e);
    r.scale.set(s, u.beam.visible ? 1 : s, s);  // floor reticle: beam height is set separately
    u.dash.rotation.y += dt * 1.4;
    u.mats.forEach(m => { if (m.uniforms) m.uniforms.opacity.value = u.beamOp * e; else m.opacity = (m.userData.op ??= m.opacity) * e; });
  }
  _pedestal(g) {  // glowing ring platform under a standing device
    const ped = new THREE.Group();
    ped.position.y = 0.012;
    const flat = (geo, mat) => { const m = new THREE.Mesh(geo, mat); m.rotation.x = -Math.PI / 2; return m; };
    const disc = flat(new THREE.CircleGeometry(0.42, 48), additive(this.C.cyan, 0.1));
    const ring = flat(new THREE.RingGeometry(0.4, 0.435, 64), additive(this.C.cyan, 0.6));
    const inner = flat(new THREE.RingGeometry(0.27, 0.28, 48), additive(this.C.cyan, 0.5));
    const arcs = new THREE.Group();
    for (let i = 0; i < 3; i++) arcs.add(flat(new THREE.RingGeometry(0.47, 0.49, 24, 1, i * 2.094, 1.1), additive(this.C.cyan, 0.75)));
    ped.add(disc, ring, inner, arcs);
    if (BP) ped.add(flat(new THREE.PlaneGeometry(1.15, 0.007), ring.material), flat(new THREE.PlaneGeometry(0.007, 1.15), ring.material));  // centre mark
    g.add(ped);
    const mats = [disc.material, ring.material, inner.material, ...arcs.children.map(a => a.material)];
    return { arcs, disc: disc.material, ph: Math.random() * 6.28,
      setColor(c, active) { mats.forEach(m => m.color.setHex(c)); disc.material.opacity = active ? 0.22 : 0.08; } };
  }
  _buildPlatform(land) {
    const R = Math.hypot(land.w, land.d) * 0.52;
    const flat = (geo, mat, y) => { const m = new THREE.Mesh(geo, mat); m.rotation.x = -Math.PI / 2; m.position.y = y; return m; };
    const base = new THREE.Mesh(new THREE.CylinderGeometry(R, R * 1.025, 0.5, 128, 1), std(0x030b18, { roughness: 0.35, metalness: 0.7 }));
    base.position.y = -0.26;
    this.world.add(base, flat(new THREE.CircleGeometry(R, 128), holoGridMat(this.C.cyan, 0.2, R), 0.003));
    for (const [r0, r1, op] of [[R - 0.06, R, 1], [R * 0.965 - 0.025, R * 0.965, 0.45], [R * 0.6 - 0.02, R * 0.6, 0.22]])
      this.world.add(flat(new THREE.RingGeometry(r0, r1, 192), additive(this.C.cyan, op), 0.008));
    const pts = [[-land.w / 2, -land.d / 2], [land.w / 2, -land.d / 2], [land.w / 2, land.d / 2], [-land.w / 2, land.d / 2]]
      .map(([x, z]) => new THREE.Vector3(x, 0.012, z));
    this.world.add(new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts), glowLine(this.C.cyan, 0.55)));
    // HUD around the rim: tick marks + two counter-rotating sets of arc segments
    this.hud = new THREE.Group();
    const ticks = new THREE.InstancedMesh(new THREE.PlaneGeometry(0.05, 0.45), additive(this.C.cyan, 0.55), 160);
    const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler();
    for (let i = 0; i < 160; i++) {
      const a = (i / 160) * Math.PI * 2, r = R * 1.06 + (i % 10 === 0 ? 0.15 : 0);
      q.setFromEuler(e.set(-Math.PI / 2, 0, -a));
      ticks.setMatrixAt(i, m4.compose(new THREE.Vector3(Math.cos(a) * r, 0.01, Math.sin(a) * r), q, new THREE.Vector3(1, i % 10 === 0 ? 1.8 : 1, 1)));
    }
    this.hudA = new THREE.Group(); this.hudB = new THREE.Group();
    for (let i = 0; i < 4; i++) this.hudA.add(flat(new THREE.RingGeometry(R * 1.12, R * 1.135, 64, 1, i * Math.PI / 2, 1.0), additive(this.C.cyan, 0.85), 0.01));
    for (let i = 0; i < 24; i++) this.hudB.add(flat(new THREE.RingGeometry(R * 1.17, R * 1.18, 8, 1, i * Math.PI / 12, 0.14), additive(this.C.cyan, 0.6), 0.01));
    this.hud.add(ticks, this.hudA, this.hudB);
    this.world.add(this.hud);
    // light curtain rising from the rim
    const curtain = new THREE.ShaderMaterial({
      uniforms: { color: { value: new THREE.Color(this.C.cyan) } },
      vertexShader: "varying float vY; void main(){ vY = uv.y; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
      fragmentShader: "uniform vec3 color; varying float vY; void main(){ float a = pow(clamp(1.0 - vY, 0.0, 1.0), 3.0) * 0.2; gl_FragColor = vec4(color, a);\n" + HOLO_END,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide });
    curtain.userData.own = true;
    const wall = new THREE.Mesh(new THREE.CylinderGeometry(R, R, 1.6, 128, 1, true), curtain);
    wall.position.y = 0.8;
    this.world.add(wall);
    // drifting motes
    const N = 600, R3 = rng(808), pos = new Float32Array(N * 3);
    this.motes = [];
    for (let i = 0; i < N; i++) {
      const a = R3() * Math.PI * 2, r = Math.sqrt(R3()) * R * 0.97;
      pos.set([Math.cos(a) * r, R3() * 6, Math.sin(a) * r], i * 3);
      this.motes.push(0.15 + R3() * 0.35);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    const pm = new THREE.PointsMaterial({ color: this.C.cyan, size: 0.06, transparent: true, opacity: 0.75,
      blending: THREE.AdditiveBlending, depthWrite: false });
    pm.userData.own = true;
    this.moteObj = new THREE.Points(g, pm);
    this.world.add(this.moteObj);
  }
  _animateHolo(dt) {
    this.holoTime.value = this.time;
    if (this.hudA) { this.hudA.rotation.y = this.time * 0.05; this.hudB.rotation.y = -this.time * 0.025; }
    if (this.moteObj) {
      const p = this.moteObj.geometry.attributes.position;
      for (let i = 0; i < this.motes.length; i++) {
        let y = p.getY(i) + this.motes[i] * dt;
        if (y > 6) y -= 6;
        p.setY(i, y);
      }
      p.needsUpdate = true;
    }
    const t = this.time;
    for (const d of this.devs.values()) {
      if (!d.ped) continue;
      d.ped.arcs.rotation.y += dt * (d.active ? 1.6 : 0.4);
      if (d.ctrl && !(d.st && d.st.unknown)) d.ped.disc.opacity = (d.active ? 0.22 : 0.08) + 0.08 * (0.5 + 0.5 * Math.sin(t * 2.2 + d.ped.ph));
    }
    for (const r of this.rooms.values()) if (r.hubSpin) r.hubSpin.rotation.z = t * 0.8;
    for (const s of this.sway) { s.o.rotation.z = Math.sin(t * 0.9 + s.ph) * s.a; s.o.rotation.x = Math.sin(t * 0.7 + s.ph * 1.3) * s.a * 0.6; }  // garden trees
    if (this.scanner) this.scanner.position.y = FLOOR_Y + (0.5 - 0.5 * Math.cos(t * 0.55)) * (this.wallH + 0.25 + (this.topBase || 0));
    if (BP) {
      this._animatePlotter(); this._bpAnimateReveal();
      // orbiting away from the top-down view leaves plan mode (the gateway core comes back)
      if (this.plan && !this.tween && this.controls.getPolarAngle() > 0.4) { this.plan = false; this._applyPlanVis(); this._renderBar(); }
    }
    this._animateReticle(this.retHover, dt);
    this._animateReticle(this.retSel, dt);
    if (this.spot) for (const m of this.spot.marks) this._animateReticle(m.ret, dt);
    this._animateGateway(dt);
    this._positionHx();
  }

  // ---------------------------------------------------------------- hologram decor (violet, purely decorative)
  _holoDecor(g, name, fw, fd) {
    const D = this.C.decor, D2 = this.C.decor2;
    const box = (w, h, d, x, y, z, mat) => { const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat); m.position.set(x, y, z); g.add(m); return m; };
    const under = (w, d) => {  // neon underglow: bright outline + soft pool
      const pts = [[-w / 2, -d / 2], [w / 2, -d / 2], [w / 2, d / 2], [-w / 2, d / 2]].map(([x, z]) => new THREE.Vector3(x, 0.025, z));
      g.add(new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts), glowLine(D, 0.95)));
      const pool = new THREE.Mesh(new THREE.PlaneGeometry(w + 0.5, d + 0.5),
        new THREE.MeshBasicMaterial({ map: glowTex(), color: D, transparent: true, opacity: 0.35, blending: THREE.AdditiveBlending, depthWrite: false }));
      pool.material.userData.own = true;
      pool.rotation.x = -Math.PI / 2; pool.position.y = 0.012;
      g.add(pool);
    };
    const bar = (len, x, y, z, vertical) => box(vertical ? 0.02 : len, vertical ? len : 0.02, 0.02, x, y, z, additive(D, 0.9));
    const projector = (y, s = 1) => {  // holographic globe hovering over a table, fed by a light cone
      const p = new THREE.Group(); p.position.y = y; p.scale.setScalar(s);
      const flat = (geo, mat) => { const m = new THREE.Mesh(geo, mat); m.rotation.x = -Math.PI / 2; return m; };
      p.add(flat(new THREE.RingGeometry(0.1, 0.12, 32), additive(D2, 0.9)));
      const cone = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.05, 0.3, 32, 1, true), beamMat(D2, 0.25, true, 1.5));
      cone.position.y = 0.17;
      const globe = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.IcosahedronGeometry(0.15, 1)), glowLine(D2, 0.85));
      globe.position.y = 0.48;
      const orbit = new THREE.Mesh(new THREE.TorusGeometry(0.23, 0.004, 6, 64), additive(D, 0.8));
      orbit.position.y = 0.48; orbit.rotation.x = 1.2;
      p.add(cone, globe, orbit);
      g.add(p);
      this.decorAnim.push({ o: globe, spin: 0.6 }, { o: orbit, spinZ: 0.9 });
    };
    const screen = (w, h, x, y, z, tilt) => {  // floating display (abstract scanlines, no fake data)
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), holoMat(D2, 0.55, this.holoTime, 1.2, 1));
      m.position.set(x, y, z); m.rotation.x = -tilt;
      const pts = [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]].map(([a, b]) => new THREE.Vector3(a, b, 0.002));
      m.add(new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts), glowLine(D2, 0.9)));
      for (let i = 0; i < 4; i++) {
        const l = new THREE.Mesh(new THREE.PlaneGeometry(w * (0.3 + 0.5 * ((i * 37) % 10) / 10), 0.012), additive(D, 0.8));
        l.position.set(-w / 2 + 0.03 + l.geometry.parameters.width / 2, h / 2 - 0.05 - i * 0.045, 0.003);
        m.add(l);
      }
      g.add(m);
      this.decorAnim.push({ o: m, bob: 0.02, y0: y, ph: x * 3 });
    };
    const leds = (w, h, shelves, d) => {  // server-rack style blinking LEDs on the shelves
      const mats = [0, 1, 2].map(i => { const m = additive(i === 1 ? this.C.ok : D2, 0.9); this.blink.push({ m, ph: i * 2.1, sp: 2 + i * 1.3 }); return m; });
      const R = rng(Math.round(w * 100 + h * 10));
      for (let s = 0; s < shelves; s++)
        for (let k = 0; k < 6; k++) box(0.018, 0.018, 0.01, -w / 2 + 0.08 + k * (w - 0.16) / 5, 0.06 + (s * (h - 0.04)) / shelves, d / 2 - 0.01, mats[Math.floor(R() * 3)]);
    };
    switch (name) {
      case "bed": under(fw, fd); bar(fw * 0.9, 0, 0.88, -fd / 2 + 0.09); break;
      case "sofa": case "armchair": under(fw, fd); bar(fw * 0.8, 0, 0.78, -fd / 2 + 0.05); break;
      case "coffeeTable": projector(0.43); under(fw, fd); break;
      case "sideTable": projector(0.58, 0.6); break;
      case "diningSet": projector(0.78, 1.1); under(1.3, 0.8); break;
      case "diningSmall": projector(0.78, 0.8); break;
      case "desk": screen(0.46, 0.27, -0.42, 1.12, -0.12, 0.25); screen(0.5, 0.3, 0, 1.2, -0.2, 0.15); screen(0.46, 0.27, 0.42, 1.12, -0.12, 0.25); break;
      case "bookshelf": leds(fw, this._cutNow() ? 0.95 : 1.8, this._cutNow() ? 3 : 5, fd); bar(this._cutNow() ? 0.95 : 1.8, -fw / 2, (this._cutNow() ? 0.95 : 1.8) / 2, fd / 2, true); bar(this._cutNow() ? 0.95 : 1.8, fw / 2, (this._cutNow() ? 0.95 : 1.8) / 2, fd / 2, true); break;
      case "sideboard": under(fw, fd); bar(fw, 0, 0.84, fd / 2); break;
      case "counter": under(fw, fd); screen(0.8, 0.36, 0, 1.38, -0.22, 0.1); break;
      case "fridge": case "wardrobe": bar(1.7, -fw / 2 + 0.03, 0.95, fd / 2 + 0.01, true); bar(1.7, fw / 2 - 0.03, 0.95, fd / 2 + 0.01, true); break;
      case "bathtub": {
        const w = new THREE.Mesh(new THREE.PlaneGeometry(fw - 0.2, fd - 0.2), holoMat(D2, 0.6, this.holoTime, 0.6, 1));
        w.rotation.x = -Math.PI / 2; w.position.y = 0.54; g.add(w); under(fw, fd); break;
      }
      case "vanity": screen(0.62, 0.7, 0, 1.4, -0.22, 0); break;
      case "nightstand": bar(0.4, 0, 0.51, 0.2); break;
      default: under(fw, fd); break;
    }
  }

  // ---------------------------------------------------------------- gateway "command core" + data packets
  _buildGateway(hb) {
    const cx = hb ? (hb.min.x + hb.max.x) / 2 : 0, cz = hb ? (hb.min.y + hb.max.y) / 2 : 0;
    const gy = FLOOR_Y + (this.topBase || 0) + this.wallH + (BP ? 3.6 : this._cutNow() ? 5.6 : 4.6);  // above the top storey
    const g = new THREE.Group();
    g.position.set(cx, gy, cz);
    const C = this.C.line, mats = [];
    const A = (c, op) => { const m = additive(c, op); mats.push(m); return m; };
    const L = (c, op) => { const m = glowLine(c, op); mats.push(m); return m; };
    const inner = new THREE.Mesh(new THREE.SphereGeometry(0.26, 32, 16), A(0xbff3ff, 0.95));
    const glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex(), color: C, transparent: true, opacity: 0.9,
      blending: THREE.AdditiveBlending, depthWrite: false }));
    glow.material.userData.own = true; mats.push(glow.material);
    glow.scale.setScalar(2.4);
    if (BP) glow.material.opacity = 0.3;  // ink drawing: a faint halo, not a light source
    const shell = new THREE.Mesh(new THREE.IcosahedronGeometry(0.55, 1), holoMat(C, 0.35, this.holoTime, 1.6, 1));
    mats.push(shell.material);
    const ico1 = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.IcosahedronGeometry(0.56, 1)), L(C, 0.95));
    const ico2 = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.IcosahedronGeometry(0.9, 0)), L(C, 0.5));
    const rings = [0, 1, 2].map(i => {
      const r = new THREE.Mesh(new THREE.TorusGeometry(1.15 + i * 0.2, 0.012, 6, 128), A(C, 0.85 - i * 0.15));
      r.rotation.set(0.4 + i * 0.9, i * 0.7, 0);
      return r;
    });
    const sats = [0, 1, 2, 3, 4].map(i => {
      const s = new THREE.Mesh(new THREE.OctahedronGeometry(0.06), A(i % 2 ? this.C.decor2 : C, 0.95));
      s.userData = { r: 1.25 + (i % 3) * 0.25, sp: 0.6 + i * 0.17, ph: i * 1.3, tilt: 0.3 + i * 0.35 };
      return s;
    });
    // halo platform under the core
    const flat = (geo, mat, y) => { const m = new THREE.Mesh(geo, mat); m.rotation.x = -Math.PI / 2; m.position.y = y; return m; };
    const halo = new THREE.Group();
    halo.add(flat(new THREE.RingGeometry(1.45, 1.49, 96), A(C, 0.8), -1.0), flat(new THREE.RingGeometry(1.1, 1.11, 96), A(C, 0.45), -1.0));
    for (let i = 0; i < 8; i++) halo.add(flat(new THREE.RingGeometry(1.58, 1.63, 12, 1, i * Math.PI / 4, Math.PI / 7), A(C, 0.8), -1.0));
    // projector cone down onto the house (bright at the core, fading towards the roof)
    const span = hb ? Math.max(hb.max.x - hb.min.x, hb.max.y - hb.min.y) * 0.62 : 3;
    const coneH = gy - FLOOR_Y - this.wallH - 0.2;
    const cone = new THREE.Mesh(new THREE.CylinderGeometry(0.6, span, coneH, 64, 1, true), beamMat(C, 0.12, true, 2.0));
    cone.position.y = -coneH / 2 - 0.5;
    mats.push(cone.material);
    const core = new THREE.Group();  // everything but the projector cone is scaled up
    core.scale.setScalar(1.7);
    core.add(glow, inner, shell, ico1, ico2, ...rings, ...sats, halo);
    g.add(core, cone);
    // label with real status
    const lab = dom("div", "h3-gw");
    const t1 = dom("b", "", "GATEWAY"), t2 = dom("span", "");
    lab.append(t1, t2);
    const lobj = new CSS2DObject(lab);
    lobj.position.set(0, 3.0, 0);
    g.add(lobj);
    this.world.add(g);
    this.gw = { g, inner, glow, shell, ico1, ico2, rings, sats, halo, mats, lab, sub: t2, core: g.position.clone(), pulse: 0, links: [] };
    // command links: gateway -> every room hub (pulses travel downwards)
    for (const room of this.rooms.values()) {
      const hub = room.group.position.clone().add(new THREE.Vector3(0, FLOOR_Y + 0.02, 0));
      const a = this.gw.core.clone().add(new THREE.Vector3(0, -0.6, 0));
      const mid = a.clone().lerp(hub, 0.5); mid.y = a.y - 0.4;
      const pts = new THREE.QuadraticBezierCurve3(a, mid, hub).getPoints(40);
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      geo.setAttribute("u", new THREE.Float32BufferAttribute(pts.map((_, k) => k / 40), 1));
      room.gwLink = linkMat(C, this.holoTime, Math.random());
      room.gwLink.uniforms.base.value = 0.12;
      const link = new THREE.Line(geo, room.gwLink);
      link.userData.room = room;
      this.world.add(link); this.gw.links.push(link);
      room.hubWorld = hub;
    }
    if (this.plan) this._applyPlanVis();
  }
  _clearPackets() {
    for (const p of this.packets || []) p.sprites.forEach(s => { this.scene.remove(s); s.material.dispose(); });
    for (const w of this.waves || []) { this.scene.remove(w.m); w.m.geometry.dispose(); w.m.material.dispose(); }
    this.packets = []; this.waves = [];
  }
  _spawnPacket(pts, color, size, speed, onArrive) {
    if (!this.holo || this.packets.length > 60) return;
    const curve = new THREE.CatmullRomCurve3(pts, false, "centripetal");
    const sprites = [1, 0.65, 0.42, 0.26].map((k, i) => {
      const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex(), color, transparent: true, opacity: k,
        blending: THREE.AdditiveBlending, depthWrite: false }));
      s.scale.setScalar(size * (i ? k : 1.25));
      s.visible = false;
      this.scene.add(s);
      return s;
    });
    this.packets.push({ curve, len: curve.getLength(), t: 0, speed, sprites, onArrive });
  }
  _spawnWave(pos, color, wall) {
    const m = new THREE.Mesh(new THREE.RingGeometry(0.85, 1, 64), additive(color, 0.9));
    m.position.copy(pos);
    if (!wall) m.rotation.x = -Math.PI / 2;
    this.scene.add(m);
    this.waves.push({ m, t: 0 });
  }
  _devFloor(dev) {
    const p = new THREE.Vector3();
    dev.group.getWorldPosition(p);
    p.y += 0.05;  // p.y = storey base + FLOOR_Y
    return p;
  }
  _commandPacket(dev, ok) {  // core -> above the room hub -> hub -> device
    if (!this.gw || !dev.room.hubWorld) return;
    const hub = dev.room.hubWorld, core = this.gw.core.clone().add(new THREE.Vector3(0, -0.5, 0));
    const devF = this._devFloor(dev), anchor = this._devAnchor(dev);
    const mid = hub.clone().lerp(devF, 0.5); mid.y = hub.y + 0.28;
    this._spawnPacket([core, hub.clone().add(new THREE.Vector3(0, 1.4, 0)), hub.clone().add(new THREE.Vector3(0, 0.08, 0)), mid, anchor],
      this.C.cmd, 0.55, 7, () => {
        this._spawnWave(MOUNT[dev.cat] === "wall" ? anchor : devF, ok === false ? this.C.offline : this.C.cmd, false);
        if (ok === false) this._sfx("error");
      });
  }
  _ackPacket(dev) {  // CMD_RESULT travelling back up to the core
    if (!this.gw || !dev.room.hubWorld) return;
    const hub = dev.room.hubWorld, core = this.gw.core.clone().add(new THREE.Vector3(0, -0.5, 0));
    this._spawnPacket([this._devAnchor(dev), hub.clone().add(new THREE.Vector3(0, 0.1, 0)), hub.clone().add(new THREE.Vector3(0, 1.4, 0)), core],
      this.C.ok, 0.32, 8, () => { if (this.gw) this.gw.pulse = Math.min(1, this.gw.pulse + 0.4); });
  }
  // --- called by app.js with real WebSocket events
  onTelemetry(nodeId) {  // a node's DATA frame was stored: a small packet flies up to the core
    if (!this.holo || !this.gw || !this.root.isConnected) return;
    const room = [...this.rooms.values()].find(r => r.node.id === nodeId);
    if (!room || !room.hubWorld) return;
    const now = performance.now();
    if (now - (room.lastTele || 0) < 900) return;
    room.lastTele = now;
    const hub = room.hubWorld, core = this.gw.core.clone().add(new THREE.Vector3(0, -0.5, 0));
    const mid = hub.clone().lerp(core, 0.5); mid.y = core.y - 0.4;
    this._spawnPacket([hub.clone().add(new THREE.Vector3(0, 0.05, 0)), hub.clone().add(new THREE.Vector3(0, 1.0, 0)), mid, core],
      this.C.cyan, 0.26, 5.5, () => { if (this.gw) this.gw.pulse = Math.min(1, this.gw.pulse + 0.25); });
  }
  onCommandResult(entityId, ok, source) {  // any source (UI, Violet, MQTT): show the round trip
    if (!this.holo || !this.root.isConnected) return;
    const dev = this.devs.get(entityId);
    if (!dev) return;
    const mine = performance.now() - (dev.sentAt || 0) < 4000;  // our own command already flew down
    if (!mine) this._commandPacket(dev, ok);
    else if (!ok) this._spawnWave(this._devFloor(dev), this.C.offline, false);
    if (ok) this._ackPacket(dev);
  }
  _animateGateway(dt) {
    const G = this.gw;
    if (!G) return;
    const t = this.time;
    G.pulse = Math.max(0, G.pulse - dt * 1.5);
    G.ico1.rotation.set(t * 0.3, t * 0.45, 0);
    G.ico2.rotation.set(-t * 0.2, -t * 0.25, t * 0.1);
    G.shell.rotation.copy(G.ico1.rotation);
    G.rings.forEach((r, i) => { r.rotation.y += dt * (0.5 + i * 0.3) * (i % 2 ? -1 : 1); r.rotation.z += dt * 0.2 * (i + 1); });
    G.sats.forEach(s => {
      const u = s.userData, a = t * u.sp + u.ph;
      s.position.set(Math.cos(a) * u.r, Math.sin(a) * u.r * Math.sin(u.tilt), Math.sin(a) * u.r * Math.cos(u.tilt));
      s.rotation.y = a * 2;
    });
    G.halo.rotation.y = -t * 0.15;
    const k = 1 + G.pulse * 0.35 + 0.05 * Math.sin(t * 3);
    G.inner.scale.setScalar(k);
    G.glow.scale.setScalar(2.4 * (1 + G.pulse * 0.4));
    const now = performance.now(), rdt = Math.min(1, (now - (this._pktAt || now)) / 1000);  // wall clock
    this._pktAt = now;
    for (const p of this.packets) {
      p.t += (p.speed * rdt) / p.len;
      p.sprites.forEach((s, i) => {
        const tt = p.t - i * 0.022;
        s.visible = tt > 0 && tt <= 1;
        if (s.visible) s.position.copy(p.curve.getPointAt(Math.min(1, tt)));
      });
    }
    this.packets = this.packets.filter(p => {
      if (p.t - 3 * 0.022 < 1) return true;
      p.sprites.forEach(s => { this.scene.remove(s); s.material.dispose(); });
      if (p.onArrive) p.onArrive();
      return false;
    });
    this.waves = this.waves.filter(w => {
      w.t += rdt / 0.8;
      w.m.scale.setScalar(0.15 + w.t * 0.75);
      w.m.material.opacity = 0.9 * (1 - w.t);
      if (w.t < 1) return true;
      this.scene.remove(w.m); w.m.geometry.dispose(); w.m.material.dispose();
      return false;
    });
    for (const a of this.decorAnim) {
      if (a.spin) a.o.rotation.y += dt * a.spin;
      if (a.spinZ) a.o.rotation.z += dt * a.spinZ;
      if (a.bob) a.o.position.y = a.y0 + Math.sin(t * 1.4 + a.ph) * a.bob;
    }
    for (const b of this.blink) b.m.opacity = 0.25 + 0.75 * (Math.sin(t * b.sp + b.ph) > 0.2 ? 1 : 0.15);
  }

  _addDevice(room, ent, x, z, rotY, ctx) {
    const cat = category(ent);
    const dev = { ent, cat, room, labelY: 1 };
    const model = (ctx.garden && cat === "pump" ? makeSprinkler : BUILDERS[cat])(dev, ctx);  // garden pump = sprinkler
    dev.model = model;
    dev.group = model.group;
    if (ctx.garden && MOUNT[cat] === "wall") {  // no walls outdoors: mount it on a short post
      const h = Math.max(0.3, dev.labelY - 0.12);
      const post = mesh(new THREE.BoxGeometry(0.07, h, 0.07), std(0x6b5444, { roughness: 0.8 }));
      post.position.set(0, h / 2, -0.04);
      dev.group.add(post);
    }
    dev.group.position.set(x, FLOOR_Y, z);
    dev.group.rotation.y = rotY;
    room.group.add(dev.group);
    dev.group.traverse(o => { if (o.isMesh && !o.material.transparent) { o.userData.dev = dev; this.pickDevs.push(o); } });
    if (this.holo) {
      dev.holo = this._holoize(dev.group, { color: this.C.cyan, opacity: 0.85, edges: 0.85, scan: 1 });
      if (MOUNT[dev.cat] !== "wall" && !(MOUNT[dev.cat] === "ceil" && !ctx.cut)) dev.ped = this._pedestal(dev.group);
      if (BP && dev.sprayR) {  // drawing annotation (constant, not a state): the sprinkler's throw radius
        const pts = Array.from({ length: 97 }, (_, i) => { const a = (i / 96) * Math.PI * 2; return new THREE.Vector3(Math.cos(a) * dev.sprayR, 0.025, Math.sin(a) * dev.sprayR); });
        const ring = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts), bpDashLine(this.C.line, 0.45, 0.14, 0.09));
        ring.computeLineDistances();
        dev.group.add(ring);
      }
    }
    const chip = dom("div", "h3-chip");
    const cn = dom("span", "h3-chip-name", ent.name), cv = dom("b", "", "");
    chip.append(cv, cn);
    dev.chip = chip; dev.chipVal = cv;
    dev.label = new CSS2DObject(chip);
    dev.label.position.set(0, dev.labelY + 0.1, 0);
    dev.group.add(dev.label);
    room.devs.push(dev);
    this.devs.set(ent.entity_id, dev);
  }

  _buildGarden(land, hb) {
    const R = rng(Math.round(land.w * 131 + land.d * 17));
    const blocked = (x, z, m) => hb && x > hb.min.x - m && x < hb.max.x + m && z > hb.min.y - m && z < hb.max.y + m;
    const pathX = hb ? (hb.min.x + hb.max.x) / 2 : 0;
    const onPath = (x, z, m = 0.9) => hb && Math.abs(x - pathX) < m && z > hb.max.y;
    const inset = 0.45;

    // trees: tapered trunk + soft clustered crowns, swaying in the wind
    const bark = std(0x6b4b32, { roughness: 0.95 });
    const crowns = [0x3f7f3a, 0x4a8c3f, 0x36703a, 0x5a9445].map(c => std(c, { roughness: 0.85 }));
    const trunkGeo = new THREE.CylinderGeometry(0.08, 0.16, 1, 8);
    const blobGeo = new THREE.IcosahedronGeometry(0.62, 2);
    const n = Math.round((land.w + land.d) / 2.4);
    let tries = 0, made = 0;
    while (made < n && tries++ < 500) {
      let x = (R() - 0.5) * (land.w - 2), z = (R() - 0.5) * (land.d - 2);
      if (R() < 0.8) {
        if (R() < 0.5) z = (R() < 0.5 ? -1 : 1) * (land.d / 2 - 1.2 - R() * 1.4);
        else x = (R() < 0.5 ? -1 : 1) * (land.w / 2 - 1.2 - R() * 1.4);
      }
      if (blocked(x, z, 2.2) || onPath(x, z, 1.6)) continue;
      const s = 0.8 + R() * 0.7;
      const t = new THREE.Group(); t.position.set(x, 0, z);
      const trunk = mesh(trunkGeo, bark); trunk.scale.set(s, 1.3 * s, s); trunk.position.y = 0.65 * s;
      const crown = new THREE.Group(); crown.position.y = 1.3 * s;
      const k = 3 + Math.floor(R() * 3);
      for (let i = 0; i < k; i++) {
        const b = mesh(blobGeo, crowns[Math.floor(R() * crowns.length)]);
        const a = R() * Math.PI * 2, r = i ? 0.35 + R() * 0.3 : 0;
        b.position.set(Math.cos(a) * r * s, (i ? R() * 0.5 : 0.35) * s, Math.sin(a) * r * s);
        b.scale.setScalar(s * (i ? 0.7 + R() * 0.35 : 1.05));
        crown.add(b);
      }
      t.add(trunk, crown, decal(blobTex(), 2.4 * s, 2.4 * s, 0.55));
      this.world.add(t);
      this.sway.push({ o: crown, ph: R() * 6.28, a: 0.025 + R() * 0.02 });
      made++;
    }
    // bushes hugging the house
    if (hb) {
      const bushMat = [std(0x3c7a3a, { roughness: 0.9 }), std(0x4f8a3c, { roughness: 0.9 })];
      const bushGeo = new THREE.IcosahedronGeometry(0.32, 1);
      const spots = [];
      for (let x = hb.min.x + 0.5; x < hb.max.x - 0.3; x += 1.1) spots.push([x, hb.min.y - 0.55]);
      for (let z = hb.min.y + 0.4; z < hb.max.y - 0.3; z += 1.3) spots.push([hb.min.x - 0.55, z], [hb.max.x + 0.55, z]);
      for (const [x, z] of spots) {
        if (R() < 0.35) continue;
        const b = new THREE.Group(); b.position.set(x, 0, z);
        for (let i = 0; i < 3; i++) {
          const m = mesh(bushGeo, bushMat[i % 2]);
          m.position.set((R() - 0.5) * 0.4, 0.2 + R() * 0.12, (R() - 0.5) * 0.3); m.scale.setScalar(0.7 + R() * 0.5);
          b.add(m);
        }
        this.world.add(b);
      }
    }
    // wooden fence around the plot, with a gate where the path leaves
    const wood = std(0x8b6a48, { roughness: 0.8 });
    const postGeo = new THREE.BoxGeometry(0.09, 0.7, 0.09);
    const posts = [];
    const fx = land.w / 2 - inset, fz = land.d / 2 - inset, gap = 1.3;
    const sideRun = (x0, z0, x1, z1, gateAt) => {
      const len = Math.hypot(x1 - x0, z1 - z0), steps = Math.max(1, Math.round(len / 1.6));
      const segs = gateAt == null ? [[0, len]] : [[0, gateAt - gap / 2], [gateAt + gap / 2, len]];
      for (const [a, b] of segs) {
        if (b - a < 0.2) continue;
        const ux = (x1 - x0) / len, uz = (z1 - z0) / len;
        for (let i = 0; i <= steps; i++) {
          const d = a + ((b - a) * i) / steps;
          posts.push([x0 + ux * d, z0 + uz * d]);
        }
        for (const y of [0.25, 0.52]) {
          const rail = mesh(new THREE.BoxGeometry(b - a, 0.05, 0.035), wood);
          rail.position.set(x0 + ux * (a + b) / 2, y, z0 + uz * (a + b) / 2);
          rail.rotation.y = -Math.atan2(uz, ux);
          this.world.add(rail);
        }
      }
    };
    sideRun(-fx, -fz, fx, -fz, null);
    sideRun(-fx, fz, fx, fz, hb ? pathX + fx : null);
    sideRun(-fx, -fz, -fx, fz, null);
    sideRun(fx, -fz, fx, fz, null);
    const inst = new THREE.InstancedMesh(postGeo, wood, posts.length);
    const m4 = new THREE.Matrix4();
    posts.forEach(([x, z], i) => inst.setMatrixAt(i, m4.makeTranslation(x, 0.35, z)));
    inst.castShadow = inst.receiveShadow = true;
    this.world.add(inst);

    // flagstone path from the front door to the gate
    if (hb) {
      const stone = std(0xffffff, { map: stoneTex(), color: 0xd4d0c8, roughness: 0.9 });
      for (let z = hb.max.y + 0.55, i = 0; z < fz + 0.2; z += 0.62, i++) {
        const st = mesh(new THREE.CylinderGeometry(0.27 + R() * 0.08, 0.3, 0.05, 7), stone, false, true);
        st.position.set(pathX + (R() - 0.5) * 0.25, 0.012, z);
        st.scale.set(1 + R() * 0.3, 1, 0.8 + R() * 0.2); st.rotation.y = R() * 3;
        this.world.add(st);
      }
    }
    // grass tufts + a few flowers (instanced; vertex shader sways them)
    const N = this.Q.grass;
    if (N > 0) {
      const tuft = this._tuftGeometry();
      const mat = new THREE.MeshStandardMaterial({ vertexColors: true, side: THREE.DoubleSide, roughness: 0.9 });
      mat.userData.own = true;
      this.windUniform = { value: 0 };
      mat.onBeforeCompile = (sh) => {
        sh.uniforms.uTime = this.windUniform;
        sh.vertexShader = "uniform float uTime;\n" + sh.vertexShader.replace("#include <begin_vertex>",
          "#include <begin_vertex>\n#ifdef USE_INSTANCING\n vec3 ip = instanceMatrix[3].xyz;\n" +
          " float wv = sin(uTime * 1.6 + ip.x * 0.6 + ip.z * 0.4) + 0.5 * sin(uTime * 3.1 + ip.x * 1.7);\n" +
          " transformed.x += wv * 0.05 * position.y / 0.3; transformed.z += wv * 0.03 * position.y / 0.3;\n#endif");
      };
      const grass = new THREE.InstancedMesh(tuft, mat, N);
      const q = new THREE.Quaternion(), sc = new THREE.Vector3(), p = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
      let k = 0;
      for (let i = 0; i < N * 3 && k < N; i++) {
        const x = (R() - 0.5) * (land.w - 0.6), z = (R() - 0.5) * (land.d - 0.6);
        if (blocked(x, z, 0.5) || onPath(x, z, 0.6)) continue;
        p.set(x, 0, z); q.setFromAxisAngle(up, R() * 6.28); sc.setScalar(0.6 + R() * 0.8);
        grass.setMatrixAt(k++, m4.compose(p, q, sc));
      }
      grass.count = k;
      grass.receiveShadow = true;
      this.world.add(grass);
      const fl = new THREE.InstancedMesh(new THREE.SphereGeometry(0.035, 8, 6), std(0xffffff, { roughness: 0.6 }), Math.round(N / 10));
      const cols = [0xfff1f2, 0xfde047, 0xf9a8d4, 0xc4b5fd, 0xffffff].map(c => new THREE.Color(c));
      let f = 0;
      for (let i = 0; i < N && f < fl.count; i++) {
        const x = (R() - 0.5) * (land.w - 0.8), z = (R() - 0.5) * (land.d - 0.8);
        if (blocked(x, z, 0.8) || onPath(x, z, 0.8)) continue;
        fl.setMatrixAt(f, m4.makeTranslation(x, 0.16 + R() * 0.08, z));
        fl.setColorAt(f++, cols[Math.floor(R() * cols.length)]);
      }
      fl.count = f;
      this.world.add(fl);
    } else this.windUniform = null;
  }
  _tuftGeometry() {
    const pos = [], col = [];
    const base = new THREE.Color(0x2c5a22), tip = new THREE.Color(0x9ccb62);
    for (let i = 0; i < 5; i++) {
      const a = (i / 5) * Math.PI + 0.3, h = 0.2 + (i % 3) * 0.06, w = 0.025, lean = 0.06;
      const cx = Math.cos(a), cz = Math.sin(a);
      pos.push(-w * cx, 0, -w * cz, w * cx, 0, w * cz, lean * cz, h, -lean * cx);
      col.push(...base.toArray(), ...base.toArray(), ...tip.toArray());
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
    g.computeVertexNormals();
    return g;
  }

  _gridLines(land) {
    const pts = [];
    for (let x = -Math.floor(land.w / 2); x <= land.w / 2; x++) pts.push(x, 0.02, -land.d / 2, x, 0.02, land.d / 2);
    for (let z = -Math.floor(land.d / 2); z <= land.d / 2; z++) pts.push(-land.w / 2, 0.02, z, land.w / 2, 0.02, z);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
    const m = new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.3 });
    m.userData.own = true;
    return new THREE.LineSegments(geo, m);
  }

  _fitShadow(land) {
    const s = Math.max(land.w, land.d) * 0.62;
    const cam = this.key.shadow.camera;
    Object.assign(cam, { left: -s, right: s, top: s, bottom: -s, near: 1, far: Math.max(land.w, land.d) * 4 });
    cam.updateProjectionMatrix();
    this._applySky();
  }

  // ---------------------------------------------------------------- state
  _refresh() {
    if (!this.ov) return;
    const nodes = new Map(this.ov.nodes.map(n => [n.id, n]));
    const ents = new Map(this.ov.entities.map(e => [e.entity_id, e]));
    for (const room of this.rooms.values()) {
      const node = this.ov.nodes.find(n => n.mac === room.mac) || room.node;
      room.node = node;
      room.dot.className = "dot " + node.status;
      room.floorMat.color.setHex(node.status === "online" ? 0xffffff : node.status === "stale" ? 0xc9c3b6 : 0x8f969e);
      if (room.holo) {
        const c = node.status === "online" ? this.C.line : node.status === "stale" ? this.C.stale : this.C.offline;
        room.holo.mat.uniforms.color.value.setHex(c);
        room.holo.edge.color.setHex(c);
        room.gridMat.uniforms.color.value.setHex(c);
        if (room.capMat) room.capMat.uniforms.color.value.setHex(c);
      }
      const bits = [];
      if (node.status !== "online") bits.push(STATUS_TEXT[node.status] || node.status);
      for (const d of room.devs) {
        const e = ents.get(d.ent.entity_id) || d.ent;
        if (d.cat === "climate" && node.status === "online" && val(e, "temperature") != null)
          bits.push(`${fmt(val(e, "temperature"))}°C · ${fmt(val(e, "humidity"), 0)}%`);
      }
      room.sub.textContent = bits.join(" · ");
      room.labelEl.classList.toggle("off", node.status !== "online");
    }
    for (const dev of this.devs.values()) {
      dev.ent = ents.get(dev.ent.entity_id) || dev.ent;
      const st = deviceState(dev.ent, nodes.get(dev.ent.node_id));
      dev.st = st;
      dev.model.update(st, this.env);
      if (dev.holo) {  // amber = on (confirmed), cyan = off, grey = unknown
        dev.active = !st.unknown && (st.on || (dev.cat === "switch" && !!st.input));
        const c = st.unknown ? this.C.unknown : dev.active ? this.C.on : this.C.cyan;
        dev.holo.mat.uniforms.color.value.setHex(c);
        dev.holo.mat.uniforms.opacity.value = st.unknown ? 0.3 : dev.active ? 0.95 : 0.55;
        dev.holo.edge.color.setHex(c);
        dev.holo.edge.opacity = st.unknown ? 0.3 : dev.active ? 0.95 : 0.65;
        if (dev.ped) dev.ped.setColor(c, dev.active);
        dev.ctrl = (dev.ent.actions || []).some(a => a !== "read");  // can be switched / adjusted
        if (dev.linkMat) {
          dev.linkMat.uniforms.color.value.setHex(st.unknown ? this.C.unknown : dev.active ? this.C.on : this.C.cyan);
          dev.linkMat.uniforms.base.value = st.unknown ? 0.06 : dev.active ? 0.3 : 0.14;
        }
      }
      dev.chipVal.textContent = chipText(dev.ent, dev.cat, st);
      dev.chip.className = "h3-chip" + (st.unknown ? " unknown" : st.on || st.input ? " on" : "") +
        (this.pending.has(dev.ent.entity_id) ? " pending" : "") + (this.selDev === dev.ent.entity_id ? " sel" : "");
      dev.label.visible = !dev.room.lower &&  // a lower storey shown for context carries no chips
        (this.L.view.labels || this.selDev === dev.ent.entity_id || this.hoverDev === dev.ent.entity_id);
    }
    if (this.gw) {  // real status: bridge link + nodes online
      const bridgeOk = (this.ov.bridges || []).some(x => x.connected);
      const online = this.ov.nodes.filter(n => n.status === "online").length;
      const c = bridgeOk ? this.C.line : this.C.offline;
      this.gw.mats.forEach(m => { if (m.uniforms) m.uniforms.color.value.setHex(c); else if (m.color && m !== this.gw.inner.material) m.color.setHex(c); });
      this.gw.inner.material.color.setHex(bridgeOk ? 0xbff3ff : 0xffb0bb);
      this.gw.sub.textContent = `BRIDGE ${bridgeOk ? "ONLINE" : "MẤT KẾT NỐI"} · NODE ${online}/${this.ov.nodes.length}`;
      this.gw.lab.classList.toggle("bad", !bridgeOk);
      for (const r of this.rooms.values()) if (r.gwLink) {
        const st = r.node.status;
        r.gwLink.uniforms.color.value.setHex(!bridgeOk || st === "offline" ? this.C.offline : st === "stale" ? this.C.stale : this.C.line);
        r.gwLink.uniforms.base.value = st === "online" && bridgeOk ? 0.14 : 0.05;
      }
    }
    if (this.retSel) this._placeReticle(this.retSel, this.selDev ? this.devs.get(this.selDev) : null);
    this._renderTitle();
    this._renderPanels();
    this._updateOutline();
    this.dirty = true;
  }
  _everySecond() {
    const before = this.env ? this.env.night > 0.5 : null;
    this._applySky();
    if (before !== this.env.night > 0.5) { this._refresh(); this._renderBar(); }
    else if (this.devs.size) for (const d of this.devs.values()) if (d.st) d.model.update(d.st, this.env);
    if (this.selDev && this.panel && !this.panel.hidden) this._renderPanels();
  }

  // ---------------------------------------------------------------- camera
  _frame(instant, intro) {
    const hb = this.houseBox, land = this.L.land;
    const cx = hb ? (hb.min.x + hb.max.x) / 2 : 0, cz = hb ? (hb.min.y + hb.max.y) / 2 : 0;
    const size = hb ? Math.max(hb.max.x - hb.min.x, hb.max.y - hb.min.y, 6) : Math.max(land.w, land.d) * 0.85;
    const tb = this.topBase || 0;
    const target = new THREE.Vector3(cx, (this.holo && hb ? (this.bp ? 1.8 : 3.0) : 0.5) + tb * 0.5, cz);
    const narrow = Math.max(1, 1.3 / Math.max(0.3, this.camera.aspect));  // portrait phones: step back
    const dist = (size * 1.6 + 5 + tb * 1.3) * narrow * (this.holo && hb ? (this.bp ? 0.92 : 1.2) : 1);
    const pos = target.clone().add(new THREE.Vector3(0.6, this.holo && hb ? 0.42 : 0.62, 1).normalize().multiplyScalar(dist));
    if (intro) {  // opening shot: swoop down from high above the land
      const start = target.clone().add(new THREE.Vector3(-0.5, 1.5, 0.7).normalize().multiplyScalar(dist * 2.3));
      this.camera.position.copy(start); this.controls.target.copy(target); this.controls.update();
      this.tween = { t: 0, dur: 2.8, p0: start, p1: pos, t0: target.clone(), t1: target };
      return;
    }
    this._flyTo(pos, target, instant);
  }
  _focusRoom(room) {
    const { lay } = room;
    const target = new THREE.Vector3(lay.x, room.group.position.y + 0.7, lay.z);
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    if (dir.y < 0.5) { dir.y = 0.5; dir.normalize(); }
    this._flyTo(target.clone().add(dir.multiplyScalar(Math.max(lay.w, lay.d) * 1.3 + 2.5)), target);
  }
  _flyTo(pos, target, instant) {
    if (instant) { this.camera.position.copy(pos); this.controls.target.copy(target); this.controls.update(); this.dirty = true; return; }
    this.tween = { t: 0, p0: this.camera.position.clone(), p1: pos, t0: this.controls.target.clone(), t1: target };
  }

  // ---------------------------------------------------------------- loop
  _resize() {
    const w = this.root.clientWidth, h = this.root.clientHeight;
    if (!w || !h || (w === this._w && h === this._h)) return;
    this._w = w; this._h = h;
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = w + "px";
    this.renderer.domElement.style.height = h + "px";
    if (this.composer) { this.composer.setPixelRatio(this.renderer.getPixelRatio()); this.composer.setSize(w, h); }
    this._applyTilt();
    this.labels.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.dirty = true;
  }
  _applyTilt() {  // "miniature" look: blur grows towards the top and bottom of the frame
    if (!this.tiltH) return;
    const on = this.L.view.mini && this.Q.tilt > 0 && this._w > 0;
    this.tiltH.enabled = this.tiltV.enabled = on;
    if (!on) return;
    this.tiltH.uniforms.h.value = this.Q.tilt / this._w;
    this.tiltV.uniforms.v.value = this.Q.tilt / this._h;
    this.tiltH.uniforms.r.value = this.tiltV.uniforms.r.value = 0.5;
  }
  _updateOutline() {
    if (!this.outline) return;
    const ids = [this.hoverDev, this.selDev].filter(Boolean);
    const objs = [];
    for (const id of new Set(ids)) {
      const d = this.devs.get(id);
      if (d) d.group.traverse(o => { if (o.isMesh && o.userData.dev) objs.push(o); });
    }
    this.outline.selectedObjects = objs;
    this.dirty = true;
  }
  _loop() {
    if (!this.root.isConnected) { this.running = false; return; }  // tab left: stop, resume() restarts
    requestAnimationFrame(() => this._loop());
    if (document.hidden) return;
    const dt = Math.min(this.clock.getDelta(), 0.1);
    this.time += dt;
    let anim = false;
    if (this.tween) {
      const tw = this.tween;
      if (!tw.start) tw.start = performance.now();  // wall-clock: slow devices still finish on time
      tw.t = Math.min(1, (performance.now() - tw.start) / 1000 / (tw.dur || 0.9));
      const k = tw.t < 0.5 ? 4 * tw.t ** 3 : 1 - (-2 * tw.t + 2) ** 3 / 2;
      this.camera.position.lerpVectors(tw.p0, tw.p1, k);
      this.controls.target.lerpVectors(tw.t0, tw.t1, k);
      if (tw.t >= 1) { this.tween = null; if (tw.onDone) tw.onDone(); }
      anim = true;
    }
    if (this.controls.update()) anim = true;
    for (const d of this.devs.values()) if (d.model.animate(dt, this.time)) anim = true;
    if (this.holo) { this._animateHolo(dt); anim = true; }
    else if (this.Q.wind) {  // wind keeps the scene alive on medium/high quality
      if (this.windUniform) this.windUniform.value = this.time;
      for (const s of this.sway) { s.o.rotation.z = Math.sin(this.time * 0.9 + s.ph) * s.a; s.o.rotation.x = Math.sin(this.time * 0.7 + s.ph * 1.3) * s.a * 0.6; }
      this.clouds.rotation.y = this.time * 0.004;
      anim = true;
    }
    if (anim || this.dirty) {
      if (this.composer) this.composer.render(dt); else this.renderer.render(this.scene, this.camera);
      this.labels.render(this.scene, this.camera);
      this.dirty = false;
    }
  }

  // ---------------------------------------------------------------- pointer
  _pick(ev, list) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.ndc.set(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1);
    this.ray.setFromCamera(this.ndc, this.camera);
    if (!list) return null;
    // hidden storeys still intersect (three's raycaster ignores .visible): keep only what can be used
    const ok = (o) => this._interactiveRoom(o.userData.room || (o.userData.dev && o.userData.dev.room));
    return this.ray.intersectObjects(list.filter(ok), false)[0] || null;
  }
  _snapTargets(room) {  // edges the arranged room may "stick" to: rooms on its storey and the one below
    const xs = [], zs = [];
    for (const o of this.rooms.values()) {
      if (o === room || (o.f !== room.f && o.f !== room.f - 1)) continue;
      const l = o.lay;
      xs.push(l.x - l.w / 2, l.x + l.w / 2); zs.push(l.z - l.d / 2, l.z + l.d / 2);
    }
    return { xs, zs };
  }
  _bindPointer() {
    const c = this.renderer.domElement;
    let down = null, drag = null, lastMove = 0;
    const planeAt = (room) => { this.groundPlane.constant = -(room.group.position.y + FLOOR_Y); };
    const hitPlane = (ev) => { this._pick(ev); const p = new THREE.Vector3(); return this.ray.ray.intersectPlane(this.groundPlane, p) ? p : null; };
    c.addEventListener("pointerdown", (ev) => {
      if (this.spot) this._spotEnd(false);  // the user takes over: stay here, no fly-back
      down = { x: ev.clientX, y: ev.clientY };
      if (!this.edit) return;
      // 1) a resize handle of the selected room, 2) a room of the storey being arranged
      const selRoom = this.selRoom && this.rooms.get(this.selRoom);
      const hh = selRoom ? this._pick(ev, selRoom.handles) : null;
      const hit = hh || this._pick(ev, this.pickFloors);
      if (!hit) return;
      const room = hit.object.userData.room;
      planeAt(room);
      const p = hitPlane(ev);
      if (!p) return;
      const lay = room.lay;
      drag = hh
        ? { room, handle: hh.object.userData.handle, x0: lay.x - lay.w / 2, x1: lay.x + lay.w / 2, z0: lay.z - lay.d / 2, z1: lay.z + lay.d / 2, moved: false }
        : { room, dx: lay.x - p.x, dz: lay.z - p.z, moved: false };
      drag.targets = this._snapTargets(room);
      this._pushUndo();
      this.controls.enabled = false;
      try { c.setPointerCapture(ev.pointerId); } catch (e) { /* synthetic events */ }
      this.selRoom = room.mac;
      this._showSelection();
      this._renderPanels();
    });
    c.addEventListener("pointermove", (ev) => {
      if (drag) {
        const p = hitPlane(ev);
        if (!p) return;
        const { room } = drag, lay = room.lay, land = this.L.land, T = drag.targets;
        if (drag.handle) {  // resize: the dragged edge(s) follow the pointer, the opposite ones stay
          const { sx, sz } = drag.handle, mag = (v, ts) => v + magnet(v, v, ts);
          let { x0, x1, z0, z1 } = drag;
          if (sx > 0) x1 = Math.max(x0 + 2, mag(snap(p.x), T.xs)); else if (sx < 0) x0 = Math.min(x1 - 2, mag(snap(p.x), T.xs));
          if (sz > 0) z1 = Math.max(z0 + 2, mag(snap(p.z), T.zs)); else if (sz < 0) z0 = Math.min(z1 - 2, mag(snap(p.z), T.zs));
          Object.assign(lay, { x: (x0 + x1) / 2, z: (z0 + z1) / 2, w: x1 - x0, d: z1 - z0 });
          this._layoutSel(room, lay);
        } else {  // move on the grid, then stick to a nearby edge
          let x = snap(p.x + drag.dx), z = snap(p.z + drag.dz);
          x += magnet(x - lay.w / 2, x + lay.w / 2, T.xs); z += magnet(z - lay.d / 2, z + lay.d / 2, T.zs);
          lay.x = clamp(x, -land.w / 2 + lay.w / 2, land.w / 2 - lay.w / 2);
          lay.z = clamp(z, -land.d / 2 + lay.d / 2, land.d / 2 - lay.d / 2);
        }
        room.group.position.set(lay.x, room.group.position.y, lay.z);
        drag.moved = true;
        this._showSelection();
        this.dirty = true;
        return;
      }
      const now = performance.now();
      if (now - lastMove < 60) return;
      lastMove = now;
      const selRoom = this.edit && this.selRoom && this.rooms.get(this.selRoom);
      const onHandle = selRoom && this._pick(ev, selRoom.handles);
      const hit = this._pick(ev, this.edit ? this.pickFloors : this.pickDevs);
      if (onHandle) { const { sx, sz } = onHandle.object.userData.handle; c.style.cursor = sx && sz ? "nwse-resize" : sx ? "ew-resize" : "ns-resize"; return; }
      c.style.cursor = hit ? (this.edit ? "move" : "pointer") : "";
      const hov = !this.edit && hit ? hit.object.userData.dev.ent.entity_id : null;
      if (hov !== this.hoverDev) {  // show the hovered device's chip even when labels are off
        const prev = this.devs.get(this.hoverDev), next = this.devs.get(hov);
        this.hoverDev = hov;
        if (prev) prev.label.visible = this.L.view.labels || this.selDev === prev.ent.entity_id;
        if (next) next.label.visible = true;
        this._updateOutline();
        if (this.holo) {
          this._placeReticle(this.retHover, next && next.ent.entity_id !== this.selDev ? next : null);
          if (next) this._sfx("hover");
        }
      }
    });
    const up = (ev) => {
      if (drag) {
        this.controls.enabled = true;
        const moved = drag.moved;
        drag = null; down = null;
        if (moved) { saveLayout(this.L); this.sig = ""; this.update(this.ov); this._renderPanels(); }
        else if (this.undo) this.undo.pop();  // a plain click changed nothing
        return;
      }
      if (!down || Math.hypot(ev.clientX - down.x, ev.clientY - down.y) > 6) { down = null; return; }
      down = null;
      this._click(ev);
    };
    c.addEventListener("pointerup", up);
    c.addEventListener("pointercancel", () => {
      if (drag && drag.moved) { saveLayout(this.L); this.sig = ""; this.update(this.ov); }
      drag = null; down = null; this.controls.enabled = true;
    });
    // arrange mode keys: arrows move the selected room (Shift = 1 m), Ctrl+Z undoes
    window.addEventListener("keydown", (e) => {
      if (!this.edit || !this.root.isConnected) return;
      const tag = (e.target && e.target.tagName) || "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); this._undo(); return; }
      const dirs = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
      const room = this.selRoom && this.rooms.get(this.selRoom);
      if (!dirs[e.key] || !room) return;
      e.preventDefault();
      const now = performance.now();
      if (now - (this.keyMoveAt || 0) > 800) this._pushUndo();  // one undo step per burst of key presses
      this.keyMoveAt = now;
      // arrows follow the screen: rotate the step by the camera's heading, snapped to 90°
      const az = Math.round(this.controls.getAzimuthalAngle() / (Math.PI / 2)) * (Math.PI / 2);
      const [a, b] = dirs[e.key], step = e.shiftKey ? 1 : SNAP, land = this.L.land, lay = room.lay;
      const dx = Math.round(a * Math.cos(az) + b * Math.sin(az)), dz = Math.round(-a * Math.sin(az) + b * Math.cos(az));
      lay.x = clamp(lay.x + dx * step, -land.w / 2 + lay.w / 2, land.w / 2 - lay.w / 2);
      lay.z = clamp(lay.z + dz * step, -land.d / 2 + lay.d / 2, land.d / 2 - lay.d / 2);
      room.group.position.set(lay.x, room.group.position.y, lay.z);
      this._showSelection(); this.dirty = true;
      saveLayout(this.L);
      clearTimeout(this.keyRebuild);  // rebuild (links, dimensions…) once the keys stop
      this.keyRebuild = setTimeout(() => { this.sig = ""; this.update(this.ov); this._renderPanels(); }, 350);
    });
    c.addEventListener("wheel", () => { if (this.spot) this._spotEnd(false); }, { passive: true });
    c.addEventListener("dblclick", (ev) => {
      const hit = this._pick(ev, this.pickFloors);
      if (hit) this._focusRoom(hit.object.userData.room);
    });
  }
  _click(ev) {
    if (this.edit) {
      const hit = this._pick(ev, this.pickFloors);
      this.selRoom = hit ? hit.object.userData.room.mac : this.selRoom;
      this._showSelection(); this._renderPanels();
      return;
    }
    const hit = this._pick(ev, this.pickDevs);
    if (this.holo) {  // hologram: fly to the device, then unfold the radial control
      if (hit) { this._zoomTo(hit.object.userData.dev); return; }
      if (this.hxDev) { this._closeHx(true); return; }
      const fl = this._pick(ev, this.pickFloors);
      if (fl) { this._sfx("zoom"); this._focusRoom(fl.object.userData.room); }
      return;
    }
    if (hit) this.selDev = hit.object.userData.dev.ent.entity_id;
    else {
      const fl = this._pick(ev, this.pickFloors);
      this.selDev = null;
      if (fl) this._focusRoom(fl.object.userData.room);
    }
    this._refresh();
  }

  // ---------------------------------------------------------------- radial control (hologram)
  _sfx(name) { if (this.opts.sfx) this.opts.sfx.play(name); }
  _devAnchor(dev) {
    const p = new THREE.Vector3();
    dev.group.getWorldPosition(p);
    p.y += (MOUNT[dev.cat] === "wall" ? Math.max(0.3, dev.labelY - 0.22) : Math.max(0.35, dev.labelY * 0.55));
    return p;
  }
  _zoomTo(dev) {
    const same = this.hxDev && this.hxDev.ent.entity_id === dev.ent.entity_id;
    if (!this.hxPrev) this.hxPrev = { p: this.camera.position.clone(), t: this.controls.target.clone() };
    if (!same) {  // another device: fold the open control away, unfold the new one on arrival
      this._hideHx();
      this.hxDev = dev;
      this.hxDrag = null;
    }
    this.selDev = dev.ent.entity_id;
    this._placeReticle(this.retHover, null);
    const target = this._devAnchor(dev);
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    if (dir.y < 0.5) { dir.y = 0.5; dir.normalize(); }
    const dist = 2.1 + (DEV_RADIUS[dev.cat] || 0.4) * 2.6;
    this._flyTo(target.clone().add(dir.multiplyScalar(dist)), target);
    this.tween.dur = 0.85;
    // same device already open: only re-centre the camera, the control stays (it follows the anchor)
    this.tween.onDone = () => { if (this.hxDev === dev && !this.hxOpen) this._openHx(); };
    this._sfx("select"); this._sfx("zoom");
    this._refresh();
  }
  _openHx() {
    this.hxOpen = true;
    this.hx = null;  // fresh elements: the unfold animation plays once per opening
    clearTimeout(this.hxTimer);
    this.hxEl.classList.remove("hx-show", "hx-settled", "hx-hide");
    this.hxEl.hidden = false; this.hxLink.style.display = "";
    this._renderHx();
    this._positionHx();
    void this.hxEl.offsetWidth;  // restart the unfold animation
    this.hxEl.classList.add("hx-show");
    // after the last segment has landed (CSS: delay .22 s + i·.08 s, duration .38 s)
    this.hxTimer = setTimeout(() => this.hxEl.classList.add("hx-settled"), 700 + (this.hx ? this.hx.n : 0) * 80);
    this._sfx("open");
  }
  _hideHx() {  // fold-away animation, then hide (the control is not interactive meanwhile)
    if (!this.hxOpen) return;
    this.hxOpen = false;
    this.hxLink.style.display = "none";
    clearTimeout(this.hxTimer);
    this.hxEl.classList.add("hx-hide");
    this.hxTimer = setTimeout(() => { this.hxEl.hidden = true; this.hxEl.classList.remove("hx-show", "hx-hide", "hx-settled"); }, 240);
  }
  _closeHx(back) {
    if (!this.hxDev) return;
    this._sfx("close");
    this._hideHx();
    this.hxDev = null; this.hxOpen = false; this.selDev = null; this.hxDrag = null;
    if (back && this.hxPrev) this._flyTo(this.hxPrev.p, this.hxPrev.t);
    this.hxPrev = null;
    this._refresh();
    this._maybeReload();
  }
  // ---------------------------------------------------------------- Violet spotlight (holo + blueprint)
  // app.js calls spotlight() after Violet controlled devices at the user's request in this browser.
  // Violet answers only after the node's CMD_RESULT, so the caption states a real, confirmed outcome
  // (no phantom state). Items: { entity_id, action, value, kind: "ok" | "fail" | "ask" }.
  // ≤ 4 devices: fly to each in turn (one: hold 5 s; several: 2.5 s each), then fly back. More: frame
  // the whole house with every device marked. Touching the 3D view stops it where it is.
  spotlight(items) {
    if (!this.holo || this.edit || !this.root.isConnected || !items || !items.length) return;
    const list = [];
    for (const it of items) {
      const dev = this.devs.get(it.entity_id);
      if (dev && !list.some(x => x.dev === dev)) list.push({ ...it, dev });
    }
    if (!list.length) return;
    const old = this.spot;  // a newer request replaces a running one but keeps its way home
    if (old) this._spotEnd(false);
    const prev = !old && this.hxDev ? this.hxPrev : null;  // radial control open: home = the view before it
    if (this.hxDev) this._closeHx(false);
    const home = old ? old.home
      : prev ? { p: prev.p.clone(), t: prev.t.clone() }
      : { p: this.camera.position.clone(), t: this.controls.target.clone() };
    const S = { list, i: -1, marks: [], timer: 0, home, floor: old ? old.floor : this.L.view.floor, plan: old ? old.plan : !!this.plan };
    this.spot = S;
    if (this.plan) { this.plan = false; this._applyPlanVis(); this._renderBar(); }
    if (list.length > 4) {  // many devices: the whole house, every one of them marked
      if (list.some(it => !this._interactiveRoom(it.dev.room))) this._setFloor("all", true);
      for (const it of list) this._spotMark(it);
      this._frame();
      this._sfx("zoom");
      S.timer = setTimeout(() => this._spotEnd(true), 6000);
      return;
    }
    this._spotNext();
  }
  _spotNext() {
    const S = this.spot;
    if (!S) return;
    S.i++;
    if (S.i >= S.list.length) { this._spotEnd(true); return; }
    const it = S.list[S.i], dev = it.dev;
    if (!this._interactiveRoom(dev.room)) this._setFloor(dev.room.f, true);  // its storey is hidden: show it
    this._spotClearMarks();
    this._spotMark(it);
    const target = this._devAnchor(dev);
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    if (dir.y < 0.5) { dir.y = 0.5; dir.normalize(); }
    this._flyTo(target.clone().add(dir.multiplyScalar(2.6 + (DEV_RADIUS[dev.cat] || 0.4) * 2.8)), target);
    this.tween.dur = 1.0;
    this._sfx("zoom");
    S.timer = setTimeout(() => this._spotNext(), 1000 + (S.list.length > 1 ? 2500 : 5000));
  }
  _spotMark(it) {  // rings + light column around the device, expanding waves and a caption
    const dev = it.dev, S = this.spot;
    const color = it.kind === "ok" ? this.C.ok : it.kind === "fail" ? this.C.offline : this.C.stale;
    const ret = this._buildReticle(color, 0.22);
    this._placeReticle(ret, dev);
    // outer element: positioned by CSS2DRenderer (inline transform); inner one: the CSS entrance animation
    const box = dom("div", "h3-spot " + it.kind);
    box.append(dom("b", "", spotText(it)), dom("span", "", `${dev.ent.name} · ${dev.room.node.name}`));
    const el = dom("div", "h3-spot-wrap");
    el.append(box);
    const cap = new CSS2DObject(el);
    const anchor = this._devAnchor(dev);
    cap.position.copy(anchor).add(new THREE.Vector3(0, 0.62, 0));
    this.scene.add(cap);
    const wavePos = MOUNT[dev.cat] === "wall" ? anchor : this._devFloor(dev);
    const wave = () => this._spawnWave(wavePos, color, false);
    wave();
    const iv = setInterval(wave, 1100);
    S.marks.push({ ret, cap, iv });
    this._sfx(it.kind === "fail" ? "error" : "select");
    this.dirty = true;
  }
  _spotClearMarks() {
    const S = this.spot;
    if (!S) return;
    for (const m of S.marks) {
      clearInterval(m.iv);
      this.scene.remove(m.ret, m.cap);  // CSS2DObject removes its element when taken out of the scene
      m.ret.traverse(o => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose(); });
    }
    S.marks = [];
    this.dirty = true;
  }
  _spotEnd(goHome) {  // goHome: the tour finished by itself (not interrupted): restore the view
    const S = this.spot;
    if (!S) return;
    clearTimeout(S.timer);
    this._spotClearMarks();
    this.spot = null;
    setTimeout(() => this._maybeReload(), 0);  // not from inside _build()
    if (!goHome || !this.root.isConnected) return;
    if (this.L.view.floor !== S.floor) this._setFloor(S.floor, true);
    if (S.plan) { this._planView(true); return; }
    this._flyTo(S.home.p, S.home.t);
    this.tween.dur = 1.2;
    this._sfx("close");
  }

  _positionHx() {
    if (!this.hxOpen || !this.hxDev) return;
    const v = this._devAnchor(this.hxDev).project(this.camera);
    const W = this._w, H = this._h;
    const x = (v.x * 0.5 + 0.5) * W, y = (-v.y * 0.5 + 0.5) * H;
    const R = 150, side = x + 2 * R + 40 < W ? 1 : -1;
    const px = clamp(x + side * (R + 60), R + 8, W - R - 8), py = clamp(y - 20, R + 50, H - R - 8);
    this.hxEl.style.left = px + "px"; this.hxEl.style.top = py + "px";
    const ex = px - side * (R - 6), ey = py;
    this.hxLinkPath.setAttribute("points", `${x},${y} ${x + side * 26},${y - 26} ${ex - side * 20},${y - 26} ${ex},${ey}`);
    this.hxDot.setAttribute("cx", x); this.hxDot.setAttribute("cy", y);
    this.hxDot2.setAttribute("cx", x); this.hxDot2.setAttribute("cy", y);
  }
  // The control is built ONCE per opening (_buildHx) and then only updated in place (_updateHx).
  // Rebuilding the SVG on every refresh (each telemetry tick, ~1/s per node) restarted the
  // unfold animation, snapped the spinning rings back to 0° and dropped the hover state.
  _renderHx() {
    const dev = this.hxDev;
    if (!dev || !this.hxOpen) return;
    const ent = dev.ent;
    const key = [ent.entity_id, ent.type, dev.cat, (ent.actions || []).join(), (ent.ir_buttons || []).join()].join("|");
    if (!this.hx || this.hx.key !== key) this._buildHx(dev, key);
    this._updateHx(dev);
  }
  _hxDisabled(dev) {
    const st = dev.st || { unknown: true }, node = dev.room.node;
    return this.pending.has(dev.ent.entity_id) || node.status === "offline" || (st.unknown && node.status !== "online");
  }
  _buildHx(dev, key) {
    const SV = "http://www.w3.org/2000/svg";
    const el = (tag, attrs, parent, text) => {
      const e = document.createElementNS(SV, tag);
      for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v);
      if (text !== undefined) e.textContent = text;
      if (parent) parent.append(e);
      return e;
    };
    const ent = dev.ent, t = ent.type;
    const hx = { key, segs: [], gauges: [], main: null, n: 0 };
    const svg = el("svg", { viewBox: "-150 -150 300 300" });
    // decoration rings
    const deco = el("g", { class: "hx-deco" }, svg);
    el("circle", { r: 147, class: "hx-ring faint" }, deco);
    el("circle", { r: 141, class: "hx-ring ticks" }, deco);
    el("circle", { r: 133, class: "hx-ring dash hx-spin" }, deco);
    el("path", { d: hxLine(124, -40, 40), class: "hx-ring accent hx-spin-rev" }, deco);
    el("path", { d: hxLine(124, 140, 220), class: "hx-ring accent hx-spin-rev" }, deco);
    el("circle", { r: 70, class: "hx-ring faint" }, deco);
    // action segments: handlers read the CURRENT device (the scene may be rebuilt while open)
    const segs = el("g", { class: "hx-segs" }, svg);
    const send = (action, params, sound) => {
      const d = this.hxDev;
      if (!d || !this.hxOpen || this._hxDisabled(d)) return;
      this._sfx(sound); this._cmd(d.ent, action, params);
    };
    const seg = (a0, a1, label, role, extra, onClick) => {
      const g = el("g", { class: `hx-seg ${extra}`, style: `--i:${hx.n++}` }, segs);
      el("path", { d: hxArc(82, 116, a0, a1) }, g);
      const [tx, ty] = hxP(99, (a0 + a1) / 2);
      el("text", { x: tx, y: ty }, g, label);
      g.addEventListener("click", (e) => { e.stopPropagation(); onClick(); });
      hx.segs.push({ g, role, extra });
    };
    if (t === "digital_out" || t === "pwm") {
      const pw = t === "pwm";
      seg(pw ? -165 : -155, pw ? -108 : -30, "BẬT", "on", "", () => send("turn_on", {}, "on"));
      seg(pw ? 108 : 30, pw ? 165 : 155, "TẮT", "off", "", () => send("turn_off", {}, "off"));
      if ((ent.actions || []).includes("on_for")) seg(168, 192, "⏱", "timer", "small", () => {
        if (!this.hxDev || this._hxDisabled(this.hxDev)) return;
        const m = prompt("Bật trong bao nhiêu phút?", "5");
        if (m) send("on_for", { seconds: Math.round(parseFloat(m) * 60) }, "on");
      });
      if (pw) hx.main = { a0: -100, a1: 100, r0: 86, r1: 112, edit: true, val: (st) => st.level };
    } else if (t === "ir_tx") {
      const btns = ent.ir_buttons || [];
      const span = 360 / Math.max(1, btns.length);
      btns.forEach((b, i) => seg(i * span - span / 2 + 3, i * span + span / 2 - 3, b.toUpperCase().slice(0, 8), "ir", "", () => send("press", { button: b }, "on")));
    } else if (dev.cat === "climate") {
      const gauge = (a0, a1, max, val, txt, unk) => {
        const g = el("g", { class: "hx-gauge ro", style: `--i:${hx.n++}` }, segs);
        el("path", { d: hxArc(88, 108, a0, a1), class: "track" }, g);
        const fill = el("path", { class: "fill" }, g);
        const [tx, ty] = hxP(128, (a0 + a1) / 2);
        const label = el("text", { x: tx, y: ty, class: "gl" }, g, "");
        hx.gauges.push({ a0, a1, max, val, txt, unk, fill, label });
      };
      gauge(-150, -30, 50, (st) => st.temp, (v) => `${fmt(v)}°C`, "°C ?");
      gauge(30, 150, 100, (st) => st.hum, (v) => `${fmt(v, 0)}%`, "% ?");
    } else if (dev.cat === "soil") {
      hx.main = { a0: -130, a1: 130, r0: 88, r1: 108, edit: false, val: (st) => st.moist };
    }
    const m = hx.main;
    if (m) {
      m.g = el("g", { class: "hx-gauge ro", style: `--i:${hx.n++}` }, segs);
      m.A = (v) => m.a0 + (m.a1 - m.a0) * clamp(v / 100, 0, 1);
      el("path", { d: hxArc(m.r0, m.r1, m.a0, m.a1), class: "track" }, m.g);
      m.fill = el("path", { class: "fill" }, m.g);
      for (let v = 0; v <= 100; v += 10) {
        const [x0, y0] = hxP(m.r1 + 3, m.A(v)), [x1, y1] = hxP(m.r1 + (v % 50 ? 7 : 12), m.A(v));
        el("line", { x1: x0, y1: y0, x2: x1, y2: y1, class: "tick" }, m.g);
      }
      // requested level while dragging (not a state: the node has not confirmed it)
      m.knob = el("circle", { r: 9, class: "knob", display: "none" }, m.g);
      if (m.edit) {  // drag is tracked on window (see constructor)
        const hit = el("path", { d: hxArc(70, 124, m.a0 - 6, m.a1 + 6), class: "hit" }, m.g);
        hit.addEventListener("pointerdown", (ev) => {
          ev.stopPropagation(); ev.preventDefault();
          const d = this.hxDev;
          if (!d || this._hxDisabled(d)) return;
          this.hxDrag = { a0: m.a0, a1: m.a1, ent: d.ent, level: 0 };
          this.hxDrag.level = this._hxLevelAt(ev);
          this._sfx("tick"); this._renderHx();
        });
      }
    }
    // centre: name, confirmed state, freshness
    hx.center = el("g", { class: "hx-center" }, svg);
    el("circle", { r: 64, class: "bg" }, hx.center);
    el("circle", { r: 58, class: "hx-ring faint" }, hx.center);
    hx.nm = el("text", { y: -30, class: "nm" }, hx.center, "");
    hx.rm = el("text", { y: -16, class: "rm" }, hx.center, "");
    hx.st = el("text", { y: 10, class: "st" }, hx.center, "");
    hx.sb = el("text", { y: 30, class: "sb" }, hx.center, "");
    const close = el("g", { class: "hx-close" }, hx.center);
    el("circle", { cy: 46, r: 9 }, close);
    el("text", { y: 46.5 }, close, "✕");
    close.addEventListener("click", (e) => { e.stopPropagation(); this._closeHx(true); });
    this.hx = hx;
    this.hxEl.replaceChildren(svg);
  }
  _updateHx(dev) {
    const hx = this.hx, ent = dev.ent, st = dev.st || { unknown: true }, node = dev.room.node;
    const busy = this.pending.has(ent.entity_id), dis = this._hxDisabled(dev), on = !st.unknown && !!st.on;
    const setCls = (e, c) => { if (e.getAttribute("class") !== c) e.setAttribute("class", c); };
    const setTxt = (e, s) => { if (e.textContent !== s) e.textContent = s; };
    const setFill = (path, d) => {
      if (d) { path.setAttribute("d", d); path.removeAttribute("display"); } else path.setAttribute("display", "none");
    };
    for (const s of hx.segs) {
      const act = s.role === "on" ? on : s.role === "off" ? !on && !st.unknown : false;
      setCls(s.g, ["hx-seg", s.extra, act && "active", act && s.role === "off" && "off", dis && "dis"].filter(Boolean).join(" "));
    }
    for (const g of hx.gauges) {
      const v = st.unknown ? null : g.val(st);
      setFill(g.fill, v != null ? hxArc(88, 108, g.a0, g.a0 + (g.a1 - g.a0) * clamp(v / g.max, 0, 1)) : null);
      setTxt(g.label, v != null ? g.txt(v) : g.unk);
    }
    const m = hx.main;
    if (m) {
      const v = st.unknown ? null : m.val(st);
      setFill(m.fill, v != null ? hxArc(m.r0, m.r1, m.a0, m.A(v)) : null);
      setCls(m.g, `hx-gauge ${m.edit && !dis ? "edit" : "ro"}`);
      if (this.hxDrag) {
        const [kx, ky] = hxP((m.r0 + m.r1) / 2, m.A(this.hxDrag.level));
        m.knob.setAttribute("cx", kx); m.knob.setAttribute("cy", ky); m.knob.removeAttribute("display");
      } else m.knob.setAttribute("display", "none");
    }
    const name = ent.name.length > 16 ? ent.name.slice(0, 15) + "…" : ent.name;
    setCls(hx.center, "hx-center" + (busy ? " busy" : ""));
    setTxt(hx.nm, name.toUpperCase());
    setTxt(hx.rm, node.name);
    setTxt(hx.st, busy ? "ĐANG GỬI…" : this._bigTextShort(dev));
    setCls(hx.st, "st" + (dev.active ? " on" : "") + (st.unknown ? " unk" : ""));
    const ts = Object.values(ent.values || {}).filter(Boolean).map(x => x.ts || 0).reduce((a, b) => Math.max(a, b), 0);
    setTxt(hx.sb, this.hxDrag ? `→ đặt ${this.hxDrag.level}%` : node.status === "online" ? ago(ts) : (STATUS_TEXT[node.status] || node.status));
  }
  _hxLevelAt(ev) {
    const r = this.hxEl.getBoundingClientRect(), k = 300 / r.width, d = this.hxDrag;
    const dx = (ev.clientX - r.left) * k - 150, dy = (ev.clientY - r.top) * k - 150;
    const a = clamp(Math.atan2(dx, -dy) / D2R, d.a0, d.a1);
    return Math.round(((a - d.a0) / (d.a1 - d.a0)) * 20) * 5;
  }
  _bigTextShort(dev) {
    const st = dev.st || { unknown: true };
    if (st.unknown && dev.cat !== "tv") return "KHÔNG RÕ";
    switch (dev.cat) {
      case "climate": return `${fmt(st.temp)}°C`;
      case "soil": return `ẨM ${fmt(st.moist, 0)}%`;
      case "switch": return st.input ? "BẬT" : "TẮT";
      case "tv": return "IR";
      case "sensor": return "—";
      default: return dev.ent.type === "pwm" ? (st.on ? `${fmt(st.level, 0)}%` : "TẮT") : (st.on ? "BẬT" : "TẮT");
    }
  }
  _showSelection() {
    for (const r of this.rooms.values()) {
      const on = this.edit && r.mac === this.selRoom;
      r.sel.visible = on;
      if (on) {  // red: off the plot / overlapping a room of the same storey; amber: partly unsupported
        const st = this._layStatus(r), c = st.k === "ok" ? 0x2563eb : st.k === "float" ? 0xf59e0b : 0xdc2626;
        r.sel.material.color.setHex(c);
        r.fillMat.color.setHex(c);
        this._layoutSel(r, r.lay);
      }
    }
    this.dirty = true;
  }

  // ---------------------------------------------------------------- overlays (HTML)
  _buildUi() {
    const bar = dom("div", "h3-bar");
    const cycle = (key, order, after) => () => {
      const v = this.L.view;
      v[key] = order[(order.indexOf(v[key]) + 1) % order.length];
      saveLayout(this.L); after(); this._renderBar();
    };
    this.bSky = btn("", cycle("sky", ["auto", "morning", "golden", "night"], () => { this._applySky(); this._refresh(); }));
    this.bWalls = btn("", cycle("walls", ["cut", "full", "glass"], () => this.update(this.ov)));
    this.bRoof = btn("Mái nhà", () => { this.L.view.roof = !this.L.view.roof; saveLayout(this.L); this.update(this.ov); this._renderBar(); });
    this.bLabels = btn("Nhãn", () => { this.L.view.labels = !this.L.view.labels; saveLayout(this.L); this._refresh(); this._renderBar(); });
    this.bQuality = btn("", cycle("quality", ["auto", "high", "medium", "low"], () => { this._applyQuality(); this.sig = ""; this.update(this.ov); this._applySky(); }));
    this.bMini = btn("Thu nhỏ", () => { this.L.view.mini = !this.L.view.mini; saveLayout(this.L); this._applyTilt(); this.dirty = true; this._renderBar(); });
    this.bMini.title = "Hiệu ứng mô hình thu nhỏ (làm mờ nhẹ phía trên và dưới khung hình)";
    this.bEdit = btn("Sắp xếp phòng", () => this._setEdit(!this.edit));
    const bView = btn("Góc nhìn", () => this._frame());
    bar.append(this.bSky, this.bWalls, this.bRoof, this.bLabels, this.bMini, this.bQuality, this.bEdit, bView);
    if (this.holo) { this.bSky.hidden = true; this.bMini.hidden = true; }  // fixed lab lighting, no tilt-shift
    if (this.holo && this.opts.sfx) {
      this.bSound = btn("", () => { this.opts.sfx.setOn(!this.opts.sfx.on); this._sfx("select"); this._renderBar(); });
      bar.insertBefore(this.bSound, this.bEdit);
    }
    const extra = [];
    if (this.bp) {
      this.bPlan = btn("Mặt bằng", () => this._planView(!this.plan));
      this.bPlan.title = "Nhìn thẳng từ trên xuống như bản vẽ mặt bằng";
      bar.insertBefore(this.bPlan, bView);
      bView.addEventListener("click", () => { this.plan = false; this._renderBar(); });
      // title block (real data only: date, counts, bridge state)
      const t = dom("div", "h3-title");
      const row = (...kids) => { const r = dom("div", "tb-r"); r.append(...kids); return r; };
      const kv = (label) => { const c = dom("div", "tb-c"); const v = dom("b"); c.append(dom("span", "", label), v); return [c, v]; };
      const [cDate, vDate] = kv("NGÀY"), [cUnit, vUnit] = kv("ĐƠN VỊ"), [cRooms, vRooms] = kv("PHÒNG"), [cDevs, vDevs] = kv("THIẾT BỊ");
      const [cNodes, vNodes] = kv("NODE ONLINE"), [cBridge, vBridge] = kv("BRIDGE"), [cSheet, vSheet] = kv("TỜ");
      vUnit.textContent = "m"; vSheet.textContent = "01/01";
      const head = dom("div", "tb-head"), name = dom("div", "tb-name");
      name.append(dom("b", "", "EASYIoT"), dom("span", "", "MẶT BẰNG BỐ TRÍ THIẾT BỊ"));
      head.append(name, cSheet);
      t.append(head, row(cDate, cRooms, cDevs), row(cNodes, cBridge, cUnit));
      this.titleEl = t;
      this.titleCells = { date: vDate, rooms: vRooms, devs: vDevs, nodes: vNodes, bridge: vBridge };
      extra.push(t);
    }
    // radial control (hologram) + the leader line from the device to it
    const SV = "http://www.w3.org/2000/svg";
    this.hxEl = dom("div", "hx");
    this.hxEl.hidden = true;
    this.hxEl.addEventListener("pointerdown", e => e.stopPropagation());
    this.hxLink = document.createElementNS(SV, "svg");
    this.hxLink.setAttribute("class", "hx-link");
    this.hxLink.style.display = "none";
    this.hxLinkPath = document.createElementNS(SV, "polyline");
    this.hxDot = document.createElementNS(SV, "circle"); this.hxDot.setAttribute("r", 4);
    this.hxDot2 = document.createElementNS(SV, "circle"); this.hxDot2.setAttribute("r", 11); this.hxDot2.setAttribute("class", "pulse");
    this.hxLink.append(this.hxLinkPath, this.hxDot2, this.hxDot);
    this.bar = bar;
    this.panel = dom("div", "h3-panel"); this.panel.hidden = true;
    this.editPanel = dom("div", "h3-panel h3-edit"); this.editPanel.hidden = true;
    this.empty = dom("div", "h3-empty");
    this.empty.append(dom("b", "", "Khu đất trống"),
      dom("div", "", "Chưa có node nào. Pair một node ở tab \"Thêm node\", căn phòng đầu tiên sẽ xuất hiện ở đây."));
    this.hint = dom("div", "h3-hint", "Kéo để xoay · cuộn/chụm để phóng to · bấm thiết bị để điều khiển · bấm đúp vào phòng để lại gần");
    const vignette = dom("div", "h3-vignette");
    this._renderBar();
    // storey selector (only when the house has more than one storey)
    this.floorBar = dom("div", "h3-floors");
    this.floorBar.hidden = true;
    this.floorBar.addEventListener("pointerdown", e => e.stopPropagation());
    return [vignette, bar, this.panel, this.editPanel, this.empty, this.hint, this.floorBar, ...extra, this.hxLink, this.hxEl];
  }
  _renderFloors() {
    const el = this.floorBar;
    if (!el) return;
    const floors = this._floors(), multi = floors.length > 1;
    for (const r of this.rooms.values()) if (r.floorEl) r.floorEl.textContent = multi ? floorName(r.f) : "";
    el.hidden = !multi;
    if (!multi) return;
    const sel = this._fsel(), kids = [dom("span", "h3-fl-t", "Tầng")];
    const b = (label, v) => { const x = btn(label, () => this._setFloor(v)); x.classList.toggle("on", sel === v); return x; };
    if (!this.edit) kids.push(b("Tất cả", "all"));  // arranging works on one storey at a time
    for (const f of floors.slice().reverse()) kids.push(b(floorName(f), f));  // top storey first, like a lift panel
    const ex = btn("Tách tầng", () => { this.L.view.explode = !this.L.view.explode; saveLayout(this.L); this.update(this.ov); this._renderFloors(); this._sfx("zoom"); });
    ex.title = "Nâng các tầng trên lên cao hơn để nhìn vào bên trong";
    ex.classList.add("ex"); ex.classList.toggle("on", !!this.L.view.explode);
    kids.push(ex);
    el.replaceChildren(...kids);
  }
  _renderBar() {
    const v = this.L.view;
    this.bSky.textContent = SKY_LABEL[v.sky] + (v.sky === "auto" && this.env ? (this.env.night > 0.5 ? " (đêm)" : " (ngày)") : "");
    this.bWalls.textContent = WALLS_LABEL[v.walls];
    this.bQuality.textContent = QUALITY_LABEL[v.quality] + (v.quality === "auto" && this.qName ? ` (${QUALITY_LABEL[this.qName].split(": ")[1]})` : "");
    this.bRoof.classList.toggle("on", v.roof);
    this.bLabels.classList.toggle("on", v.labels);
    this.bMini.classList.toggle("on", v.mini);
    this.bEdit.classList.toggle("on", this.edit);
    if (this.bSound) { this.bSound.textContent = this.opts.sfx.on ? "Âm thanh: bật" : "Âm thanh: tắt"; this.bSound.classList.toggle("on", this.opts.sfx.on); }
    if (this.bPlan) this.bPlan.classList.toggle("on", !!this.plan);
  }
  _setEdit(on) {
    this.edit = on;
    this.selDev = null;
    if (on && this.hxDev) this._closeHx(false);
    // rooms are arranged one storey at a time: "all storeys" → the storey of the selected room
    if (on && this._fsel() === "all" && this._floors().length > 1) {
      const r = this.selRoom && this.rooms.get(this.selRoom);
      this.L.view.floor = r ? r.f : 0;
    }
    if (on) {
      const f = this._activeFloor(), r = this.selRoom && this.rooms.get(this.selRoom);
      if (!r || r.f !== f) { const first = [...this.rooms.values()].find(x => x.f === f); this.selRoom = first ? first.mac : null; }
    }
    if (this.editGrid) this.editGrid.visible = on;
    this.hint.textContent = on
      ? "Sắp xếp: kéo phòng để di chuyển (tự hít vào cạnh phòng khác) · kéo ô vuông ở góc/cạnh để đổi kích thước · phím mũi tên dịch 0,25 m (Shift: 1 m) · Ctrl+Z hoàn tác"
      : "Kéo để xoay · cuộn/chụm để phóng to · bấm thiết bị để điều khiển · bấm đúp vào phòng để lại gần";
    this._applyVis(); this._showSelection(); this._renderBar(); this._renderFloors(); this._refresh();
    if (this.plan) this._planView(true);  // re-frame around the arrange panel
    if (!on) this._maybeReload();  // a layout saved elsewhere meanwhile (ours, if changed, wins)
  }

  _renderPanels() { this._renderDevicePanel(); this._renderEditPanel(); }

  _renderDevicePanel() {
    const p = this.panel;
    if (this.holo) { p.hidden = true; this._renderHx(); return; }
    const dev = this.selDev && !this.edit ? this.devs.get(this.selDev) : null;
    if (!dev) { p.hidden = true; return; }
    const ent = dev.ent, st = dev.st || { unknown: true }, node = dev.room.node;
    const ts = Object.values(ent.values || {}).filter(Boolean).map(x => x.ts || 0).reduce((a, b) => Math.max(a, b), 0);
    const head = dom("div", "h3-ph");
    head.append(dom("b", "", ent.name), btn("✕", () => { this.selDev = null; this._refresh(); }, "h3-x"));
    const status = node.status === "online" ? `cập nhật ${ago(ts)}` : (STATUS_TEXT[node.status] || node.status);
    const meta = dom("div", "muted small", `${node.name} · ${status}`);
    const big = dom("div", "h3-big", this._bigText(dev));
    const ctl = dom("div", "h3-ctl");
    const busy = this.pending.has(ent.entity_id);
    const off = node.status === "offline";
    if (ent.type === "digital_out" || ent.type === "pwm") {
      const on = !st.unknown && st.on;
      const b = btn(busy ? "đang gửi…" : on ? "Tắt" : "Bật", () => this._cmd(ent, on ? "turn_off" : "turn_on", {}), "primary");
      b.disabled = busy || off;
      ctl.append(b);
      if (ent.type === "pwm") {
        const r = dom("input"); r.type = "range"; r.min = 0; r.max = 100; r.value = st.level || 0; r.disabled = busy || off;
        r.addEventListener("change", () => this._cmd(ent, "set_level", { level: parseInt(r.value, 10) }));
        ctl.append(r);
      }
      if ((ent.actions || []).includes("on_for")) {
        const b2 = btn("Hẹn giờ…", () => {
          const m = prompt("Bật trong bao nhiêu phút?", "5");
          if (m) this._cmd(ent, "on_for", { seconds: Math.round(parseFloat(m) * 60) });
        });
        b2.disabled = busy || off;
        ctl.append(b2);
      }
    } else if (ent.type === "ir_tx") {
      if (!(ent.ir_buttons || []).length) ctl.append(dom("span", "muted small", "chưa khai báo nút IR"));
      (ent.ir_buttons || []).forEach(bn => { const b = btn(bn, () => this._cmd(ent, "press", { button: bn })); b.disabled = busy || off; ctl.append(b); });
    }
    p.replaceChildren(head, meta, big, ctl);
    p.hidden = false;
  }
  _bigText(dev) {
    const st = dev.st || { unknown: true };
    if (st.unknown && dev.cat !== "tv") return "không rõ";
    switch (dev.cat) {
      case "climate": return `${fmt(st.temp)} °C   ${fmt(st.hum, 0)} %RH`;
      case "soil": return `Độ ẩm đất ${fmt(st.moist, 0)} %`;
      case "switch": return st.input ? "Đang BẬT" : "Đang TẮT";
      case "tv": return "Điều khiển hồng ngoại";
      case "sensor": return "";
      default: return dev.ent.type === "pwm" ? (st.on ? `BẬT ${fmt(st.level, 0)} %` : "TẮT") : (st.on ? "BẬT" : "TẮT");
    }
  }
  async _cmd(ent, action, params) {
    if (this.pending.has(ent.entity_id) || !this.opts.command) return;
    this.pending.add(ent.entity_id);
    const sdev = this.devs.get(ent.entity_id);
    if (this.holo && sdev) { sdev.sentAt = performance.now(); this._commandPacket(sdev); }
    this._refresh();
    let out = null;
    try { out = await this.opts.command(ent, action, params); } finally {
      this.pending.delete(ent.entity_id);
      this._sfx(out && out.ok ? "confirm" : "error");  // after the node answered (or not)
      this._refresh();
    }
  }

  _renderEditPanel() {
    const p = this.editPanel;
    if (!this.edit) { p.hidden = true; return; }
    const kids = [];
    const head = dom("div", "h3-ph");
    const undoBtn = btn(`Hoàn tác${this.undo && this.undo.length ? ` (${this.undo.length})` : ""}`, () => this._undo());
    undoBtn.disabled = !(this.undo && this.undo.length);
    undoBtn.title = "Ctrl+Z";
    const hb = dom("div", "h3-ctl"); hb.style.marginTop = "0";
    hb.append(undoBtn, btn("Xong", () => this._setEdit(false), "primary"));
    head.append(dom("b", "", "Sắp xếp phòng"), hb);
    kids.push(head);
    const multi = this._floors().length > 1;
    if (multi) kids.push(dom("div", "muted small", `Đang sắp xếp: ${floorName(this._activeFloor())}. Chọn tầng khác ở thanh tầng bên phải.`));
    const room = this.selRoom ? this.rooms.get(this.selRoom) : null;
    const land = this.L.land;
    const apply = () => { saveLayout(this.L); this.sig = ""; this.update(this.ov); this._showSelection(); this._renderPanels(); };
    if (!room) kids.push(dom("div", "muted small", this.rooms.size ? "Bấm vào một phòng để chọn." : "Chưa có phòng nào."));
    else {
      const lay = this.L.rooms[room.mac];
      kids.push(dom("div", "h3-big", room.node.name));
      // the storey comes from the node's zone (gateway data); it is only shown here
      kids.push(dom("div", "muted small", `Tầng: ${floorName(room.f)} (khu vực "${room.node.zone || ""}"). ` +
        "Đổi tầng: sửa khu vực của node ở tab Node, ví dụ floor (trệt), floor1 (lầu 1)."));
      const num = (label, key, min, max) => {
        const l = dom("label", "", label);
        const i = dom("input"); i.type = "number"; i.step = SNAP; i.min = min; i.max = max; i.value = lay[key];
        i.addEventListener("change", () => {
          const v = parseFloat(i.value);
          if (!Number.isFinite(v)) return;
          this._pushUndo();
          lay[key] = clamp(snap(v), min, max);
          apply();
        });
        l.append(i);
        return l;
      };
      const g = dom("div", "h3-form");
      g.append(num("Vị trí X (m)", "x", -land.w / 2, land.w / 2), num("Vị trí Z (m)", "z", -land.d / 2, land.d / 2),
        num("Rộng (m)", "w", 2, land.w), num("Sâu (m)", "d", 2, land.d));
      kids.push(g);
      const st = this._layStatus(room);
      if (st.k === "out") kids.push(dom("div", "errors small", "Phòng tràn ra ngoài khu đất."));
      else if (st.k === "overlap") kids.push(dom("div", "errors small", "Phòng đang chồng lên phòng khác cùng tầng."));
      else if (st.k === "float") kids.push(dom("div", "h3-warn small",
        `Chỉ ${Math.round(st.s * 100)}% diện tích có ${floorName(room.f - 1).toLowerCase()} đỡ bên dưới (viền nét đứt).`));
      const row = dom("div", "h3-ctl");
      row.append(btn("Xoay 90°", () => { this._pushUndo(); [lay.w, lay.d] = [lay.d, lay.w]; apply(); }),
        btn("Lại gần", () => this._focusRoom(room)));
      kids.push(row);
    }
    const lg = dom("div", "h3-form");
    const landNum = (label, key) => {
      const l = dom("label", "", label);
      const i = dom("input"); i.type = "number"; i.step = 1; i.min = 10; i.max = 120; i.value = land[key];
      i.addEventListener("change", () => {
        const v = parseFloat(i.value);
        if (!Number.isFinite(v)) return;
        this._pushUndo();
        land[key] = clamp(Math.round(v), 10, 120);
        saveLayout(this.L); this.update(this.ov); this._frame();
      });
      l.append(i);
      return l;
    };
    lg.append(landNum("Khu đất rộng (m)", "w"), landNum("Khu đất sâu (m)", "d"));
    const auto = dom("div", "h3-ctl");
    auto.append(btn("Tự xếp lại tất cả", () => { if (confirm("Xếp lại vị trí mọi phòng (mọi tầng)?")) this._autoArrangeAll(); }));
    kids.push(dom("div", "h3-sep"), lg, auto,
      dom("div", "muted small", "Kéo ô vuông ở góc/cạnh để đổi kích thước · phím mũi tên dịch phòng (Shift: 1 m) · Ctrl+Z hoàn tác. " +
        "Bố cục lưu trong trình duyệt này (bản thử); tầng lấy từ khu vực của node."));
    p.replaceChildren(...kids);
    p.hidden = false;
  }
}
