// EASYIoT web UI — vanilla JS, no build step, no CDN (runs offline on the Pi).
// Rule (spec §12.1): never show "phantom" state. Values only come from the node
// (DATA records / CMD_RESULT), controls show "pending" until the node confirms.
"use strict";

const S = { overview: null, meta: null, ws: null, route: "", user: null, wsOk: false };
const $view = document.getElementById("view");

// The Pi's own kiosk screen is opened with ?kiosk=1 (deploy/kiosk.sh): always the light classic
// theme, no 3D house, no theme switch. 3D is rendered by the phones/laptops that open the gateway.
const KIOSK = new URLSearchParams(location.search).get("kiosk") === "1";

// UI theme: "holo" (futuristic HUD, default), "blueprint" (the same HUD drawn as a technical
// blueprint) or "classic". Holo/Blueprint are picked with the switch in the top bar; classic is only
// reachable with ?theme=classic. The choice is remembered per browser/origin. Purely visual: same
// data, same rules, same API. "blueprint" reuses the HUD layout (holo.css) and restyles it
// (blueprint.css); FX = either futuristic theme.
const THEME_KEY = "easyiot_theme";
const THEME = (() => {
  if (KIOSK) return "classic";
  const ok = (v) => (v === "holo" || v === "blueprint" || v === "classic" ? v : null);
  const q = ok(new URLSearchParams(location.search).get("theme"));
  try {
    if (q) localStorage.setItem(THEME_KEY, q);
    return ok(localStorage.getItem(THEME_KEY)) || "holo";
  } catch (e) { return q || "holo"; }
})();
const FX = THEME !== "classic";
if (FX) {
  document.documentElement.classList.add("theme-holo");
  document.head.append(Object.assign(document.createElement("link"), { rel: "stylesheet", href: "/static/holo.css" }));
}
if (THEME === "blueprint") {
  document.documentElement.classList.add("theme-bp");
  document.head.append(Object.assign(document.createElement("link"), { rel: "stylesheet", href: "/static/blueprint.css" }));
}

// Interface sounds for the futuristic themes, synthesised with Web Audio (no sound files). Off in
// the classic theme; the user can mute them (remembered per browser). Quiet by design.
const SFX = {
  ctx: null, master: null, last: {},
  on: FX && (() => { try { return localStorage.getItem("easyiot_sfx") !== "0"; } catch (e) { return true; } })(),
  setOn(v) { this.on = v; try { localStorage.setItem("easyiot_sfx", v ? "1" : "0"); } catch (e) { /* ignore */ } },
  _ac() {
    if (!this.ctx) {
      const C = window.AudioContext || window.webkitAudioContext;
      if (!C) return null;
      this.ctx = new C();
      this.master = this.ctx.createGain(); this.master.gain.value = 0.55;
      const comp = this.ctx.createDynamicsCompressor();
      this.master.connect(comp); comp.connect(this.ctx.destination);
    }
    if (this.ctx.state === "suspended") this.ctx.resume().catch(() => {});
    return this.ctx;
  },
  tone(f0, f1, dur, type = "sine", vol = 0.06, delay = 0) {
    const c = this.ctx, t = c.currentTime + delay, o = c.createOscillator(), g = c.createGain();
    o.type = type; o.frequency.setValueAtTime(f0, t); o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol, t + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(this.master); o.start(t); o.stop(t + dur + 0.02);
  },
  noise(dur, f0, f1, vol = 0.03, delay = 0) {
    const c = this.ctx, t = c.currentTime + delay, n = Math.floor(c.sampleRate * dur);
    const buf = c.createBuffer(1, n, c.sampleRate), d = buf.getChannelData(0);
    for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;
    const s = c.createBufferSource(), f = c.createBiquadFilter(), g = c.createGain();
    s.buffer = buf; f.type = "bandpass"; f.Q.value = 1.2;
    f.frequency.setValueAtTime(f0, t); f.frequency.exponentialRampToValueAtTime(f1, t + dur);
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol, t + dur * 0.3);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    s.connect(f); f.connect(g); g.connect(this.master); s.start(t); s.stop(t + dur + 0.02);
  },
  play(name) {
    if (!this.on) return;
    const now = performance.now();
    if (now - (this.last[name] || 0) < (name === "tick" ? 25 : 70)) return;
    this.last[name] = now;
    if (!this._ac()) return;
    switch (name) {
      case "hover": this.tone(2600, 2100, 0.045, "sine", 0.018); break;
      case "select": this.tone(880, 1320, 0.07, "triangle", 0.05); this.tone(1760, 1760, 0.05, "sine", 0.025, 0.05); break;
      case "zoom": this.noise(0.6, 350, 3800, 0.035); this.tone(180, 520, 0.55, "sine", 0.025); break;
      case "open": [740, 988, 1480].forEach((f, i) => this.tone(f, f * 1.01, 0.08, "sine", 0.04, 0.03 + i * 0.06)); this.noise(0.15, 4000, 7000, 0.012, 0.2); break;
      case "close": [1480, 988, 740].forEach((f, i) => this.tone(f, f, 0.06, "sine", 0.03, i * 0.05)); this.noise(0.35, 3500, 500, 0.02); break;
      case "on": this.tone(420, 1260, 0.18, "triangle", 0.05); this.tone(1260, 1270, 0.12, "sine", 0.03, 0.16); break;
      case "off": this.tone(1100, 320, 0.22, "triangle", 0.05); break;
      case "confirm": this.tone(1568, 1570, 0.35, "sine", 0.035); this.tone(2349, 2352, 0.4, "sine", 0.02, 0.05); break;
      case "error": this.tone(170, 120, 0.25, "sawtooth", 0.035); this.tone(160, 110, 0.25, "square", 0.02, 0.12); break;
      case "tick": this.tone(3200, 3000, 0.012, "square", 0.012); break;
      case "listen": this.tone(520, 1100, 0.16, "sine", 0.045); this.tone(1100, 1105, 0.08, "sine", 0.02, 0.15); break;
      case "send": this.tone(1100, 520, 0.14, "sine", 0.04); this.noise(0.2, 1500, 6000, 0.012); break;
      case "reply": [1046, 1318, 1568].forEach((f, i) => this.tone(f, f, 0.22, "sine", 0.03, i * 0.07)); break;
      default: break;
    }
  },
};

// ------------------------------------------------------------------ helpers
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k === "value") el.value = v;
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
function toast(msg, ms = 3000) {
  const d = h("div", {}, msg);
  document.getElementById("toast").append(d);
  setTimeout(() => d.remove(), ms);
}
async function api(method, path, body) {
  const r = await fetch(path, {
    method, headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined, credentials: "same-origin",
  });
  if (r.status === 401) { S.user = null; renderLogin(); throw new Error("unauthorized"); }
  const ct = r.headers.get("content-type") || "";
  const data = ct.includes("json") ? await r.json() : await r.text();
  if (!r.ok && r.status !== 422) throw new Error((data && data.detail) || r.statusText);
  return data;
}
function ago(ts) {
  if (!ts) return "chưa có dữ liệu";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s} giây trước`;
  if (s < 3600) return `${Math.floor(s / 60)} phút trước`;
  return `${Math.floor(s / 3600)} giờ trước`;
}
function fmtTime(ts) { return new Date(ts).toLocaleString("vi-VN"); }
function fmtBytes(n) {
  if (n == null) return "-";
  const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}
const STATUS_TEXT = { online: "online", stale: "không rõ", offline: "mất kết nối" };
function nodeOf(id) { return S.overview && S.overview.nodes.find(n => n.id === id); }
let renderTimer = null;
function scheduleRender() {
  if (renderTimer) return;
  renderTimer = setTimeout(() => { renderTimer = null; route(true); }, 250); // ≤4 renders/s
}

// ------------------------------------------------------------------ websocket
function connectWs() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/api/ws`);
  S.ws = ws;
  ws.onopen = () => { S.wsOk = true; setConn(); };
  ws.onclose = () => { S.wsOk = false; setConn(); setTimeout(connectWs, 2000); };
  ws.onmessage = (m) => onEvent(JSON.parse(m.data));
}
function setConn() {
  const el = document.getElementById("conn");
  el.className = "dot " + (S.wsOk ? "online" : "offline");
  el.title = S.wsOk ? "đã kết nối gateway" : "mất kết nối gateway";
}
let refreshTimer = null;
function refreshOverviewSoon() {
  if (refreshTimer) return;
  refreshTimer = setTimeout(async () => { refreshTimer = null; await loadOverview(); houseUpdate(); scheduleRender(); }, 400);
}
function onEvent(e) {
  if (!S.overview) return;
  if (e.topic === "state.changed" && e.entity_id) {
    const ent = S.overview.entities.find(x => x.entity_id === e.entity_id);
    if (ent) { ent.values[e.metric] = { value: e.value, ts: e.ts_value }; houseUpdate(); scheduleRender(); }
  } else if (e.topic === "telemetry") {
    const n = nodeOf(e.node_id); if (n) { n.last_rx = e.ts; n.backlog = e.backlog; }
    if (H3.view && H3.view.onTelemetry) H3.view.onTelemetry(e.node_id);  // 3D: data packet node -> gateway
  } else if (e.topic === "house.layout") {
    if (H3.view && H3.view.onLayoutChanged) H3.view.onLayoutChanged(e);  // saved by another browser
  } else if (e.topic === "command.result") {
    if (H3.view && H3.view.onCommandResult) H3.view.onCommandResult(e.entity_id, e.ok, e.source);
  } else if (e.topic.startsWith("node.") || e.topic === "bridge.status") {
    refreshOverviewSoon();
    if (S.route.startsWith("pair") || S.route.startsWith("node")) scheduleRender();
  } else if (e.topic.startsWith("pairing.")) {
    if (e.topic === "pairing.progress" && e.step === "done") toast(`Đã pair ${e.mac}`);
    if (S.route.startsWith("pair")) scheduleRender();
  }
}
async function loadOverview() { S.overview = await api("GET", "/api/overview"); }

