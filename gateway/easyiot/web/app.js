// EASYIoT web UI — vanilla JS, no build step, no CDN (runs offline on the Pi).
// Rule (spec §12.1): never show "phantom" state. Values only come from the node
// (DATA records / CMD_RESULT), controls show "pending" until the node confirms.
"use strict";

const S = { overview: null, meta: null, ws: null, route: "", user: null, wsOk: false };
const $view = document.getElementById("view");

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
  refreshTimer = setTimeout(async () => { refreshTimer = null; await loadOverview(); scheduleRender(); }, 400);
}
function onEvent(e) {
  if (!S.overview) return;
  if (e.topic === "state.changed" && e.entity_id) {
    const ent = S.overview.entities.find(x => x.entity_id === e.entity_id);
    if (ent) { ent.values[e.metric] = { value: e.value, ts: e.ts_value }; scheduleRender(); }
  } else if (e.topic === "telemetry") {
    const n = nodeOf(e.node_id); if (n) { n.last_rx = e.ts; n.backlog = e.backlog; }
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
  proc.onaudioprocess = (e) => r.chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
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
  try { await recStart(); } catch (e) { toast("Không mở được mic: " + e.message); return; }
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
  V.msgs.push({ who: "me", text: label || text });
  renderViolet();
  let msg = null;
  try {
    const r = await api("POST", "/api/assistant/turn", { session: V.session, text, audio_b64: audioB64 });
    if (r.session) V.session = r.session;
    if (!r.ok) V.msgs.push({ who: "err", text: r.error });
    else {
      msg = { who: "violet", text: r.reply, actions: r.actions, pending: r.pending, ms: r.latency_ms };
      V.msgs.push(msg);
    }
  } catch (e) { V.msgs.push({ who: "err", text: e.message }); }
  V.busy = false;
  renderViolet();
  if (msg) speakMsg(msg);
}
async function violetConfirm(p, accept, msg) {
  unlockAudio();
  msg.pending = (msg.pending || []).filter(x => x !== p);
  V.busy = true; renderViolet();
  let m = null;
  try {
    const r = await api("POST", "/api/assistant/confirm", { session: V.session, pending_id: p.id, accept });
    m = r.ok ? { who: "violet", text: r.reply, actions: r.actions } : { who: "err", text: r.error };
    V.msgs.push(m);
  } catch (e) { V.msgs.push({ who: "err", text: e.message }); }
  V.busy = false; renderViolet();
  if (m && m.who === "violet") speakMsg(m);
}
const ACTION_TEXT = { turn_on: "Bật", turn_off: "Tắt", toggle: "Đảo", set_level: "Chỉnh mức", on_for: "Bật hẹn giờ", press: "Bấm", read: "Đọc" };
async function renderViolet() {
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
    chat,
    h("div", { class: "row violet-bar" }, mic, input, h("button", { onclick: send, disabled: V.busy }, "Gửi"),
      h("label", { class: "small" }, h("input", { type: "checkbox", checked: V.speak, onchange: (e) => {
        V.speak = e.target.checked; try { localStorage.setItem("violet_speak", V.speak ? "1" : "0"); } catch (x) { /* ignore */ } } }), " đọc"),
      h("button", { onclick: () => { V.msgs = []; V.session = null; renderViolet(); } }, "Mới")),
    V.rec ? h("p", { class: "muted small" }, "Đang ghi âm… bấm ■ để gửi (tối đa 30 giây).") : null].filter(Boolean));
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
  const st = await (await fetch("/api/auth/status")).json();
  if (!st.user) { renderLogin(); return; }
  S.user = st.user;
  connectWs();
  await route();
})();
