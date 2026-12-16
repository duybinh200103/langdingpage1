'use strict';
// Máy chủ đặt xe ghép: không cần thư viện ngoài, chỉ cần Node.js 22.5 trở lên.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = +process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUB = path.join(__dirname, 'public');
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------- Cơ sở dữ liệu ----------------
const db = new DatabaseSync(path.join(DATA_DIR, 'xeghep.db'));
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS drivers (
  id INTEGER PRIMARY KEY, name TEXT, phone TEXT UNIQUE, pin TEXT, car TEXT, plate TEXT, seats INTEGER,
  status TEXT DEFAULT 'pending', online INTEGER DEFAULT 0, lat REAL, lng REAL, loc_at INTEGER,
  token TEXT, debt INTEGER DEFAULT 0, paid INTEGER DEFAULT 0, created_at INTEGER);
CREATE TABLE IF NOT EXISTS trips (
  id INTEGER PRIMARY KEY, code TEXT UNIQUE, rider_name TEXT, rider_phone TEXT,
  pickup_addr TEXT, pickup_lat REAL, pickup_lng REAL, drop_addr TEXT, drop_lat REAL, drop_lng REAL,
  km REAL, seats INTEGER, mode TEXT, per_seat INTEGER, price INTEGER, commission INTEGER,
  note TEXT, pickup_at INTEGER, status TEXT, driver_id INTEGER, cancel_by TEXT,
  created_at INTEGER, updated_at INTEGER);