// ------------------------------------------------------------------ router
window.addEventListener("hashchange", () => route());
async function route(soft) {
  const r = location.hash.replace(/^#\/?/, "");
  const changed = r !== S.route;
  S.route = r;
  document.querySelectorAll("#nav a").forEach(a => {
    const k = a.dataset.route;
    a.classList.toggle("active", k === "" ? r === "" : r.startsWith(k));
  });
  if (soft && !changed && document.activeElement && ["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement.tagName)) return;
  if (soft && !changed && (r.startsWith("node/") || r.startsWith("data") || r.startsWith("system") || r.startsWith("violet"))) return; // forms / charts / chat: no live re-render
  try {
    if (r === "") return renderOverview();
    if (r === "nodes") return renderNodes();
    if (r.startsWith("node/")) return renderNodeConfig(parseInt(r.split("/")[1], 10));
    if (r === "pair") return renderPair();
    if (r === "data") return renderData();
    if (r === "violet") return renderViolet();
    if (r === "system") return renderSystem();
    $view.replaceChildren(h("p", {}, "Không tìm thấy trang."));
  } catch (e) { console.error(e); }
}

// ------------------------------------------------------------------ login
async function renderLogin() {
  const st = await (await fetch("/api/auth/status")).json();
  const setup = !st.has_users;
  const u = h("input", { placeholder: "tài khoản", value: setup ? "admin" : "" });
  const p = h("input", { type: "password", placeholder: "mật khẩu" });
  const err = h("div", { class: "errors" });
  const go = async () => {
    const r = await fetch(setup ? "/api/auth/setup" : "/api/auth/login", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: u.value, password: p.value }) });
    if (r.ok) { location.reload(); } else { err.textContent = (await r.json()).detail || "lỗi"; }
  };
  p.addEventListener("keydown", e => { if (e.key === "Enter") go(); });
  $view.replaceChildren(h("div", { class: "card login form" },
    h("h2", {}, setup ? "Tạo tài khoản quản trị" : "Đăng nhập"),
    setup ? h("p", { class: "muted small" }, "Lần đầu sử dụng: tạo tài khoản admin (mật khẩu ≥ 6 ký tự).") : null,
    u, p, h("button", { class: "primary", onclick: go }, setup ? "Tạo" : "Đăng nhập"), err));
}

// ------------------------------------------------------------------ overview
async function sendCommand(ent, action, params, btn) {
  if (ent.confirm_required && !confirm(`Xác nhận: ${action} "${ent.name}"?`)) return;
  if (btn) { btn.disabled = true; btn.classList.add("pending"); btn.textContent = "đang gửi…"; }
  try {
    const out = await api("POST", `/api/entities/${encodeURIComponent(ent.entity_id)}/command`,
      { action, params: params || {}, confirmed: true });
    if (!out.ok) toast(`${ent.name}: ${out.error}`);
  } catch (e) { toast(`Lỗi: ${e.message}`); }
  scheduleRender();
}
function entityRow(ent, node) {
  const offline = !node || node.status === "offline";
  const stale = node && node.status === "stale";
  const v = (m) => ent.values[m] ? ent.values[m].value : null;
  const ts = Object.values(ent.values).filter(Boolean).map(x => x.ts).reduce((a, b) => Math.max(a, b), 0);
  let ctl;
  const unknown = stale || offline;
  if (ent.type === "digital_out" || ent.type === "pwm") {
    const metric = ent.type === "pwm" ? "level" : "state";
    const cur = v(metric);
    const on = cur !== null && cur > 0;
    const label = unknown || cur === null ? "?" : (on ? (ent.type === "pwm" ? `${cur}%` : "BẬT") : "TẮT");
    const btn = h("button", { class: "toggle" + (on && !unknown ? " on" : ""), disabled: offline,
      onclick: () => sendCommand(ent, on ? "turn_off" : "turn_on", {}, btn) }, label);
    ctl = h("div", { class: "row" }, btn);
    if (ent.type === "pwm") {
      const sl = h("input", { type: "range", min: 0, max: 100, value: cur || 0, disabled: offline,
        onchange: () => sendCommand(ent, "set_level", { level: parseInt(sl.value, 10) }, null) });
      ctl.append(sl);
    }
    if (ent.kind === "pump") {
      ctl.append(h("button", { disabled: offline, onclick: () => {
        const m = prompt("Bật trong bao nhiêu phút?", "5");
        if (m) sendCommand(ent, "on_for", { seconds: Math.round(parseFloat(m) * 60) }, null);
      } }, "hẹn giờ"));
    }
  } else if (ent.type === "ir_tx") {
    ctl = h("div", { class: "row" }, ent.ir_buttons.length ? ent.ir_buttons.map(b =>
      h("button", { disabled: offline, onclick: (e) => sendCommand(ent, "press", { button: b }, null) }, b))
      : h("span", { class: "muted small" }, "chưa khai báo nút IR"));
  } else {
    const parts = Object.keys(ent.metrics).filter(m => m !== "raw").map(m => {
      const val = v(m);
      const unit = ent.units[m] || "";
      const shown = val === null ? "–" : (m === "input" ? (val ? "BẬT" : "TẮT") : `${typeof val === "number" ? Math.round(val * 10) / 10 : val}${unit}`);
      return h("span", { class: "val", title: m }, shown);
    });
    ctl = h("div", { class: "row" }, parts);
  }
  return h("div", { class: "ent" + (unknown ? " stale" : "") },
    h("div", {}, h("div", { class: "name" }, ent.name),
      h("div", { class: "age" }, offline ? "mất kết nối" : stale ? "không rõ (dữ liệu cũ)" : ago(ts))),
    ctl);
}
async function renderOverview() {
  if (!S.overview) await loadOverview();
  const ov = S.overview;
  document.getElementById("simtag").textContent = ov.sim ? "CHẾ ĐỘ GIẢ LẬP" : "";
  if (!ov.nodes.length) {
    $view.replaceChildren(h("div", { class: "card" }, h("h3", {}, "Chưa có node nào"),
      h("p", {}, "Vào ", h("a", { href: "#/pair" }, "Thêm node"), " để pair node đầu tiên bằng địa chỉ MAC.")));
    return;
  }
  const cards = ov.nodes.map(n => {
    const ents = ov.entities.filter(e => e.node_id === n.id);
    return h("div", { class: "card" },
      h("div", { class: "zone-title" }, h("span", { class: "dot " + n.status }), n.name,
        h("span", { class: "muted small" }, `(${STATUS_TEXT[n.status] || n.status})`)),
      ents.length ? ents.map(e => entityRow(e, n)) :
        h("p", { class: "muted small" }, "Chưa cấu hình. ", h("a", { href: `#/node/${n.id}` }, "Cấu hình chân")));
  });
  $view.replaceChildren(h("h2", {}, "Tổng quan"), h("div", { class: "grid" }, cards));
}
setInterval(() => { if (S.route === "" && S.overview) scheduleRender(); }, 1000); // refresh "x giây trước"

