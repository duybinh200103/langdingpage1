'use strict';
// Hàm dùng chung cho 3 trang
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => (Math.round(n || 0)).toLocaleString('vi-VN') + ' đ';
const TB_CENTER = [20.4463, 106.3366]; // TP Thái Bình

async function api(path, body, token) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  let r;
  try { r = await fetch(path, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined }); }
  catch (e) { throw new Error('Không kết nối được máy chủ, kiểm tra mạng'); }
  let d = {}; try { d = await r.json(); } catch (e) {}
  if (!r.ok) { const err = new Error(d.error || 'Có lỗi xảy ra'); err.status = r.status; throw err; }
  return d;
}

// Nhận thông báo trực tiếp từ máy chủ, tự kết nối lại khi rớt mạng
function listen(url, onMsg) {
  let es, stop = false;
  const open = () => { if (stop) return; es = new EventSource(url); es.onmessage = e => { try { onMsg(JSON.parse(e.data)); } catch (err) {} }; es.onerror = () => { es.close(); setTimeout(open, 4000); }; };
  open(); return () => { stop = true; es && es.close(); };
}

function toast(msg, bad) {
  let box = $('#toasts'); if (!box) { box = document.createElement('div'); box.id = 'toasts'; document.body.appendChild(box); }
  const d = document.createElement('div'); d.className = 'toast' + (bad ? ' bad' : ''); d.textContent = msg; box.appendChild(d);
  setTimeout(() => d.remove(), 4200);
}

function kmBetween(a, b) { const R = 6371, r = x => x * Math.PI / 180; const dLa = r(b[0] - a[0]), dLo = r(b[1] - a[1]); const h = Math.sin(dLa / 2) ** 2 + Math.cos(r(a[0])) * Math.cos(r(b[0])) * Math.sin(dLo / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); }

function makeMap(el, center = TB_CENTER, zoom = 13) {
  const m = L.map(el, { zoomControl: false, attributionControl: true }).setView(center, zoom);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(m);
  return m;
}
const pin = (cls, label = '') => L.divIcon({ className: '', html: `<div class="pin ${cls}">${label}</div>`, iconSize: [30, 40], iconAnchor: [15, 40] });
const carIcon = (cls = '') => L.divIcon({ className: '', html: `<div class="car ${cls}"><svg viewBox="0 0 24 24"><path d="M5 11l1.5-4.5A2 2 0 0 1 8.4 5h7.2a2 2 0 0 1 1.9 1.5L19 11h1a1 1 0 0 1 1 1v5h-2v2h-3v-2H8v2H5v-2H3v-5a1 1 0 0 1 1-1zm2.1 0h9.8l-1-3.2a1 1 0 0 0-1-.8H9.1a1 1 0 0 0-1 .8zM7 15a1.3 1.3 0 1 0 0-2.6A1.3 1.3 0 0 0 7 15zm10 0a1.3 1.3 0 1 0 0-2.6 1.3 1.3 0 0 0 0 2.6z"/></svg></div>`, iconSize: [34, 34], iconAnchor: [17, 17] });

function getPosition(opts = {}) {
  return new Promise((ok, fail) => {
    if (!navigator.geolocation) return fail(new Error('Máy không hỗ trợ định vị'));
    navigator.geolocation.getCurrentPosition(p => ok([p.coords.latitude, p.coords.longitude]), e => fail(new Error(geoErr(e))), { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000, ...opts });
  });
}
function geoErr(e) {
  if (!window.isSecureContext) return 'Định vị chỉ hoạt động khi trang chạy bằng https';
  return { 1: 'Bạn chưa cho phép truy cập vị trí. Hãy bật trong cài đặt trình duyệt', 2: 'Không xác định được vị trí, hãy bật GPS', 3: 'Lấy vị trí quá lâu, thử lại' }[e && e.code] || 'Không lấy được vị trí';
}

const STATUS = {
  searching: ['Đang tìm xe', 'wait'], accepted: ['Bác tài đã nhận chuyến', 'ok'], arriving: ['Bác tài đang đến đón', 'ok'],
  picked: ['Đang trên đường', 'ok'], done: ['Hoàn thành', 'done'], cancelled: ['Đã hủy', 'bad'], expired: ['Không có xe nhận', 'bad']
};
const fmtTime = t => new Date(t).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
const mapsLink = (lat, lng) => `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`;

// Âm báo khi có chuyến mới (cần người dùng chạm màn hình trước một lần)
let AC = null;
function unlockSound() { try { AC = AC || new (window.AudioContext || window.webkitAudioContext)(); if (AC.state === 'suspended') AC.resume(); } catch (e) {} }
function ding() {
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
  if (!AC) return;
  [880, 1175, 1568].forEach((f, i) => { const o = AC.createOscillator(), g = AC.createGain(), t = AC.currentTime + i * 0.16; o.frequency.value = f; g.gain.setValueAtTime(0.15, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.3); o.connect(g).connect(AC.destination); o.start(t); o.stop(t + 0.32); });
}