CREATE INDEX IF NOT EXISTS trips_status ON trips(status);
CREATE INDEX IF NOT EXISTS trips_driver ON trips(driver_id);
CREATE TABLE IF NOT EXISTS payments (id INTEGER PRIMARY KEY, driver_id INTEGER, amount INTEGER, note TEXT, created_at INTEGER);
`);

const DEFAULTS = {
  app_name: 'Xe Ghép Thái Bình', hotline: '',
  radius_km: 20, commission_pct: 10,
  ghep_per_km: 1700, ghep_min: 50000, bao_per_km: 8000, bao_min: 150000,
  road_factor: 1.25, search_minutes: 10, debt_limit: 500000
};
const NUM_KEYS = Object.keys(DEFAULTS).filter(k => typeof DEFAULTS[k] === 'number');
function settings() {
  const s = { ...DEFAULTS };
  for (const r of db.prepare('SELECT key, value FROM settings').all()) if (r.key in DEFAULTS) s[r.key] = NUM_KEYS.includes(r.key) ? Number(r.value) : r.value;
  return s;
}
const getSetting = k => (db.prepare('SELECT value FROM settings WHERE key=?').get(k) || {}).value;
const setSetting = (k, v) => db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));

// ---------------- Tiện ích ----------------
const now = () => Date.now();
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : NaN; };
function bad(msg, status = 400) { const e = new Error(msg); e.status = status; throw e; }
function normPhone(p) { p = str(p, 20).replace(/[\s.\-()]/g, ''); if (p.startsWith('+84')) p = '0' + p.slice(3); else if (/^84\d{9}$/.test(p)) p = '0' + p.slice(2); return p; }
function needPhone(p) { p = normPhone(p); if (!/^0\d{9}$/.test(p)) bad('Số điện thoại không hợp lệ (10 số, bắt đầu bằng 0)'); return p; }
function needLatLng(lat, lng, what) { lat = num(lat); lng = num(lng); if (!(lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180)) bad(`Chưa có vị trí ${what}`); return { lat, lng }; }
function dist(aLat, aLng, bLat, bLng) { const R = 6371, r = x => x * Math.PI / 180; const dLa = r(bLat - aLat), dLo = r(bLng - aLng); const h = Math.sin(dLa / 2) ** 2 + Math.cos(r(aLat)) * Math.cos(r(bLat)) * Math.sin(dLo / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); }
const round1k = n => Math.round(n / 1000) * 1000;
const round100 = n => Math.round(n / 100) * 100;
function hashPin(pin) { const salt = crypto.randomBytes(16).toString('hex'); return salt + ':' + crypto.scryptSync(pin, salt, 32).toString('hex'); }
function checkPin(pin, stored) { const [salt, h] = String(stored || '').split(':'); if (!salt || !h) return false; const a = crypto.scryptSync(pin, salt, 32), b = Buffer.from(h, 'hex'); return a.length === b.length && crypto.timingSafeEqual(a, b); }
const newToken = () => crypto.randomBytes(24).toString('hex');
function newCode() { const ch = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; for (;;) { let c = ''; for (let i = 0; i < 6; i++) c += ch[crypto.randomInt(ch.length)]; if (!db.prepare('SELECT 1 FROM trips WHERE code=?').get(c)) return c; } }

const hits = new Map();
function limit(key, n, ms) { const t = now(), a = (hits.get(key) || []).filter(x => t - x < ms); if (a.length >= n) bad('Bạn thao tác quá nhanh, vui lòng thử lại sau ít phút', 429); a.push(t); hits.set(key, a); }
setInterval(() => { const t = now(); for (const [k, a] of hits) if (!a.some(x => t - x < 3600e3)) hits.delete(k); }, 600e3).unref();

// ---------------- Giá cước ----------------
function quote(km, seats, mode, S = settings()) {
  km = Math.max(1, Math.round(km * 10) / 10);
  const pct = S.commission_pct / 100;
  if (mode === 'bao') {
    const price = round1k(Math.max(S.bao_min, km * S.bao_per_km)), commission = round100(price * pct);
    return { km, seats, mode, perSeat: null, price, commission, driverGet: price - commission };
  }
  const perSeat = round1k(Math.max(S.ghep_min, km * S.ghep_per_km)), feeSeat = round100(perSeat * pct);
  return { km, seats, mode: 'ghep', perSeat, feeSeat, price: perSeat * seats, commission: feeSeat * seats, driverGet: (perSeat - feeSeat) * seats };
}
const roadKm = (a, b, S = settings()) => dist(a.lat, a.lng, b.lat, b.lng) * S.road_factor;

// ---------------- Ghép chuyến ----------------
const ACTIVE = "('accepted','arriving','picked')";
function driverLoad(id) { return db.prepare(`SELECT COALESCE(SUM(seats),0) AS seats, COUNT(*) AS n FROM trips WHERE driver_id=? AND status IN ${ACTIVE}`).get(id); }
function onlineDrivers() { return db.prepare("SELECT * FROM drivers WHERE status='active' AND online=1 AND loc_at>? AND lat IS NOT NULL").all(now() - 10 * 60e3); }
function canTake(d, t, S) {
  const k = dist(d.lat, d.lng, t.pickup_lat, t.pickup_lng);
  if (k > S.radius_km) return null;
  const load = driverLoad(d.id);
  if (t.mode === 'bao' ? load.n > 0 || d.seats < t.seats : d.seats - load.seats < t.seats) return null;
  return Math.round(k * 10) / 10;
}

// ---------------- Thông báo trực tiếp (SSE) ----------------
const clients = new Set();
function push(filter, data) { const msg = `data: ${JSON.stringify(data)}\n\n`; for (const c of clients) if (filter(c)) c.res.write(msg); }
setInterval(() => { for (const c of clients) c.res.write(': ping\n\n'); }, 25e3).unref();
function notifyTrip(t, extra = {}) {
  push(c => c.role === 'rider' && c.code === t.code, { type: 'trip', ...extra });
  push(c => c.role === 'admin', { type: 'trip' });
  if (t.driver_id) push(c => c.role === 'driver' && c.id === t.driver_id, { type: 'mytrip' });
}
function notifyDrivers(t) { const S = settings(); for (const d of onlineDrivers()) if (canTake(d, t, S) != null) push(c => c.role === 'driver' && c.id === d.id, { type: 'req', code: t.code }); }

// Hết hạn chuyến không có ai nhận
setInterval(() => {
  const S = settings(), t0 = now();
  for (const t of db.prepare("SELECT * FROM trips WHERE status='searching'").all()) {
    const until = Math.max(t.created_at + S.search_minutes * 60e3, (t.pickup_at || 0) + S.search_minutes * 60e3);
    if (t0 > until) { db.prepare("UPDATE trips SET status='expired', updated_at=? WHERE id=?").run(t0, t.id); notifyTrip(t); push(c => c.role === 'driver', { type: 'req' }); }
  }
}, 30e3).unref();

// ---------------- Xem chuyến ----------------
function driverPublic(id) { const d = db.prepare('SELECT id,name,phone,car,plate,seats,lat,lng,loc_at FROM drivers WHERE id=?').get(id); return d || null; }
function riderView(t) {
  const v = { code: t.code, status: t.status, rider_name: t.rider_name, rider_phone: t.rider_phone, pickup_addr: t.pickup_addr, pickup_lat: t.pickup_lat, pickup_lng: t.pickup_lng,
    drop_addr: t.drop_addr, drop_lat: t.drop_lat, drop_lng: t.drop_lng, km: t.km, seats: t.seats, mode: t.mode, per_seat: t.per_seat, price: t.price,
    note: t.note, pickup_at: t.pickup_at, created_at: t.created_at, cancel_by: t.cancel_by };
  if (t.driver_id && ['accepted', 'arriving', 'picked', 'done'].includes(t.status)) v.driver = driverPublic(t.driver_id);
  return v;
}
const mask = p => p ? p.slice(0, 4) + '***' + p.slice(-3) : '';
function driverTripView(t, mine) {
  const v = riderView(t); delete v.driver;
  v.id = t.id; v.commission = t.commission; v.driverGet = t.price - t.commission;
  if (!mine) v.rider_phone = mask(t.rider_phone);
  return v;
}

// ---------------- Xác thực ----------------
const adminTokens = new Map();
function bearer(req, url) { const h = req.headers.authorization || ''; return h.startsWith('Bearer ') ? h.slice(7) : url.searchParams.get('token') || ''; }
function needDriver(req, url) {
  const tok = bearer(req, url); const d = tok && db.prepare('SELECT * FROM drivers WHERE token=?').get(tok);
  if (!d) bad('Phiên đăng nhập đã hết, vui lòng đăng nhập lại', 401);
  if (d.status === 'locked') bad('Tài khoản đã bị khóa, liên hệ quản trị', 403);
  return d;
}
function needAdmin(req, url) { const tok = bearer(req, url), exp = adminTokens.get(tok); if (!exp || exp < now()) bad('Cần đăng nhập quản trị', 401); return true; }
function driverMe(d) {
  const S = settings(), day = new Date(); day.setHours(0, 0, 0, 0);
  const today = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(price-commission),0) net FROM trips WHERE driver_id=? AND status='done' AND updated_at>=?").get(d.id, day.getTime());
  return { id: d.id, name: d.name, phone: d.phone, car: d.car, plate: d.plate, seats: d.seats, status: d.status, online: !!d.online, debt: d.debt, paid: d.paid,
    debt_limit: S.debt_limit, today_trips: today.n, today_net: today.net, load: driverLoad(d.id) };
}

// ---------------- Định vị địa chỉ (OpenStreetMap Nominatim) ----------------
const geoCache = new Map(); let geoChain = Promise.resolve();
function geoFetch(u) {
  if (geoCache.has(u)) return Promise.resolve(geoCache.get(u));
  const p = geoChain.then(async () => {
    try {
      const r = await fetch(u, { headers: { 'User-Agent': 'XeGhepTB/1.0 (self-hosted ride booking)', 'Accept-Language': 'vi' }, signal: AbortSignal.timeout(8000) });
      const d = r.ok ? await r.json() : null; if (d) { geoCache.set(u, d); if (geoCache.size > 2000) geoCache.delete(geoCache.keys().next().value); } return d;
    } catch (e) { return null; } finally { await new Promise(r => setTimeout(r, 1100)); }
  });
  geoChain = p.catch(() => {}); return p;
}
function shortAddr(a) {
  if (!a) return '';
  // Bỏ mã bưu chính và tên nước, giữ tối đa 4 phần đầu (số nhà, đường, thôn, xã/phường...)
  const parts = String(a.display_name || '').split(',').map(x => x.trim()).filter(x => x && !/^\d{5,6}$/.test(x) && x !== 'Việt Nam');
  return parts.slice(0, 4).join(', ');
}

// ---------------- API ----------------
const routes = [];
const on = (m, p, h) => routes.push([m, new RegExp('^' + p.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), h]);

on('GET', '/api/config', () => { const S = settings(); return { ...S, admin_set: true }; });

on('GET', '/api/geo/reverse', async (q) => {
  const { lat, lng } = needLatLng(q.get('lat'), q.get('lng'), 'cần tra');
  const d = await geoFetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&addressdetails=1&zoom=18&lat=${lat.toFixed(5)}&lon=${lng.toFixed(5)}`);
  return { addr: shortAddr(d) };
});
on('GET', '/api/geo/search', async (q) => {
  const text = str(q.get('q'), 120); if (text.length < 3) return { items: [] };
  const d = await geoFetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&limit=6&countrycodes=vn&viewbox=105.6,21.3,106.9,20.1&q=${encodeURIComponent(text)}`);
  return { items: (d || []).map(x => ({ name: shortAddr(x), lat: +x.lat, lng: +x.lon })) };
});

on('GET', '/api/nearby', (q) => {
  const p = needLatLng(q.get('lat'), q.get('lng'), 'đón'), S = settings();
  const seats = Math.max(1, Math.min(16, num(q.get('seats')) || 1)), mode = q.get('mode') === 'bao' ? 'bao' : 'ghep';
  const fake = { pickup_lat: p.lat, pickup_lng: p.lng, seats, mode };
  const cars = []; for (const d of onlineDrivers()) { const k = canTake(d, fake, S); if (k != null) cars.push({ km: k, lat: d.lat + (Math.random() - 0.5) * 0.004, lng: d.lng + (Math.random() - 0.5) * 0.004 }); }
  cars.sort((a, b) => a.km - b.km);
  return { count: cars.length, nearest: cars[0] ? cars[0].km : null, radius: S.radius_km, cars: cars.slice(0, 30) };
});

on('POST', '/api/quote', (q, b) => {
  const a = needLatLng(b.pickup_lat, b.pickup_lng, 'đón'), c = needLatLng(b.drop_lat, b.drop_lng, 'đến');
  const seats = Math.max(1, Math.min(16, Math.round(num(b.seats)) || 1));
  return quote(roadKm(a, c), seats, b.mode === 'bao' ? 'bao' : 'ghep');
});

on('POST', '/api/trips', (q, b, req) => {
  limit('book:' + req.socket.remoteAddress, 6, 10 * 60e3);
  const S = settings();
  const phone = needPhone(b.rider_phone), name = str(b.rider_name, 60);
  const a = needLatLng(b.pickup_lat, b.pickup_lng, 'đón'), c = needLatLng(b.drop_lat, b.drop_lng, 'đến');
  const pickup_addr = str(b.pickup_addr, 200), drop_addr = str(b.drop_addr, 200);
  if (!pickup_addr) bad('Vui lòng nhập địa chỉ đón'); if (!drop_addr) bad('Vui lòng nhập điểm đến');
  const seats = Math.max(1, Math.min(16, Math.round(num(b.seats)) || 1)), mode = b.mode === 'bao' ? 'bao' : 'ghep';
  let pickup_at = num(b.pickup_at); if (!(pickup_at > now())) pickup_at = null; else if (pickup_at > now() + 7 * 864e5) bad('Chỉ hẹn trước tối đa 7 ngày');
  if (db.prepare(`SELECT 1 FROM trips WHERE rider_phone=? AND status IN ('searching',${ACTIVE.slice(1, -1)})`).get(phone)) bad('Số điện thoại này đang có chuyến chưa hoàn thành');
  const qt = quote(roadKm(a, c, S), seats, mode, S), code = newCode(), t0 = now();
  db.prepare(`INSERT INTO trips(code,rider_name,rider_phone,pickup_addr,pickup_lat,pickup_lng,drop_addr,drop_lat,drop_lng,km,seats,mode,per_seat,price,commission,note,pickup_at,status,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'searching',?,?)`).run(code, name, phone, pickup_addr, a.lat, a.lng, drop_addr, c.lat, c.lng, qt.km, seats, mode, qt.perSeat, qt.price, qt.commission, str(b.note, 300), pickup_at, t0, t0);
  const t = db.prepare('SELECT * FROM trips WHERE code=?').get(code);
  notifyDrivers(t); push(c2 => c2.role === 'admin', { type: 'trip' });
  return riderView(t);
});
function riderTrip(code, phone) { const t = db.prepare('SELECT * FROM trips WHERE code=?').get(str(code, 10).toUpperCase()); if (!t || t.rider_phone !== normPhone(phone)) bad('Không tìm thấy chuyến', 404); return t; }
on('GET', '/api/trips/:code', (q, b, req, p) => riderView(riderTrip(p.code, q.get('phone'))));
on('POST', '/api/trips/:code/cancel', (q, b, req, p) => {
  const t = riderTrip(p.code, b.phone);
  if (!['searching', 'accepted', 'arriving'].includes(t.status)) bad('Chuyến này không thể hủy nữa');
  db.prepare("UPDATE trips SET status='cancelled', cancel_by='rider', updated_at=? WHERE id=?").run(now(), t.id);
  notifyTrip(t); push(c => c.role === 'driver', { type: 'req' });
  return riderView(db.prepare('SELECT * FROM trips WHERE id=?').get(t.id));
});

// --- Bác tài ---
on('POST', '/api/driver/register', (q, b, req) => {
  limit('reg:' + req.socket.remoteAddress, 5, 3600e3);
  const phone = needPhone(b.phone), name = str(b.name, 60), car = str(b.car, 80), plate = str(b.plate, 20).toUpperCase(), pin = str(b.pin, 20);
  const seats = Math.round(num(b.seats));
  if (!name) bad('Vui lòng nhập họ tên'); if (!car) bad('Vui lòng nhập loại xe'); if (!plate) bad('Vui lòng nhập biển số');
  if (!(seats >= 1 && seats <= 16)) bad('Số ghế khách phải từ 1 đến 16'); if (!/^\d{4,8}$/.test(pin)) bad('Mã PIN gồm 4 đến 8 chữ số');
  if (db.prepare('SELECT 1 FROM drivers WHERE phone=?').get(phone)) bad('Số điện thoại này đã đăng ký, hãy đăng nhập');
  const token = newToken();
  db.prepare('INSERT INTO drivers(name,phone,pin,car,plate,seats,status,token,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(name, phone, hashPin(pin), car, plate, seats, 'pending', token, now());
  push(c => c.role === 'admin', { type: 'driver' });
  return { token };
});
on('POST', '/api/driver/login', (q, b, req) => {
  const phone = needPhone(b.phone); limit('login:' + phone, 8, 15 * 60e3);
  const d = db.prepare('SELECT * FROM drivers WHERE phone=?').get(phone);
  if (!d || !checkPin(str(b.pin, 20), d.pin)) bad('Sai số điện thoại hoặc mã PIN', 401);
  const token = newToken(); db.prepare('UPDATE drivers SET token=? WHERE id=?').run(token, d.id); return { token };
});
on('GET', '/api/driver/me', (q, b, req, p, url) => driverMe(needDriver(req, url)));
on('POST', '/api/driver/online', (q, b, req, p, url) => {
  const d = needDriver(req, url);
  if (d.status !== 'active') bad('Tài khoản đang chờ quản trị duyệt');
  const want = !!b.online;
  if (want && d.debt >= settings().debt_limit) bad('Bạn cần nộp tiền phí ứng dụng trước khi nhận chuyến mới');
  const loc = b.lat != null ? needLatLng(b.lat, b.lng, 'của xe') : null;
  db.prepare('UPDATE drivers SET online=?, lat=COALESCE(?,lat), lng=COALESCE(?,lng), loc_at=CASE WHEN ? IS NULL THEN loc_at ELSE ? END WHERE id=?').run(want ? 1 : 0, loc && loc.lat, loc && loc.lng, loc && 1, now(), d.id);
  push(c => c.role === 'admin', { type: 'driver' });
  return driverMe(db.prepare('SELECT * FROM drivers WHERE id=?').get(d.id));
});
on('POST', '/api/driver/location', (q, b, req, p, url) => {
  const d = needDriver(req, url), loc = needLatLng(b.lat, b.lng, 'của xe');
  db.prepare('UPDATE drivers SET lat=?, lng=?, loc_at=? WHERE id=?').run(loc.lat, loc.lng, now(), d.id);
  for (const t of db.prepare(`SELECT code FROM trips WHERE driver_id=? AND status IN ${ACTIVE}`).all(d.id)) push(c => c.role === 'rider' && c.code === t.code, { type: 'loc', lat: loc.lat, lng: loc.lng });
  return { ok: true };
});
on('GET', '/api/driver/requests', (q, b, req, p, url) => {
  const d = needDriver(req, url), S = settings();
  if (d.status !== 'active' || !d.online || d.lat == null) return { items: [] };
  const items = [];
  for (const t of db.prepare("SELECT * FROM trips WHERE status='searching' ORDER BY created_at DESC LIMIT 200").all()) { const k = canTake(d, t, S); if (k != null) items.push({ ...driverTripView(t, false), to_pickup: k }); }
  items.sort((a, b2) => a.to_pickup - b2.to_pickup);
  return { items };
});
on('POST', '/api/driver/trips/:id/accept', (q, b, req, p, url) => {
  const d = needDriver(req, url), S = settings();
  if (d.status !== 'active') bad('Tài khoản chưa được duyệt');
  if (d.debt >= S.debt_limit) bad('Bạn cần nộp tiền phí ứng dụng trước khi nhận chuyến mới');
  const t = db.prepare('SELECT * FROM trips WHERE id=?').get(+p.id);
  if (!t || t.status !== 'searching') bad('Chuyến đã có bác tài khác nhận hoặc khách đã hủy', 409);
  if (canTake(d, t, S) == null) bad('Xe không đủ chỗ hoặc ở quá xa điểm đón');
  const r = db.prepare("UPDATE trips SET status='accepted', driver_id=?, updated_at=? WHERE id=? AND status='searching'").run(d.id, now(), t.id);
  if (r.changes !== 1) bad('Chuyến đã có bác tài khác nhận', 409);
  const t2 = db.prepare('SELECT * FROM trips WHERE id=?').get(t.id);
  notifyTrip(t2); push(c => c.role === 'driver' && c.id !== d.id, { type: 'req' });
  return driverTripView(t2, true);
});
const NEXT = { accepted: ['arriving'], arriving: ['picked'], picked: ['done'] };
on('POST', '/api/driver/trips/:id/status', (q, b, req, p, url) => {
  const d = needDriver(req, url), t = db.prepare('SELECT * FROM trips WHERE id=? AND driver_id=?').get(+p.id, d.id);
  if (!t) bad('Không tìm thấy chuyến', 404);
  const s = str(b.status, 20);
  if (s === 'release') { // bác tài trả chuyến, chuyến quay lại để xe khác nhận
    if (!['accepted', 'arriving'].includes(t.status)) bad('Không thể trả chuyến lúc này');
    db.prepare("UPDATE trips SET status='searching', driver_id=NULL, updated_at=? WHERE id=?").run(now(), t.id);
    const t2 = db.prepare('SELECT * FROM trips WHERE id=?').get(t.id); notifyTrip(t2, { msg: 'Bác tài vừa trả chuyến, đang tìm xe khác' }); notifyDrivers(t2);
    push(c => c.role === 'driver' && c.id === d.id, { type: 'mytrip' });
    return { ok: true };
  }
  if (!(NEXT[t.status] || []).includes(s)) bad('Trạng thái không hợp lệ');
  db.prepare('UPDATE trips SET status=?, updated_at=? WHERE id=?').run(s, now(), t.id);
  if (s === 'done') db.prepare('UPDATE drivers SET debt=debt+? WHERE id=?').run(t.commission, d.id);
  const t2 = db.prepare('SELECT * FROM trips WHERE id=?').get(t.id); notifyTrip(t2);
  return driverTripView(t2, true);
});
on('GET', '/api/driver/trips', (q, b, req, p, url) => {
  const d = needDriver(req, url);
  const active = db.prepare(`SELECT * FROM trips WHERE driver_id=? AND status IN ${ACTIVE} ORDER BY created_at`).all(d.id).map(t => driverTripView(t, true));
  const history = db.prepare(`SELECT * FROM trips WHERE driver_id=? AND status NOT IN ${ACTIVE} ORDER BY updated_at DESC LIMIT 30`).all(d.id).map(t => driverTripView(t, true));
  return { active, history };
});

// --- Quản trị ---
on('POST', '/api/admin/login', (q, b, req) => {
  limit('admin:' + req.socket.remoteAddress, 8, 15 * 60e3);
  if (!checkPin(str(b.password, 100), getSetting('admin_hash'))) bad('Sai mật khẩu', 401);
  const tok = newToken(); adminTokens.set(tok, now() + 7 * 864e5); return { token: tok };
});
on('POST', '/api/admin/password', (q, b, req, p, url) => { needAdmin(req, url); const pw = str(b.password, 100); if (pw.length < 8) bad('Mật khẩu cần ít nhất 8 ký tự'); setSetting('admin_hash', hashPin(pw)); return { ok: true }; });
on('GET', '/api/admin/overview', (q, b, req, p, url) => {
  needAdmin(req, url);
  const day = new Date(); day.setHours(0, 0, 0, 0); const d0 = day.getTime();
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  return {
    today: one("SELECT COUNT(*) n, COALESCE(SUM(price),0) gmv, COALESCE(SUM(commission),0) fee FROM trips WHERE status='done' AND updated_at>=?", d0),
    all: one("SELECT COUNT(*) n, COALESCE(SUM(price),0) gmv, COALESCE(SUM(commission),0) fee FROM trips WHERE status='done'"),
    searching: one("SELECT COUNT(*) n FROM trips WHERE status='searching'").n,
    running: one(`SELECT COUNT(*) n FROM trips WHERE status IN ${ACTIVE}`).n,
    debt: one('SELECT COALESCE(SUM(debt),0) s FROM drivers').s,
    paid: one('SELECT COALESCE(SUM(amount),0) s FROM payments').s,
    drivers: one("SELECT COUNT(*) n, COALESCE(SUM(status='pending'),0) pending, COALESCE(SUM(online=1 AND status='active'),0) online FROM drivers"),
    online: onlineDrivers().map(d => ({ name: d.name, plate: d.plate, lat: d.lat, lng: d.lng }))
  };
});
on('GET', '/api/admin/drivers', (q, b, req, p, url) => { needAdmin(req, url); return { items: db.prepare("SELECT id,name,phone,car,plate,seats,status,online,debt,paid,loc_at,created_at FROM drivers ORDER BY status='pending' DESC, created_at DESC").all() }; });
on('POST', '/api/admin/drivers/:id', (q, b, req, p, url) => {
  needAdmin(req, url); const s = str(b.status, 10); if (!['active', 'locked'].includes(s)) bad('Trạng thái không hợp lệ');
  db.prepare("UPDATE drivers SET status=?, online=CASE WHEN ?='locked' THEN 0 ELSE online END WHERE id=?").run(s, s, +p.id);
  push(c => c.role === 'driver' && c.id === +p.id, { type: 'me' }); return { ok: true };
});
on('POST', '/api/admin/drivers/:id/payment', (q, b, req, p, url) => {
  needAdmin(req, url); const amount = Math.round(num(b.amount)); if (!(amount > 0)) bad('Số tiền không hợp lệ');
  if (!db.prepare('SELECT 1 FROM drivers WHERE id=?').get(+p.id)) bad('Không tìm thấy bác tài', 404);
  db.prepare('INSERT INTO payments(driver_id,amount,note,created_at) VALUES(?,?,?,?)').run(+p.id, amount, str(b.note, 200), now());
  db.prepare('UPDATE drivers SET debt=MAX(0,debt-?), paid=paid+? WHERE id=?').run(amount, amount, +p.id);
  push(c => c.role === 'driver' && c.id === +p.id, { type: 'me' }); return { ok: true };
});
on('GET', '/api/admin/trips', (q, b, req, p, url) => {
  needAdmin(req, url); const s = str(q.get('status'), 20);
  const rows = s ? db.prepare('SELECT t.*, d.name driver_name, d.plate FROM trips t LEFT JOIN drivers d ON d.id=t.driver_id WHERE t.status=? ORDER BY t.created_at DESC LIMIT 200').all(s)
    : db.prepare('SELECT t.*, d.name driver_name, d.plate FROM trips t LEFT JOIN drivers d ON d.id=t.driver_id ORDER BY t.created_at DESC LIMIT 200').all();
  return { items: rows };
});
on('POST', '/api/admin/settings', (q, b, req, p, url) => {
  needAdmin(req, url);
  for (const k of Object.keys(DEFAULTS)) if (k in b) {
    if (NUM_KEYS.includes(k)) { const v = num(b[k]); if (!(v >= 0)) bad(`Giá trị ${k} không hợp lệ`); setSetting(k, v); } else setSetting(k, str(b[k], 80));
  }
  return settings();
});

// --- Luồng thông báo trực tiếp ---
function sseHandler(req, res, url) {
  const q = url.searchParams, role = q.get('role'), c = { res, role };
  try {
    if (role === 'driver') c.id = needDriver(req, url).id;
    else if (role === 'admin') needAdmin(req, url);
    else if (role === 'rider') c.code = riderTrip(q.get('code'), q.get('phone')).code;
    else bad('Thiếu vai trò');
  } catch (e) { return json(res, e.status || 400, { error: e.message }); }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 3000\n\n'); clients.add(c); req.on('close', () => clients.delete(c));
}

// ---------------- Máy chủ HTTP ----------------
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }
function readBody(req) {
  return new Promise((ok, fail) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > 20000) { fail(Object.assign(new Error('Dữ liệu quá lớn'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { if (!chunks.length) return ok({}); try { ok(JSON.parse(Buffer.concat(chunks).toString('utf8')) || {}); } catch (e) { fail(Object.assign(new Error('Dữ liệu không hợp lệ'), { status: 400 })); } });
    req.on('error', fail);
  });
}
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon' };
const PAGES = { '/': 'index.html', '/taixe': 'taixe.html', '/quantri': 'admin.html' };
function serveStatic(res, pathname) {
  const rel = PAGES[pathname] || pathname.slice(1);
  const file = path.normalize(path.join(PUB, rel));
  if (!file.startsWith(PUB + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Không tìm thấy trang'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': file.endsWith('.html') ? 'no-cache' : 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' });
    res.end(data);
  });
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (!url.pathname.startsWith('/api/')) return req.method === 'GET' ? serveStatic(res, url.pathname) : json(res, 405, { error: 'Không hỗ trợ' });
  if (url.pathname === '/api/events') return sseHandler(req, res, url);
  for (const [m, re, h] of routes) {
    if (m !== req.method) continue; const mt = re.exec(url.pathname); if (!mt) continue;
    try { const body = m === 'POST' ? await readBody(req) : {}; return json(res, 200, await h(url.searchParams, body, req, mt.groups || {}, url)); }
    catch (e) { if (!e.status) console.error(e); return json(res, e.status || 500, { error: e.status ? e.message : 'Lỗi máy chủ' }); }
  }
  json(res, 404, { error: 'Không tìm thấy' });
});

// Mật khẩu quản trị: lấy từ biến môi trường ADMIN_PASSWORD, nếu không có thì tạo ngẫu nhiên lần đầu
if (process.env.ADMIN_PASSWORD) setSetting('admin_hash', hashPin(process.env.ADMIN_PASSWORD));
else if (!getSetting('admin_hash')) {
  const pw = crypto.randomBytes(6).toString('base64url'); setSetting('admin_hash', hashPin(pw));
  console.log(`\n  Mật khẩu quản trị lần đầu: ${pw}\n  Hãy đổi trong trang /quantri, mục Cài đặt.\n`);
}
server.listen(PORT, HOST, () => console.log(`Xe ghép đang chạy: http://localhost:${PORT}  (khách: /  ·  bác tài: /taixe  ·  quản trị: /quantri)`));