// ------------------------------------------------------------------ nodes
async function renderNodes() {
  await loadOverview();
  const rows = S.overview.nodes.map(n => h("tr", {},
    h("td", {}, h("span", { class: "dot " + n.status }), " ", h("b", {}, n.name), h("div", { class: "muted small" }, n.zone)),
    h("td", { class: "small" }, n.mac, h("div", { class: "muted" }, `fw ${n.fw || "?"} · nid ${n.nid}`)),
    h("td", { class: "small" }, n.last_rx ? ago(n.last_rx) : "-", h("div", { class: "muted" }, n.rssi != null ? `${n.rssi} dBm` : "")),
    h("td", { class: "small" }, `tồn: ${n.backlog} · mất: ${n.dropped}`),
    h("td", {}, cfgTag(n)),
    h("td", {}, h("div", { class: "row" },
      h("a", { class: "btn", href: `#/node/${n.id}` }, "Cấu hình"),
      h("button", { onclick: () => nodeAction(n, "identify") }, "Nháy LED"),
      h("button", { onclick: () => nodeAction(n, "reboot") }, "Khởi động lại"),
      h("button", { class: "danger", onclick: () => unpair(n) }, "Gỡ")))));
  $view.replaceChildren(h("h2", {}, "Node"),
    S.overview.nodes.length ? h("div", { class: "card" }, h("table", {},
      h("tr", {}, ["Tên / khu vực", "MAC", "Lần nhận cuối", "Bộ đệm", "Config", ""].map(t => h("th", {}, t))), rows))
      : h("p", { class: "muted" }, "Chưa có node."));
}
function cfgTag(n) {
  const m = { synced: ["ok", "đã đồng bộ"], pending: ["warn", "chờ gửi"], sending: ["warn", "đang gửi"],
              applying: ["warn", "đang áp dụng"], error: ["bad", "lỗi"] }[n.cfg_status] || ["", n.cfg_status];
  return h("span", { class: "tag " + m[0], title: n.cfg_error || "" }, `${m[1]} v${n.cfg_ver}`,
    n.cfg_error ? h("div", { class: "small" }, n.cfg_error) : null);
}
async function nodeAction(n, a) {
  const r = await api("POST", `/api/nodes/${n.id}/actions/${a}`);
  toast(r.ok ? `${n.name}: đã gửi lệnh` : `${n.name}: node không phản hồi`);
}
async function unpair(n) {
  if (!confirm(`Gỡ node "${n.name}" (${n.mac})? Dữ liệu lịch sử vẫn được giữ.`)) return;
  const r = await api("DELETE", `/api/nodes/${n.id}`);
  toast(r.node_acked ? "Đã gỡ, node đã về chế độ chờ pair" : "Đã gỡ. Node không phản hồi: giữ nút BOOT 10 s để reset node.");
  renderNodes();
}

// ------------------------------------------------------------------ pairing
async function renderPair() {
  const data = await api("GET", "/api/pairing");
  const mac = h("input", { placeholder: "AA:BB:CC:DD:EE:FF" });
  const name = h("input", { placeholder: "vd: Phòng khách" });
  const zone = h("input", { placeholder: "vd: Phòng khách" });
  name.addEventListener("input", () => { if (!zone.dataset.touched) zone.value = name.value; });
  zone.addEventListener("input", () => { zone.dataset.touched = "1"; });
  const err = h("div", { class: "errors" });
  const add = async () => {
    err.textContent = "";
    try { await api("POST", "/api/pairing", { mac: mac.value, name: name.value, zone: zone.value });
      toast("Đã thêm vào danh sách chờ. Cắm điện node (nếu chưa)."); renderPair();
    } catch (e) { err.textContent = e.message; }
  };
  const pending = data.pending.map(p => h("tr", {}, h("td", {}, p.mac), h("td", {}, p.name),
    h("td", { class: "small" }, `hết hạn ${ago(Date.now() * 2 - p.expires_at).replace("trước", "nữa")}`),
    h("td", {}, h("button", { onclick: async () => { await api("DELETE", `/api/pairing/${p.mac}`); renderPair(); } }, "Huỷ"))));
  const seen = data.seen.map(s => h("tr", {}, h("td", {}, s.mac), h("td", {}, `${s.rssi} dBm`),
    h("td", { class: "small" }, ago(s.last_seen)), h("td", { class: "small" }, s.paired_before ? "đã từng pair (node đã reset?)" : ""),
    h("td", {}, h("button", { onclick: () => { mac.value = s.mac; name.focus(); } }, "Dùng MAC này"))));
  $view.replaceChildren(h("h2", {}, "Thêm node"),
    h("div", { class: "card form" },
      h("p", { class: "muted small" }, "Node mới (chưa pair) khi cắm điện sẽ tự phát tín hiệu chờ pair. Nhập MAC của node (in trên nhãn hoặc xem log USB của node), đặt tên và khu vực rồi bấm Pair. Cửa sổ chờ: 10 phút."),
      h("label", {}, "MAC", mac), h("label", {}, "Tên node", name), h("label", {}, "Khu vực (zone)", zone),
      h("div", {}, h("button", { class: "primary", onclick: add }, "Pair")), err),
    h("h3", { style: "margin-top:16px" }, "Đang chờ pair"),
    h("div", { class: "card" }, pending.length ? h("table", {}, pending) : h("span", { class: "muted" }, "Không có.")),
    h("h3", { style: "margin-top:16px" }, "Node đang phát tín hiệu chờ pair (nghe được)"),
    h("div", { class: "card" }, seen.length ? h("table", {}, seen) : h("span", { class: "muted" }, "Chưa nghe thấy node nào.")));
}

// ------------------------------------------------------------------ node config editor
async function renderNodeConfig(id) {
  if (!S.meta) S.meta = await api("GET", "/api/meta");
  await loadOverview();
  const node = nodeOf(id);
  if (!node) { $view.replaceChildren(h("p", {}, "Node không tồn tại.")); return; }
  const cfg = await api("GET", `/api/nodes/${id}/config`);
  const types = S.meta.channel_types.filter(t => !t.disabled);
  const gpio = S.meta.gpio;
  const rsv = node.rsv || [];
  const err = h("div", { class: "errors" });
  const list = h("div");
  const nameIn = h("input", { value: node.name });
  const zoneIn = h("input", { value: node.zone });
  const repIn = h("input", { type: "number", min: 1, max: 3600, value: cfg.rep_s });
  const fsIn = h("input", { type: "number", min: 0, max: 86400, value: cfg.failsafe_s });

  function usedPins(except) {
    const u = new Set();
    cfg.channels.forEach(c => { if (c !== except) c.pins.forEach(p => u.add(p)); });
    return u;
  }
  function pinSelect(c, i, role) {
    const pool = role === "adc" ? gpio.adc1 : gpio.allowed;
    const used = usedPins(c);
    const sel = h("select", { onchange: () => { c.pins[i] = parseInt(sel.value, 10); draw(); } },
      h("option", { value: "" }, `— ${role} —`),
      pool.filter(p => !rsv.includes(p)).map(p => h("option", { value: p, selected: c.pins[i] === p,
        disabled: used.has(p) }, `GPIO${p}${used.has(p) ? " (đã dùng)" : ""}`)));
    return h("label", {}, `chân ${role}`, sel);
  }
  function chanCard(c) {
    const t = types.find(x => x.name === c.type) || types[0];
    while (c.pins.length < t.pins.length) c.pins.push(null);
    c.pins.length = t.pins.length;
    const typeSel = h("select", { onchange: () => {
      c.type = typeSel.value; c.options = {}; c.pins = [];
      const nt = types.find(x => x.name === c.type); c.entity.kind = nt.kinds[0]; draw(); } },
      types.map(x => h("option", { value: x.name, selected: x.name === c.type }, x.label)));
    const kindSel = h("select", { onchange: () => { c.entity.kind = kindSel.value; } },
      t.kinds.map(k => h("option", { value: k, selected: k === c.entity.kind }, k)));
    const optEls = Object.entries(t.options).map(([k, spec]) => {
      const inp = h("input", { type: "number", min: spec.min, max: spec.max,
        value: c.options[k] ?? spec.default, onchange: () => { c.options[k] = parseInt(inp.value, 10); } });
      return h("label", {}, spec.label || k, inp);
    });
    const ent = c.entity;
    const nm = h("input", { value: ent.name || "", placeholder: "Tên thiết bị", oninput: () => { ent.name = nm.value; } });
    const al = h("input", { value: (ent.aliases || []).join(", "), placeholder: "tên gọi khác, cách nhau dấu phẩy",
      oninput: () => { ent.aliases = al.value.split(",").map(s => s.trim()).filter(Boolean); } });
    const extra = [];
    if (c.type === "soil_cap" && ent.entity_id) extra.push(soilCalibration(c, ent.entity_id));
    if (c.type === "ir_tx" && ent.entity_id) extra.push(irEditor(ent.entity_id));
    return h("div", { class: "chan" },
      h("div", { class: "chan-head" }, h("b", {}, `#${c.ch_id}`), typeSel, nm,
        h("button", { class: "danger", onclick: () => { cfg.channels.splice(cfg.channels.indexOf(c), 1); draw(); } }, "Xoá")),
      h("div", { class: "opts" }, t.pins.map((role, i) => pinSelect(c, i, role)),
        h("label", {}, "loại thiết bị (kind)", kindSel), optEls,
        h("label", {}, "tên gọi khác (cho giọng nói)", al),
        h("label", {}, h("span", {}, h("input", { type: "checkbox", checked: ent.voice_enabled !== false,
          onchange: (e) => { ent.voice_enabled = e.target.checked; } }), " cho phép điều khiển bằng giọng nói")),
        h("label", {}, h("span", {}, h("input", { type: "checkbox", checked: !!ent.confirm_required,
          onchange: (e) => { ent.confirm_required = e.target.checked; } }), " yêu cầu xác nhận khi điều khiển"))),
      extra);
  }
  function draw() { list.replaceChildren(...cfg.channels.map(chanCard)); }
  const addBtn = h("button", { onclick: () => {
    const id = Math.max(0, ...cfg.channels.map(c => c.ch_id)) + 1;
    cfg.channels.push({ ch_id: id, type: "digital_out", pins: [], options: {},
      entity: { name: "", kind: "light", aliases: [], voice_enabled: true, confirm_required: false } });
    draw(); } }, "+ Thêm channel");
  const save = async () => {
    err.textContent = "";
    if (nameIn.value !== node.name || zoneIn.value !== node.zone)
      await api("PATCH", `/api/nodes/${id}`, { name: nameIn.value, zone: zoneIn.value });
    const body = { rep_s: parseInt(repIn.value, 10), failsafe_s: parseInt(fsIn.value, 10),
      channels: cfg.channels.map(c => ({ ...c, pins: c.pins.map(p => p === null ? -1 : p) })) };
    const r = await api("PUT", `/api/nodes/${id}/config`, body);
    if (r.ok) { toast(`Đã lưu config v${r.cfg_ver}, đang gửi xuống node…`); setTimeout(() => renderNodeConfig(id), 1500); }
    else err.textContent = (r.errors || []).join("\n");
  };
  draw();
  $view.replaceChildren(
    h("h2", {}, `Cấu hình: ${node.name}`),
    h("div", { class: "card", style: "margin-bottom:12px" },
      h("div", { class: "row" }, h("span", { class: "dot " + node.status }), node.mac, cfgTag(node),
        rsv.length ? h("span", { class: "muted small" }, `chân hệ thống của node: ${rsv.map(p => "GPIO" + p).join(", ")}`) : null),
      h("div", { class: "opts", style: "margin-top:8px" },
        h("label", {}, "Tên node", nameIn), h("label", {}, "Khu vực", zoneIn),
        h("label", {}, "Chu kỳ gửi dữ liệu (giây)", repIn),
        h("label", {}, "Failsafe khi mất kết nối (giây, 0 = tắt)", fsIn))),
    list, h("div", { class: "row" }, addBtn, h("button", { class: "primary", onclick: save }, "Lưu & áp dụng")), err,
    h("p", { class: "muted small" }, "Chỉ các chân hợp lệ của ESP32-S3 N16R8 được liệt kê. Cảm biến analog chỉ dùng được ADC1 (GPIO1–10). Sau khi lưu, node nhận config và tự khởi động lại."));
}
function soilCalibration(c, entityId) {
  const ent = S.overview.entities.find(e => e.entity_id === entityId);
  const raw = ent && ent.values.raw ? ent.values.raw.value : null;
  return h("div", { class: "row small", style: "margin-top:8px" }, `Hiệu chuẩn: raw hiện tại = ${raw ?? "?"}`,
    h("button", { disabled: raw === null, onclick: () => { c.options.dr = raw; toast("Đã đặt giá trị KHÔ, bấm Lưu"); } }, "Đặt làm KHÔ"),
    h("button", { disabled: raw === null, onclick: () => { c.options.wt = raw; toast("Đã đặt giá trị ƯỚT, bấm Lưu"); } }, "Đặt làm ƯỚT"));
}
function irEditor(entityId) {
  const box = h("div", { style: "margin-top:8px" }, h("span", { class: "muted small" }, "Đang tải nút IR…"));
  api("GET", `/api/entities/${encodeURIComponent(entityId)}/ir-buttons`).then(buttons => {
    const rows = buttons.map(b => ({ ...b }));
    const tbl = h("table");
    const redraw = () => tbl.replaceChildren(h("tr", {}, ["Nút", "Giao thức", "Mã (hex)", "Số bit", "Lặp", ""].map(t => h("th", {}, t))),
      rows.map(b => h("tr", {}, ["button", "proto", "code", "bits", "repeat"].map(k => h("td", {},
        h("input", { value: b[k] ?? "", style: "width:100%", oninput: (e) => { b[k] = ["bits", "repeat"].includes(k) ? parseInt(e.target.value || "0", 10) : e.target.value; } }))),
        h("td", {}, h("button", { onclick: () => { rows.splice(rows.indexOf(b), 1); redraw(); } }, "x")))));
    redraw();
    box.replaceChildren(h("b", { class: "small" }, "Nút IR (mã lấy từ nguồn kiểm chứng, ví dụ tài liệu IRremoteESP8266)"), tbl,
      h("div", { class: "row" },
        h("button", { onclick: () => { rows.push({ button: "power", proto: "NEC", code: "", bits: 32, repeat: 0 }); redraw(); } }, "+ nút"),
        h("button", { class: "primary", onclick: async () => {
          try { await api("PUT", `/api/entities/${encodeURIComponent(entityId)}/ir-buttons`, rows); toast("Đã lưu nút IR"); }
          catch (e) { toast(e.message); } } }, "Lưu nút IR")));
  });
  return box;
}

// ------------------------------------------------------------------ data / chart
async function renderData() {
  await loadOverview();
  const metrics = await api("GET", "/api/metrics");
  const ents = Object.fromEntries(S.overview.entities.map(e => [e.entity_id, e]));
  const sel = h("select", {}, metrics.filter(m => m.entity_id).map(m => {
    const e = ents[m.entity_id];
    return h("option", { value: m.id }, `${e ? e.zone + " › " + e.name : m.entity_id} › ${m.name}${m.unit ? " (" + m.unit + ")" : ""}`);
  }), h("optgroup", { label: "Hệ thống" }, metrics.filter(m => !m.entity_id).map(m => h("option", { value: m.id }, m.key))));
  const range = h("select", {}, [["15 phút", 900], ["1 giờ", 3600], ["6 giờ", 21600], ["24 giờ", 86400], ["7 ngày", 604800], ["30 ngày", 2592000]]
    .map(([l, s]) => h("option", { value: s, selected: s === 3600 }, l)));
  const canvas = h("canvas", { class: "chart" });
  const info = h("div", { class: "muted small" });
  const csv = h("a", { class: "btn" }, "Tải CSV (dữ liệu thô)");
  const load = async () => {
    const to = Date.now(), frm = to - parseInt(range.value, 10) * 1000;
    const d = await api("GET", `/api/history?metric=${sel.value}&frm=${frm}&to=${to}`);
    drawChart(canvas, d.points, frm, to, d.agg !== "raw");
    info.textContent = `${d.points.length} điểm · độ phân giải: ${d.agg}` + (d.gaps.length ? ` · ${d.gaps.length} khoảng mất dữ liệu được ghi nhận` : "");
    csv.href = `/api/export/csv?metric=${sel.value}&frm=${frm}&to=${to}`;
  };
  sel.onchange = load; range.onchange = load;
  $view.replaceChildren(h("h2", {}, "Dữ liệu"), h("div", { class: "row", style: "margin-bottom:8px" }, sel, range,
    h("button", { onclick: load }, "Làm mới"), csv), canvas, info,
    h("p", { class: "muted small" }, "Dữ liệu thô 1 giây giữ trong 48 giờ gần nhất; toàn bộ dữ liệu thô được lưu trữ dạng Parquet trong thư mục archive/ trên Pi (dùng cho phân tích, train mô hình)."));
  if (metrics.length) load();
}
function drawChart(canvas, pts, frm, to, band) {
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  canvas.width = W * dpr; canvas.height = H * dpr;
  const g = canvas.getContext("2d"); g.scale(dpr, dpr);
  const cs = getComputedStyle(document.documentElement);
  const fg = cs.getPropertyValue("--muted"), line = cs.getPropertyValue("--line"), acc = cs.getPropertyValue("--accent");
  g.clearRect(0, 0, W, H);
  const pad = { l: 50, r: 10, t: 10, b: 24 };
  const vals = pts.flatMap(p => band ? [p.lo, p.hi] : [p.v]).filter(v => v !== null && v !== undefined);
  if (!vals.length) { g.fillStyle = fg; g.fillText("Không có dữ liệu trong khoảng này", W / 2 - 90, H / 2); return; }
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (lo === hi) { lo -= 1; hi += 1; }
  const x = t => pad.l + (t - frm) / (to - frm) * (W - pad.l - pad.r);
  const y = v => H - pad.b - (v - lo) / (hi - lo) * (H - pad.t - pad.b);
  g.strokeStyle = line; g.fillStyle = fg; g.font = "11px system-ui"; g.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const v = lo + (hi - lo) * i / 4, yy = y(v);
    g.beginPath(); g.moveTo(pad.l, yy); g.lineTo(W - pad.r, yy); g.stroke();
    g.fillText((Math.round(v * 100) / 100).toString(), 4, yy + 4);
  }
  for (let i = 0; i <= 4; i++) {
    const t = frm + (to - frm) * i / 4;
    const d = new Date(t);
    const lbl = (to - frm) > 2 * 86400000 ? `${d.getDate()}/${d.getMonth() + 1}` : d.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" });
    g.fillText(lbl, x(t) - 14, H - 6);
  }
  if (band) {
    g.fillStyle = acc.trim() + "33"; g.beginPath();
    pts.forEach((p, i) => i ? g.lineTo(x(p.ts), y(p.hi)) : g.moveTo(x(p.ts), y(p.hi)));
    [...pts].reverse().forEach(p => g.lineTo(x(p.ts), y(p.lo)));
    g.closePath(); g.fill();
  }
  g.strokeStyle = acc; g.lineWidth = 1.5; g.beginPath();
  let prev = null;
  pts.forEach(p => {
    if (p.v === null) { prev = null; return; }
    const gap = prev && (p.ts - prev.ts) > Math.max(5000, (to - frm) / 200); // break the line on gaps
    if (!prev || gap) g.moveTo(x(p.ts), y(p.v)); else g.lineTo(x(p.ts), y(p.v));
    prev = p;
  });
  g.stroke();
}

// ------------------------------------------------------------------ system
function uplinkCard(u) {
  const c = u.config, st = u.status;
  const en = h("input", { type: "checkbox", checked: c.enabled });
  const host = h("input", { value: c.host });
  const port = h("input", { type: "number", min: 1, max: 65535, value: c.port, style: "width:100px" });
  const token = h("input", { type: "password", placeholder: c.token_set ? `đã lưu (${c.token}) — để trống nếu không đổi` : "dán access token của device gateway" });
  const iv = h("input", { type: "number", min: 1, max: 3600, value: c.interval_s, style: "width:100px" });
  const err = h("div", { class: "errors" });
  const save = async () => {
    err.textContent = "";
    try {
      await api("PUT", "/api/uplink", { enabled: en.checked, host: host.value, port: parseInt(port.value, 10),
        token: token.value || null, interval_s: parseInt(iv.value, 10) });
      toast("Đã lưu, đang kết nối lại…"); setTimeout(renderSystem, 2500);
    } catch (e) { err.textContent = e.message; }
  };
  const stTag = !c.enabled ? h("span", { class: "tag" }, "đang tắt")
    : st.connected ? h("span", { class: "tag ok" }, "đã kết nối") : h("span", { class: "tag bad" }, "chưa kết nối");
  const rows = u.mapping.map(m => h("tr", {}, h("td", {}, m.device), h("td", {}, m.name),
    h("td", { class: "small" }, m.keys.join(", ")), h("td", { class: "small" }, m.rpc.join(", "))));
  return h("div", { class: "card", style: "margin-bottom:12px" }, h("h3", {}, "Kết nối server (CoreIOT / ThingsBoard)"),
    h("div", { class: "row" }, stTag, st.last_error ? h("span", { class: "errors small" }, st.last_error) : null,
      st.connected ? h("span", { class: "muted small" }, `đã gửi ${st.published} bản tin · RPC nhận ${st.rpc_received}`) : null),
    h("p", { class: "muted small" }, "Trên CoreIOT: tạo một device, tick \"Is gateway\", copy access token dán vào đây. Mỗi node sẽ tự hiện thành một device con mang tên node. Thay đổi trạng thái gửi ngay; số liệu cảm biến gửi theo chu kỳ."),
    h("div", { class: "opts" },
      h("label", {}, h("span", {}, en, " bật gửi lên server")),
      h("label", {}, "Broker", host), h("label", {}, "Cổng", port),
      h("label", {}, "Access token (device gateway)", token), h("label", {}, "Chu kỳ gửi cảm biến (giây)", iv)),
    h("div", { class: "row", style: "margin-top:8px" }, h("button", { class: "primary", onclick: save }, "Lưu & kết nối")), err,
    rows.length ? h("details", { style: "margin-top:10px" }, h("summary", {}, "Key telemetry và lệnh RPC để tạo widget trên dashboard"),
      h("table", {}, h("tr", {}, ["Device trên server", "Thiết bị", "Key telemetry", "Lệnh RPC"].map(t => h("th", {}, t))), rows),
      h("p", { class: "muted small" }, "Widget Single Switch: Initial state = getState<KEY> (On khi kết quả True), Turn On = setState<KEY> với true, Turn Off = setState<KEY> với false.")) : null);
}

async function renderSystem() {
  const s = await api("GET", "/api/system");
  const uplink = await api("GET", "/api/uplink");
  const assistant = await api("GET", "/api/assistant/config");
  const bridges = s.bridges.map(b => {
    const ch = h("input", { type: "number", min: 1, max: 13, value: b.rf_channel, style: "width:70px" });
    return h("tr", {}, h("td", {}, `#${b.id}`), h("td", {}, h("span", { class: "dot " + (b.connected ? "online" : "offline") }), b.connected ? " đã kết nối" : " chưa kết nối"),
      h("td", { class: "small" }, b.port || "-", h("div", { class: "muted" }, b.mac || "")),
      h("td", { class: "small" }, `rx ${b.rx} · tx ${b.tx} · lỗi tx ${b.tx_fail}`),
      h("td", {}, h("div", { class: "row" }, ch, h("button", { onclick: async () => {
        if (!confirm("Đổi kênh RF? Các node online sẽ được báo chuyển kênh.")) return;
        const r = await api("PUT", `/api/system/bridges/${b.id}`, { rf_channel: parseInt(ch.value, 10) });
        toast(r.ok ? "Đã đổi kênh" : "Lỗi"); renderSystem(); } }, "Đổi kênh"))));
  });
  const st = s.storage;
  $view.replaceChildren(h("h2", {}, "Hệ thống"),
    h("div", { class: "card", style: "margin-bottom:12px" }, h("h3", {}, "Bridge ESP-NOW"),
      h("table", {}, h("tr", {}, ["", "Trạng thái", "Cổng / MAC", "Thống kê", "Kênh RF"].map(t => h("th", {}, t))), bridges),
      s.sim ? h("p", { class: "muted small" }, "Đang chạy CHẾ ĐỘ GIẢ LẬP (không dùng phần cứng).") : null),
    h("div", { class: "card", style: "margin-bottom:12px" }, h("h3", {}, "Lưu trữ"),
      h("table", {},
        h("tr", {}, h("td", {}, "Dữ liệu nóng (SQLite)"), h("td", {}, fmtBytes(st.telemetry_db))),
        h("tr", {}, h("td", {}, "Lưu trữ Parquet (archive/)"), h("td", {}, `${fmtBytes(st.archive)} · ${s.archived_hours} giờ đã lưu trữ`)),
        h("tr", {}, h("td", {}, "Backup cấu hình"), h("td", {}, fmtBytes(st.backup))),
        h("tr", {}, h("td", {}, "Ổ đĩa còn trống"), h("td", {}, `${fmtBytes(st.disk_free)} / ${fmtBytes(st.disk_total)}`)),
        h("tr", {}, h("td", {}, "Số mẫu đã ghi (lần chạy này)"), h("td", {}, s.rows_written)))),
    uplinkCard(uplink),
    assistantCard(assistant),
    h("div", { class: "card" }, h("h3", {}, "Phiên bản"), h("p", {}, `Gateway ${s.version}`),
      h("button", { onclick: async () => { await api("POST", "/api/auth/logout"); location.reload(); } }, "Đăng xuất")));
}

// ------------------------------------------------------------------ Violet (Gemini assistant)
// Microphone needs a secure context (HTTPS or localhost). Audio is captured as PCM,
// downsampled to 16 kHz mono and sent as WAV; the reply audio (Gemini TTS, WAV) is played back.
const V = { session: null, msgs: [], speak: true, busy: false, rec: null, player: null, unlocked: false };
try { V.speak = localStorage.getItem("violet_speak") !== "0"; } catch (e) { /* storage blocked */ }

function wavEncode(samples, rate) {
  const buf = new ArrayBuffer(44 + samples.length * 2), d = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) d.setUint8(o + i, s.charCodeAt(i)); };
  w(0, "RIFF"); d.setUint32(4, 36 + samples.length * 2, true); w(8, "WAVEfmt ");
  d.setUint32(16, 16, true); d.setUint16(20, 1, true); d.setUint16(22, 1, true);
  d.setUint32(24, rate, true); d.setUint32(28, rate * 2, true); d.setUint16(32, 2, true); d.setUint16(34, 16, true);
  w(36, "data"); d.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    d.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(buf);
}
function b64(bytes) {
  let s = ""; const n = 0x8000;
  for (let i = 0; i < bytes.length; i += n) s += String.fromCharCode.apply(null, bytes.subarray(i, i + n));
  return btoa(s);
}
function downsample(chunks, inRate, outRate) {
  const total = chunks.reduce((a, c) => a + c.length, 0), all = new Float32Array(total);
  let o = 0; chunks.forEach(c => { all.set(c, o); o += c.length; });
  if (inRate === outRate) return all;
  const ratio = inRate / outRate, out = new Float32Array(Math.floor(total / ratio));
  for (let i = 0; i < out.length; i++) {
    const a = Math.floor(i * ratio), b = Math.min(total, Math.floor((i + 1) * ratio));
    let sum = 0; for (let j = a; j < b; j++) sum += all[j];
    out[i] = sum / Math.max(1, b - a);
  }
  return out;
}
function unlockAudio() {  // iOS/Android: audio must be started from a user gesture once
  if (!V.player) V.player = new Audio();
  if (V.unlocked) return;
  V.player.src = "data:audio/wav;base64," + b64(wavEncode(new Float32Array(160), 16000));
  V.player.play().then(() => { V.unlocked = true; }).catch(() => {});
}
async function recStart() {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const src = ctx.createMediaStreamSource(stream), proc = ctx.createScriptProcessor(4096, 1, 1);
  const r = { stream, ctx, src, proc, chunks: [], rate: ctx.sampleRate, t0: Date.now() };
  proc.onaudioprocess = (e) => {
    const d = e.inputBuffer.getChannelData(0);
    r.chunks.push(new Float32Array(d));
    let s = 0; for (let i = 0; i < d.length; i += 8) s += d[i] * d[i];
    V.level = Math.sqrt(s / (d.length / 8));  // mic level for the HUD core
  };
  src.connect(proc); proc.connect(ctx.destination);
  r.timer = setTimeout(() => violetMic(), 30000);  // max 30 s
  V.rec = r;
}
function recStop() {
  const r = V.rec; V.rec = null;
  clearTimeout(r.timer);
  r.proc.disconnect(); r.src.disconnect(); r.stream.getTracks().forEach(t => t.stop()); r.ctx.close();
  const pcm = downsample(r.chunks, r.rate, 16000);
  return { b64: b64(wavEncode(pcm, 16000)), seconds: pcm.length / 16000 };
}
async function violetMic() {
  unlockAudio();
  if (V.busy) return;
  if (V.rec) {
    const a = recStop();
    if (a.seconds < 0.4) { toast("Ghi âm quá ngắn"); renderViolet(); return; }
    return violetSend(null, a.b64, `🎤 lệnh giọng nói (${a.seconds.toFixed(1)} s)`);
  }
  if (!window.isSecureContext || !navigator.mediaDevices) { toast("Mic cần HTTPS: dùng đường link https ở trên"); return; }
  try { await recStart(); } catch (e) { SFX.play("error"); toast("Không mở được mic: " + e.message); return; }
  SFX.play("listen");
  renderViolet();
}
function playReply(audio) {
  if (!audio) return;
  if (!V.player) V.player = new Audio();
  V.player.src = "data:audio/wav;base64," + audio;
  V.player.play().catch(() => toast("Trình duyệt chặn tự phát âm thanh, bấm mic một lần để cho phép"));
}
function browserSpeak(text) {  // last resort when Gemini TTS fails (e.g. free-tier 429)
  if (!window.speechSynthesis) return false;
  const u = new SpeechSynthesisUtterance(text);
  u.lang = "vi-VN";
  const vi = speechSynthesis.getVoices().find(v => v.lang && v.lang.toLowerCase().startsWith("vi"));
  if (vi) u.voice = vi;
  speechSynthesis.cancel(); speechSynthesis.speak(u);
  return true;
}
async function speakMsg(m) {  // text is shown first; the Gemini voice is fetched afterwards
  if (!V.speak || !m.text) return;
  m.speaking = true; renderViolet();
  let ok = false;
  try {
    const r = await api("POST", "/api/assistant/speak", { text: m.text });
    if (r.ok && r.audio) { playReply(r.audio); ok = true; } else if (!r.ok) m.tts_error = r.error;
  } catch (e) { m.tts_error = e.message; }
  if (!ok && browserSpeak(m.text)) m.tts_error = (m.tts_error || "lỗi") + " — dùng giọng của trình duyệt";
  m.speaking = false; renderViolet();
}
async function violetSend(text, audioB64, label) {
  V.busy = true;
  SFX.play("send");
  V.msgs.push({ who: "me", text: label || text });
  renderViolet();
  let msg = null, done = null;
  try {
    const r = await api("POST", "/api/assistant/turn", { session: V.session, text, audio_b64: audioB64 });
    done = r;
    if (r.session) V.session = r.session;
    if (!r.ok) { V.msgs.push({ who: "err", text: r.error }); SFX.play("error"); }
    else {
      SFX.play("reply");
      msg = { who: "violet", text: r.reply, actions: r.actions, pending: r.pending, ms: r.latency_ms, typing: true };
      V.msgs.push(msg);
    }
  } catch (e) { V.msgs.push({ who: "err", text: e.message }); SFX.play("error"); }
  V.busy = false;
  renderViolet();
  if (done) spotlightVoice(done.actions, done.pending);
  if (msg) speakMsg(msg);
}
async function violetConfirm(p, accept, msg) {
  unlockAudio();
  msg.pending = (msg.pending || []).filter(x => x !== p);
  V.busy = true; renderViolet();
  let m = null;
  try {
    const r = await api("POST", "/api/assistant/confirm", { session: V.session, pending_id: p.id, accept });
    m = r.ok ? { who: "violet", text: r.reply, actions: r.actions, typing: true } : { who: "err", text: r.error };
    V.msgs.push(m);
  } catch (e) { V.msgs.push({ who: "err", text: e.message }); }
  V.busy = false; renderViolet();
  if (m && m.who === "violet") { spotlightVoice(m.actions, []); speakMsg(m); }
}
// The 3D house (holo/blueprint) flies to the devices Violet just controlled for the user in this
// browser, or to the one she asks to confirm. Violet answers after the node confirmed (CMD_RESULT),
// so the caption shows a real outcome. Reads ("read") are not shown.
function spotlightVoice(actions, pending) {
  if (!H3.view || !H3.view.spotlight) return;
  const items = (actions || []).filter(a => a.action !== "read")
    .map(a => ({ entity_id: a.entity_id, action: a.action, value: a.value, kind: a.ok ? "ok" : "fail" }))
    .concat((pending || []).map(p => ({ entity_id: p.entity_id, action: p.action, kind: "ask" })));
  if (items.length) H3.view.spotlight(items);
}

// Theme switch in the top bar (Holo ⇄ Blueprint; not on the kiosk). Switching reloads the page:
// the theme decides which stylesheets load and how the 3D scene is built. The new theme goes in
// the URL too, so it still applies when localStorage is blocked.
function mountThemeSwitch() {
  if (KIOSK) return;
  const pick = (v) => {
    if (v === THEME) return;
    try { localStorage.setItem(THEME_KEY, v); } catch (e) { /* ignore: the URL carries it */ }
    const u = new URL(location.href);
    u.searchParams.set("theme", v);
    location.replace(u.href);
  };
  const btn = (v, label, title) => h("button", {
    type: "button", class: v === THEME ? "on" : null, "aria-pressed": String(v === THEME), title, onclick: () => pick(v),
  }, label);
  const sw = h("div", { class: "theme-sw", role: "group", "aria-label": "Giao diện", title: "Giao diện" },
    btn("holo", "Holo", "Giao diện hologram"), btn("blueprint", "Blueprint", "Giao diện bản vẽ kỹ thuật"));
  document.querySelector("header.top .status").before(sw);
}

const ACTION_TEXT = { turn_on: "Bật", turn_off: "Tắt", toggle: "Đảo", set_level: "Chỉnh mức", on_for: "Bật hẹn giờ", press: "Bấm", read: "Đọc" };

// 3D house (web/house3d.js + vendored Three.js). Loaded lazily, only when the Violet tab opens;
// the element is created once and moved between renders so the WebGL context survives.
// The Pi's own kiosk screen (KIOSK, see the top of the file) never loads it.
const H3 = { el: null, view: null, queued: false };
// The house layout (land + rooms) is shared through the gateway; `client` tells this tab's own saves
// apart from other browsers' in the "house.layout" WebSocket event.
const HOUSE_LAYOUT = {
  client: Math.random().toString(36).slice(2, 12),
  load: () => api("GET", "/api/house/layout"),
  save: (house) => api("PUT", "/api/house/layout", { ...house, client: HOUSE_LAYOUT.client }),
};
function houseEl() {
  if (H3.el) { if (H3.view) H3.view.resume(); return H3.el; }
  H3.el = h("div", { class: "house3d" }, h("div", { class: "h3-msg" }, "Đang tải mô hình 3D…"));
  (async () => {
    try {
      if (!S.overview) await loadOverview();
      const mod = await import("/static/house3d.js");
      H3.view = mod.createHouse(H3.el, { command: houseCommand, style: THEME, sfx: FX ? SFX : null, layout: HOUSE_LAYOUT });
      H3.view.update(S.overview);
    } catch (e) {
      console.error(e);
      H3.el.replaceChildren(h("div", { class: "h3-msg" }, "Không hiển thị được mô hình 3D trên thiết bị này (cần WebGL). " + e.message));
    }
  })();
  return H3.el;
}
function houseUpdate() {  // coalesce bursts of state.changed into one refresh per frame
  if (!H3.view || H3.queued) return;
  H3.queued = true;
  requestAnimationFrame(() => { H3.queued = false; H3.view.update(S.overview); });
}
async function houseCommand(ent, action, params) {
  if (ent.confirm_required && !confirm(`Xác nhận: ${ACTION_TEXT[action] || action} "${ent.name}"?`)) return { ok: false };
  try {
    const out = await api("POST", `/api/entities/${encodeURIComponent(ent.entity_id)}/command`,
      { action, params: params || {}, confirmed: true });
    if (!out.ok) toast(`${ent.name}: ${out.error}`);
    return out;
  } catch (e) { toast(`Lỗi: ${e.message}`); return { ok: false, error: e.message }; }
}

async function renderViolet() { return FX ? renderVioletHolo() : renderVioletClassic(); }

// ---- Violet, HUD theme: an animated "AI core" + terminal-style transcript (same data and actions)
const HUD_STATUS = { idle: "SẴN SÀNG", listen: "ĐANG NGHE", think: "ĐANG XỬ LÝ", speak: "ĐANG TRẢ LỜI" };
function hudCore() {
  if (V.coreEl) return V.coreEl;  // built once: CSS animations keep running across re-renders
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 200 200");
  const c = (r, cls, extra) => {
    const e = document.createElementNS(ns, "circle");
    Object.entries(Object.assign({ cx: 100, cy: 100, r, class: cls }, extra || {})).forEach(([k, v]) => e.setAttribute(k, v));
    svg.append(e); return e;
  };
  const defs = document.createElementNS(ns, "defs");
  defs.innerHTML = '<radialGradient id="hudGlow"><stop offset="0" stop-color="#e9fbff" stop-opacity=".95"/>' +
    '<stop offset=".35" stop-color="#5fd4ff" stop-opacity=".55"/><stop offset="1" stop-color="#1a6dff" stop-opacity="0"/></radialGradient>';
  svg.append(defs);
  c(99, "ring faint"); c(96, "ring ticks spin"); c(88, "ring dash spin-rev"); c(80, "ring seg spin-mid");
  c(71, "ring faint"); c(64, "ring arc spin-fast"); c(56, "ring thin spin-rev");
  c(44, "core", { fill: "url(#hudGlow)" }); c(12, "core-in");
  const wrap = h("div", { class: "hud-core", "data-state": "idle" }, svg,
    h("div", { class: "hud-name" }, h("b", {}, "VIOLET"), V.coreStatus = h("span", { class: "hud-status" }, HUD_STATUS.idle)));
  V.coreEl = wrap;
  return wrap;
}
function hudTick() {
  const el = V.coreEl;
  if (!el || !el.isConnected) { V.hudRaf = null; return; }
  const now = performance.now();
  const speaking = (V.player && !V.player.paused && !V.player.ended) || (window.speechSynthesis && speechSynthesis.speaking);
  const state = V.rec ? "listen" : V.busy ? "think" : speaking ? "speak" : "idle";
  let lvl = 0.05 + 0.03 * Math.sin(now / 900);
  if (V.rec) lvl = Math.min(1, (V.level || 0) * 9);
  else if (speaking) lvl = 0.45 + 0.35 * Math.sin(now / 85) * Math.sin(now / 240);   // no analyser: keeps audio untouched
  else if (V.busy) lvl = 0.25 + 0.12 * Math.sin(now / 140);
  V.lvl = (V.lvl || 0) * 0.7 + lvl * 0.3;
  el.style.setProperty("--lvl", V.lvl.toFixed(3));
  if (el.dataset.state !== state) { el.dataset.state = state; V.coreStatus.textContent = HUD_STATUS[state]; }
  if (V.clockEl && now - (V.clockAt || 0) > 1000) {
    V.clockAt = now;
    V.clockEl.textContent = new Date().toLocaleTimeString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", hour12: false });
  }
  V.hudRaf = requestAnimationFrame(hudTick);
}
function hudType(m, span, caret) {  // typewriter for the newest reply
  if (m.shown === undefined) m.shown = 0;
  m.el = span; m.caret = caret;
  if (m.timer) return;
  m.timer = setInterval(() => {
    m.shown = Math.min(m.text.length, m.shown + 2);
    if (m.el) m.el.textContent = m.text.slice(0, m.shown);
    if (m.shown >= m.text.length) {
      clearInterval(m.timer); m.timer = null; m.typing = false;
      if (m.caret) m.caret.remove();
    }
    const log = document.querySelector(".hud-log");
    if (log) log.scrollTop = log.scrollHeight;
  }, 18);
}
async function renderVioletHolo() {
  if (!V.cfg) { try { V.cfg = await api("GET", "/api/assistant/config"); } catch (e) { return; } }
  if (!S.overview) { try { await loadOverview(); } catch (e) { /* stats stay empty */ } }
  const secure = window.isSecureContext;
  const httpsUrl = `https://${location.hostname}:${V.cfg.https_port}/#/violet`;
  const lines = [];
  for (const m of V.msgs) {
    if (m.who === "me") lines.push(h("div", { class: "hud-line me" }, h("span", { class: "hud-tag" }, "BẠN"), h("span", {}, m.text)));
    else if (m.who === "err") lines.push(h("div", { class: "hud-line err" }, h("span", { class: "hud-tag" }, "LỖI"), h("span", {}, m.text)));
    else {
      const span = h("span", { class: "txt" }, m.typing ? m.text.slice(0, m.shown || 0) : m.text);
      const caret = m.typing ? h("i", { class: "caret" }) : null;
      lines.push(h("div", { class: "hud-line ai" }, h("span", { class: "hud-tag" }, "VIOLET"), span, caret));
      if (m.typing) hudType(m, span, caret);
      (m.actions || []).forEach(a => lines.push(h("div", { class: "hud-act " + (a.ok ? "ok" : "bad") },
        `${a.ok ? "[ OK ]" : "[LỖI]"} ${ACTION_TEXT[a.action] || a.action} ${a.name}${a.error ? " — " + a.error : ""}`)));
      (m.pending || []).forEach(p => lines.push(h("div", { class: "hud-act warn" }, `[ ? ] Xác nhận ${ACTION_TEXT[p.action] || p.action} ${p.name}`,
        h("button", { class: "hud-btn primary", onclick: () => violetConfirm(p, true, m) }, "XÁC NHẬN"),
        h("button", { class: "hud-btn", onclick: () => violetConfirm(p, false, m) }, "HUỶ"))));
      const meta = [m.ms ? `${(m.ms / 1000).toFixed(1)} s` : null, m.speaking ? "đang tạo giọng…" : null,
        m.tts_error ? `không đọc được: ${m.tts_error}` : null].filter(Boolean).join(" · ");
      if (meta) lines.push(h("div", { class: "hud-meta" }, meta));
    }
  }
  if (!V.msgs.length) lines.push(h("div", { class: "hud-line ai" }, h("span", { class: "hud-tag" }, "VIOLET"),
    h("span", { class: "txt" }, "Hệ thống sẵn sàng. Bấm mic rồi nói, ví dụ \"bật đèn phòng ngủ\", \"phòng khách bao nhiêu độ?\", hoặc hỏi bất cứ điều gì.")));
  if (V.busy) lines.push(h("div", { class: "hud-line think" }, h("span", { class: "hud-tag" }, "VIOLET"), h("span", {}, "đang xử lý"), h("i", { class: "dots" })));
  const log = h("div", { class: "hud-log" }, lines);
  const input = h("input", { class: "hud-in", placeholder: "Nhập lệnh hoặc câu hỏi…", disabled: V.busy });
  const send = () => { const t = input.value.trim(); if (t) { unlockAudio(); violetSend(t, null); } };
  input.addEventListener("keydown", e => { if (e.key === "Enter") send(); });
  const mic = h("button", { class: "hud-mic" + (V.rec ? " rec" : ""), disabled: V.busy, onclick: violetMic,
    title: V.rec ? "Bấm để dừng và gửi" : "Bấm để nói" }, V.rec ? "■" : "🎤");
  const ov = S.overview || { nodes: [], entities: [] };
  const online = ov.nodes.filter(n => n.status === "online").length;
  V.clockEl = h("span", {}, new Date().toLocaleTimeString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", hour12: false }));
  const stats = h("div", { class: "hud-stats" },
    h("span", {}, `NODE ${online}/${ov.nodes.length} ONLINE`), h("span", {}, `${ov.entities.length} THIẾT BỊ`), V.clockEl);
  const panel = h("div", { class: "hud-panel" }, hudCore(), stats, log,
    h("div", { class: "hud-input" }, mic, input, h("button", { class: "hud-btn", onclick: send, disabled: V.busy }, "GỬI")),
    h("div", { class: "hud-opts" },
      h("label", {}, h("input", { type: "checkbox", checked: V.speak, onchange: (e) => {
        V.speak = e.target.checked; try { localStorage.setItem("violet_speak", V.speak ? "1" : "0"); } catch (x) { /* ignore */ } } }), " đọc trả lời"),
      h("button", { class: "hud-btn", onclick: () => { V.msgs = []; V.session = null; renderViolet(); } }, "PHIÊN MỚI"),
      V.rec ? h("span", { class: "hud-rec" }, "● ĐANG GHI ÂM — bấm ■ để gửi (tối đa 30 giây)") : null));
  $view.replaceChildren(...[
    !V.cfg.config.api_key_set ? h("div", { class: "card errors", style: "margin-bottom:8px" }, "Chưa nhập Gemini API key. Vào trang ", h("a", { href: "#/system" }, "Hệ thống"), " để cài đặt.") : null,
    !secure ? h("div", { class: "card small", style: "margin-bottom:8px" }, "Mic cần HTTPS: mở ", h("a", { href: httpsUrl }, httpsUrl),
      " (lần đầu chấp nhận chứng chỉ tự ký). Ở trang này bạn vẫn gõ chữ được.") : null,
    h("div", { class: KIOSK ? "violet-layout holo kiosk" : "violet-layout holo" }, KIOSK ? null : houseEl(), panel)].filter(Boolean));
  log.scrollTop = log.scrollHeight;
  if (H3.view) H3.view.resume();
  if (!V.hudRaf) V.hudRaf = requestAnimationFrame(hudTick);
  if (!V.busy && !V.rec) input.focus({ preventScroll: true });
}

async function renderVioletClassic() {
  if (!V.cfg) { try { V.cfg = await api("GET", "/api/assistant/config"); } catch (e) { return; } }
  const secure = window.isSecureContext;
  const httpsUrl = `https://${location.hostname}:${V.cfg.https_port}/#/violet`;
  const bubbles = V.msgs.map(m => {
    if (m.who === "me") return h("div", { class: "bubble me" }, m.text);
    if (m.who === "err") return h("div", { class: "bubble err" }, m.text);
    return h("div", { class: "bubble violet" }, h("div", {}, m.text),
      (m.actions || []).map(a => h("div", { class: "small " + (a.ok ? "ok-text" : "errors") },
        `${a.ok ? "✓" : "✗"} ${ACTION_TEXT[a.action] || a.action} ${a.name}${a.error ? " — " + a.error : ""}`)),
      (m.pending || []).map(p => h("div", { class: "row", style: "margin-top:6px" },
        h("span", { class: "small" }, `Xác nhận ${ACTION_TEXT[p.action] || p.action} ${p.name}?`),
        h("button", { class: "primary", onclick: () => violetConfirm(p, true, m) }, "Xác nhận"),
        h("button", { onclick: () => violetConfirm(p, false, m) }, "Huỷ"))),
      m.speaking ? h("div", { class: "muted small" }, "🔊 đang tạo giọng…") : null,
      m.ms ? h("div", { class: "muted small" }, `${(m.ms / 1000).toFixed(1)} s`) : null,
      m.tts_error ? h("div", { class: "muted small" }, `(không đọc được: ${m.tts_error})`) : null);
  });
  if (V.busy) bubbles.push(h("div", { class: "bubble violet muted" }, "Violet đang xử lý…"));
  const input = h("input", { placeholder: "Nhập câu hỏi hoặc lệnh…", style: "flex:1", disabled: V.busy });
  const send = () => { const t = input.value.trim(); if (t) { unlockAudio(); violetSend(t, null); } };
  input.addEventListener("keydown", e => { if (e.key === "Enter") send(); });
  const mic = h("button", { class: "mic" + (V.rec ? " rec" : ""), disabled: V.busy, onclick: violetMic,
    title: V.rec ? "Bấm để dừng và gửi" : "Bấm để nói" }, V.rec ? "■" : "🎤");
  const chat = h("div", { class: "chat" }, V.msgs.length ? bubbles :
    h("p", { class: "muted" }, "Chào bạn, mình là Violet. Bấm mic rồi nói, ví dụ: \"bật đèn phòng ngủ\", \"phòng khách đang bao nhiêu độ?\", hoặc hỏi bất cứ điều gì."));
  $view.replaceChildren(...[  // filter: replaceChildren would print "null" for empty slots
    h("h2", {}, "Violet — trợ lý thông minh"),
    !V.cfg.config.api_key_set ? h("div", { class: "card errors", style: "margin-bottom:8px" }, "Chưa nhập Gemini API key. Vào trang ", h("a", { href: "#/system" }, "Hệ thống"), " để cài đặt.") : null,
    !secure ? h("div", { class: "card", style: "margin-bottom:8px" }, "Trình duyệt chỉ cho dùng mic trên HTTPS. Mở ",
      h("a", { href: httpsUrl }, httpsUrl), " (lần đầu bấm \"Nâng cao → Vẫn truy cập\" để chấp nhận chứng chỉ tự ký). Ở trang này bạn vẫn gõ chữ được.") : null,
    h("div", { class: KIOSK ? "violet-layout kiosk" : "violet-layout" },
      KIOSK ? null : houseEl(),
      h("div", { class: "violet-chat" }, ...[
        chat,
        h("div", { class: "row violet-bar" }, mic, input, h("button", { onclick: send, disabled: V.busy }, "Gửi"),
          h("label", { class: "small" }, h("input", { type: "checkbox", checked: V.speak, onchange: (e) => {
            V.speak = e.target.checked; try { localStorage.setItem("violet_speak", V.speak ? "1" : "0"); } catch (x) { /* ignore */ } } }), " đọc"),
          h("button", { onclick: () => { V.msgs = []; V.session = null; renderViolet(); } }, "Mới")),
        V.rec ? h("p", { class: "muted small" }, "Đang ghi âm… bấm ■ để gửi (tối đa 30 giây).") : null].filter(Boolean)))].filter(Boolean));
  if (H3.view) H3.view.resume();
  chat.scrollTop = chat.scrollHeight;
  if (!V.busy && !V.rec) input.focus({ preventScroll: true });
}

const GEMINI_VOICES = ["Zephyr", "Puck", "Charon", "Kore", "Fenrir", "Leda", "Orus", "Aoede", "Callirrhoe", "Autonoe",
  "Enceladus", "Iapetus", "Umbriel", "Algieba", "Despina", "Erinome", "Algenib", "Rasalgethi", "Laomedeia", "Achernar",
  "Alnilam", "Schedar", "Gacrux", "Pulcherrima", "Achird", "Zubenelgenubi", "Vindemiatrix", "Sadachbia", "Sadaltager", "Sulafat"];
function assistantCard(a) {
  const c = a.config;
  const key = h("input", { type: "password", placeholder: c.api_key_set ? `đã lưu (${c.api_key}) — để trống nếu không đổi` : "dán Gemini API key (aistudio.google.com)" });
  const model = h("input", { value: c.model }), tts = h("input", { value: c.tts_model });
  const fbModel = h("input", { value: c.fallback_model || "" }), fbTts = h("input", { value: c.fallback_tts_model || "" });
  const voice = h("select", {}, GEMINI_VOICES.map(v => h("option", { value: v, selected: v === c.voice }, v)));
  const think = h("select", {}, ["low", "medium", "high"].map(v => h("option", { value: v, selected: v === c.thinking_level }, v)));
  const ttsOn = h("input", { type: "checkbox", checked: c.tts_enabled });
  const err = h("div", { class: "errors" });
  const save = async () => {
    err.textContent = "";
    try {
      await api("PUT", "/api/assistant/config", { api_key: key.value || null, model: model.value, tts_model: tts.value,
        voice: voice.value, thinking_level: think.value, tts_enabled: ttsOn.checked,
        fallback_model: fbModel.value, fallback_tts_model: fbTts.value });
      V.cfg = null; toast("Đã lưu cài đặt Violet"); renderSystem();
    } catch (e) { err.textContent = e.message; }
  };
  const test = async () => {
    try {
      unlockAudio();
      const r = await api("POST", "/api/assistant/turn", { text: "Xin chào, bạn là ai?" });
      if (!r.ok) { err.textContent = r.error; return; }
      toast(`Violet (${(r.latency_ms / 1000).toFixed(1)} s, ${r.model}): ${r.reply}`, 6000);
      const s = await api("POST", "/api/assistant/speak", { text: r.reply });
      if (s.ok && s.audio) playReply(s.audio); else if (!s.ok) err.textContent = "Giọng đọc lỗi: " + s.error;
    } catch (e) { err.textContent = e.message; }
  };
  return h("div", { class: "card", style: "margin-bottom:12px" }, h("h3", {}, "Trợ lý Violet (Google Gemini)"),
    h("p", { class: "muted small" }, "Lấy API key miễn phí tại aistudio.google.com. Ghi âm và trạng thái nhà được gửi lên Google để xử lý (gói miễn phí: Google có thể dùng dữ liệu để cải thiện sản phẩm)."),
    h("div", { class: "opts" }, h("label", {}, "Gemini API key", key), h("label", {}, "Model hội thoại (chính)", model),
      h("label", {}, "Model hội thoại dự phòng (khi quá tải)", fbModel),
      h("label", {}, "Model giọng đọc (TTS)", tts), h("label", {}, "Model giọng đọc dự phòng", fbTts),
      h("label", {}, "Giọng", voice), h("label", {}, "Mức suy nghĩ", think),
      h("label", {}, h("span", {}, ttsOn, " trả lời bằng giọng nói"))),
    h("div", { class: "row", style: "margin-top:8px" }, h("button", { class: "primary", onclick: save }, "Lưu"),
      h("button", { onclick: test, disabled: !c.api_key_set }, "Thử"), h("a", { class: "btn", href: "#/violet" }, "Mở Violet")), err);
}

// ------------------------------------------------------------------ boot
(async function boot() {
  mountThemeSwitch();
  const st = await (await fetch("/api/auth/status")).json();
  if (!st.user) { renderLogin(); return; }
  S.user = st.user;
  connectWs();
  await route();
})();
