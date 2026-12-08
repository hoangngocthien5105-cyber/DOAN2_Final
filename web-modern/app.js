/* ==========================================================================
   DHKM17A1CL Smart Home OS — Application Controller & Firebase Realtime Sync
   100% compatible with Firebase RTDB /NhaThongMinh + Dynamic Rooms & WiFi OTA
   ========================================================================== */
(function () {
  'use strict';

  /* ---------- Firebase Configuration ---------- */
  const firebaseConfig = {
    apiKey: "AIzaSyBVm44sWtW23fV3T0n3WpqQjgxZrSwxGpY",
    authDomain: "doan2-13598.firebaseapp.com",
    databaseURL: "https://doan2-13598-default-rtdb.firebaseio.com",
    projectId: "doan2-13598"
  };
  const FIREBASE_ROOT = 'NhaThongMinh';
  const CUSTOM_ROOMS_NODE = 'PhongMoRong';
  const MODES_NODE = 'CheDo';
  const GAS_WARN_ADC = 1200;
  const TEMP_FAN_ON = 40.0;

  /* ---------- DOM & Format Utilities ---------- */
  const $ = id => document.getElementById(id);

  function toBool(v, fallback = false) {
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return v !== 0;
    if (typeof v === 'string') {
      const s = v.trim().toLowerCase();
      if (s === 'true' || s === '1' || s === 'on') return true;
      if (s === 'false' || s === '0' || s === 'off') return false;
    }
    return fallback;
  }

  function toNum(v, fallback = null) {
    if (v === null || v === undefined || v === '') return fallback;
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }

  function escHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function slugifyFbKey(str, fallback = 'PhongMoi') {
    const clean = String(str || '')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd').replace(/Đ/g, 'D')
      .replace(/[^a-zA-Z0-9_]/g, '');
    return clean || fallback;
  }

  const fmt = v => (v == null ? '--' : Number(v).toFixed(1));

  /* ---------- Application State ---------- */
  const state = {
    p1:  { t: null, h: null },
    p2:  { t: null, h: null, fire: false, firePct: 0, fireMsg: 'An toàn' },
    p3:  { t: null, h: null, gasLeak: false, gasPct: 0, gasAnalog: 0, gasMsg: 'An toàn' },
    san: { mua: false, rainPct: 0, rainMsg: 'Không mưa', thuManual: false },
    dev: { den1: false, den2: false, quat: false, cua: false, relay4: false, autoMode: true, mic: true },
    sys: { aiReply: 'Đang chờ dữ liệu…', oledPage: 4, esp32Ip: '--', connected: false, lastSync: null, activeMode: '' },
    customRooms: {}, // { [roomKey]: { thong_tin: {...}, chuc_nang: { [fnId]: {...} } } }
    modes: {}        // Đồng bộ trực tiếp với Firebase /NhaThongMinh/CheDo
  };

  const ui = {
    view: 'overview',      // overview | twin3d | rooms | safety | logs
    selectedRoom: null,    // null | 1 | 2 | 3 | 4 (for 3D view)
    roomFilter: 'all',     // 'all' | '1'..'4' | customKey
    logCat: 'all',         // all | device | alert | ai
    theme: 'light',
    modalTab: 'config'
  };

  // Draft functions inside Create/Edit Room Modal
  let modalDraftFns = [];

  const history = { temp: [], hum: [], gas: [] };
  const logs = [];
  const force = { gas: false, fire: false, hot: false };

  let db = null;
  let hasReceivedSnapshot = false;
  let demoTimer = null;
  let house3d = null;

  /* ---------- Domain Constants ---------- */
  const ROOM_INFO = {
    1: { name: 'Phòng 1 · Bếp & Đèn 1',      short: 'Phòng 1',   desc: 'Cảm biến DHT22 & chiếu sáng Relay IN1' },
    2: { name: 'Phòng 2 · Khách & Báo cháy',  short: 'Phòng 2',   desc: 'Cảm biến lửa Flame, Đèn 2 & Cửa chính Servo 1' },
    3: { name: 'Phòng 3 · Gas MQ-2 & Quạt',   short: 'Phòng 3',   desc: 'Cảm biến khí Gas MQ-2, Quạt hút & Relay 4' },
    4: { name: 'Ngoài sân · Mưa & Giàn phơi', short: 'Ngoài sân', desc: 'Cảm biến mưa, Giàn phơi Servo 2 & OLED AI' }
  };

  const FN_TYPES = {
    light: { label: 'Đèn chiếu sáng (Relay)',     defaultName: 'Đèn trần',         actuator: true },
    fan:   { label: 'Quạt / Điều hòa (Relay)',    defaultName: 'Quạt / Điều hòa',  actuator: true },
    servo: { label: 'Cửa / Rèm (Servo 0°–90°)',   defaultName: 'Cửa / Rèm tự động', actuator: true },
    plug:  { label: 'Ổ cắm / Thiết bị phụ',       defaultName: 'Ổ cắm thông minh', actuator: true },
    dht:   { label: 'Cảm biến Nhiệt ẩm (DHT22)',  defaultName: 'Cảm biến DHT22',   actuator: false },
    gas:   { label: 'Cảm biến Khí Gas (MQ-2)',    defaultName: 'Cảm biến Gas MQ-2', actuator: false },
    fire:  { label: 'Cảm biến Báo cháy (Flame)',  defaultName: 'Báo cháy Flame',   actuator: false }
  };

  const BOARD_PINS = {
    esp8266: ['D1', 'D2', 'D5', 'D6', 'D7', 'D4', 'A0'],
    esp32:   ['23', '19', '18', '4', '26', '27', '32', '35']
  };

  const VIEW_META = {
    overview: { title: 'Tổng quan ngôi nhà',       sub: 'Giám sát thời gian thực · DHKM17A1CL HOUSE' },
    twin3d:   { title: 'Mô phỏng 3D Digital Twin', sub: 'Tương tác trực tiếp trên mô hình kiến trúc 360°' },
    rooms:    { title: 'Chi tiết các phòng',       sub: 'Cảm biến môi trường, thiết bị và mở rộng phòng qua WiFi OTA' },
    safety:   { title: 'An toàn & Cảm biến',       sub: 'Giám sát cháy nổ, khí gas, quá nhiệt và trung tâm kiểm thử' },
    logs:     { title: 'Nhật ký & Hệ thống',       sub: 'Lịch sử hoạt động, trạng thái kết nối Firebase và ESP32' }
  };

  const OLED_NAMES = { 0: 'Phòng 1', 1: 'Phòng 2', 2: 'Phòng 3', 3: 'Ngoài sân', 4: 'Mặt Robot AI' };

  const ICONS = {
    lamp: '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/></svg>',
    fan:  '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.827 16.379a6.082 6.082 0 0 1-8.618-7.002l5.412 1.45a6.082 6.082 0 0 1 7.002-8.618l-1.45 5.412a6.082 6.082 0 0 1 8.618 7.002l-5.412-1.45a6.082 6.082 0 0 1-7.002 8.618l1.45-5.412Z"/><circle cx="12" cy="12" r="2"/></svg>',
    door: '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 4h3a2 2 0 0 1 2 2v14"/><path d="M2 20h3"/><path d="M13 20h9"/><path d="M10 12v.01"/><path d="M13 4.562v16.157a1 1 0 0 1-1.242.97L5 20V5.562a2 2 0 0 1 1.515-1.94l4-1A2 2 0 0 1 13 4.561Z"/></svg>',
    rack: '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6a2 2 0 1 0-2-2"/><path d="M12 6v2l8 5a1 1 0 0 1-.5 1.87H4.5A1 1 0 0 1 4 13l8-5Z"/><path d="M6 15v5"/><path d="M18 15v5"/></svg>',
    auto: '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>',
    plug: '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>',
    mic:  '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>'
  };

  /* ---------- Custom Rooms Persistence Helper ---------- */
  function saveCustomRoomsLocal() {
    try { localStorage.setItem('dhkm_custom_rooms', JSON.stringify(state.customRooms)); } catch (e) {}
  }
  function loadCustomRoomsLocal() {
    try {
      const raw = localStorage.getItem('dhkm_custom_rooms');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') state.customRooms = parsed;
      }
    } catch (e) {}
  }

  function getCustomRoomKeys() {
    return Object.keys(state.customRooms || {});
  }

  function customRoomLevel(room) {
    const fns = Object.values((room && room.chuc_nang) || {});
    for (const f of fns) {
      if (f.loai === 'fire' && toBool(f.co_chay)) return 'bad';
      if (f.loai === 'gas' && (toBool(f.ro_ri_gas) || toNum(f.gas_adc, 0) > GAS_WARN_ADC)) return 'bad';
      if (f.loai === 'dht' && toNum(f.nhiet_do, 0) >= TEMP_FAN_ON) return 'bad';
    }
    for (const f of fns) {
      if (f.loai === 'dht' && toNum(f.nhiet_do, 25) >= 32) return 'warn';
    }
    return '';
  }

  /* ---------- Derived Helpers ---------- */
  const isClothesCollected = () => (state.dev.autoMode ? state.san.mua : state.san.thuManual);
  const isGasDanger = () => state.p3.gasLeak || (state.p3.gasAnalog != null && state.p3.gasAnalog > GAS_WARN_ADC);

  function tempLevel(t) {
    if (t == null) return ['', 'Chờ dữ liệu', 'Đang kết nối cảm biến DHT22'];
    if (t >= TEMP_FAN_ON) return ['bad', 'Quá nhiệt', 'ESP32 tự động bật Quạt Phòng 3'];
    if (t >= 32) return ['warn', 'Hơi nóng', 'Nên bật quạt hoặc mở cửa thông gió'];
    if (t <= 16) return ['warn', 'Lạnh', 'Nhiệt độ thấp'];
    return ['ok', 'Thoải mái', 'Nhiệt độ ổn định'];
  }

  function humLevel(h) {
    if (h == null) return ['', '--', 'Đang chờ cảm biến'];
    if (h >= 80) return ['warn', 'Ẩm cao', 'Không khí ẩm, dễ đọng hơi'];
    if (h <= 30) return ['warn', 'Khô', 'Độ ẩm không khí thấp'];
    return ['ok', 'Tốt', 'Độ ẩm lý tưởng'];
  }

  function gasLevel() {
    if (isGasDanger()) return ['bad', 'Nguy hiểm', state.p3.gasMsg || 'Phát hiện rò rỉ khí gas!'];
    if ((state.p3.gasAnalog ?? 0) >= 700 || (state.p3.gasPct ?? 0) >= 25) return ['warn', 'Cảnh giác', 'Nồng độ khí gas tăng nhẹ'];
    return ['ok', 'An toàn', state.p3.gasMsg || 'Không phát hiện rò rỉ'];
  }

  function roomLevels() {
    const { p1, p2, p3, san } = state;
    const collected = isClothesCollected();
    const res = {
      1: tempLevel(p1.t)[0] === 'bad' ? 'bad' : (tempLevel(p1.t)[0] === 'warn' ? 'warn' : ''),
      2: p2.fire ? 'bad' : (tempLevel(p2.t)[0] === 'bad' ? 'bad' : (tempLevel(p2.t)[0] === 'warn' ? 'warn' : '')),
      3: isGasDanger() ? 'bad' : (tempLevel(p3.t)[0] === 'bad' ? 'bad' : (gasLevel()[0] === 'warn' ? 'warn' : '')),
      4: san.mua && !collected ? 'warn' : ''
    };
    for (const k of getCustomRoomKeys()) {
      res[k] = customRoomLevel(state.customRooms[k]);
    }
    return res;
  }

  const LV_LABEL = { '': 'Ổn định', ok: 'Ổn định', warn: 'Chú ý', bad: 'Nguy hiểm' };

  function getAllTemps() {
    const arr = [state.p1.t, state.p2.t, state.p3.t];
    for (const k of getCustomRoomKeys()) {
      const fns = Object.values(state.customRooms[k]?.chuc_nang || {});
      fns.forEach(f => { if (f.loai === 'dht' && f.nhiet_do != null) arr.push(toNum(f.nhiet_do)); });
    }
    return arr.filter(v => v != null && Number.isFinite(v));
  }

  function getAllHums() {
    const arr = [state.p1.h, state.p2.h, state.p3.h];
    for (const k of getCustomRoomKeys()) {
      const fns = Object.values(state.customRooms[k]?.chuc_nang || {});
      fns.forEach(f => { if (f.loai === 'dht' && f.do_am != null) arr.push(toNum(f.do_am)); });
    }
    return arr.filter(v => v != null && Number.isFinite(v));
  }

  function avg(arr) {
    const valid = arr.filter(v => v != null && Number.isFinite(v));
    return valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : null;
  }

  function getDevicesList() {
    const d = state.dev;
    const collected = isClothesCollected();
    const list = [
      { key: 'den1',     name: 'Đèn 1',          room: 'Phòng 1 · Relay IN1',  on: d.den1,     onTxt: 'Đang bật',      offTxt: 'Đang tắt',     icon: ICONS.lamp, accent: 'accent-amber' },
      { key: 'den2',     name: 'Đèn 2',          room: 'Phòng 2 · Relay IN2',  on: d.den2,     onTxt: 'Đang bật',      offTxt: 'Đang tắt',     icon: ICONS.lamp, accent: 'accent-amber' },
      { key: 'quat',     name: 'Quạt thông gió', room: 'Phòng 3 · Relay IN3',  on: d.quat,     onTxt: 'Đang chạy',     offTxt: 'Đang tắt',     icon: ICONS.fan,  accent: '', spin: d.quat },
      { key: 'cua',      name: 'Cửa chính',      room: 'Phòng 2 · Servo 1',    on: d.cua,      onTxt: 'Đang mở (90°)', offTxt: 'Đã đóng (0°)', icon: ICONS.door, accent: 'accent-teal' },
      { key: 'thu',      name: 'Giàn phơi',      room: 'Ngoài sân · Servo 2',  on: collected,  onTxt: d.autoMode ? 'Tự thu (90°)' : 'Đã thu (90°)', offTxt: d.autoMode ? 'Tự phơi (0°)' : 'Đang phơi (0°)', icon: ICONS.rack, accent: 'accent-teal' },
      { key: 'autoMode', name: 'Tự động phơi',   room: 'Ngoài sân · Cảm biến', on: d.autoMode, onTxt: 'Theo mưa',      offTxt: 'Thủ công',     icon: ICONS.auto, accent: 'accent-teal' },
      { key: 'relay4',   name: 'Relay 4',        room: 'Đèn phụ P3 & Sân',     on: d.relay4,   onTxt: 'Đang bật',      offTxt: 'Đang tắt',     icon: ICONS.plug, accent: 'accent-amber' },
      { key: 'mic',      name: 'Micro AI',       room: 'Meimei · INMP441',     on: d.mic,      onTxt: 'Đang nghe',     offTxt: 'Tắt micro',    icon: ICONS.mic,  accent: '' }
    ];

    // Append custom room actuators automatically
    for (const rk of getCustomRoomKeys()) {
      const rm = state.customRooms[rk];
      const rName = rm?.thong_tin?.ten_phong || rk;
      const fns = rm?.chuc_nang || {};
      for (const [fnId, fn] of Object.entries(fns)) {
        if (!FN_TYPES[fn.loai]?.actuator) continue;
        const on = toBool(fn.trang_thai, false);
        const ic = fn.loai === 'light' ? ICONS.lamp : fn.loai === 'fan' ? ICONS.fan : fn.loai === 'servo' ? ICONS.door : ICONS.plug;
        const acc = fn.loai === 'light' || fn.loai === 'plug' ? 'accent-amber' : fn.loai === 'servo' ? 'accent-teal' : '';
        list.push({
          key: `custom:${rk}:${fnId}`,
          name: fn.ten || FN_TYPES[fn.loai].defaultName,
          room: `${rName} · GPIO ${fn.gpio || '--'}`,
          on,
          onTxt: fn.loai === 'servo' ? 'Đang mở (90°)' : 'Đang bật',
          offTxt: fn.loai === 'servo' ? 'Đã đóng (0°)' : 'Đang tắt',
          icon: ic,
          accent: acc,
          spin: fn.loai === 'fan' && on
        });
      }
    }
    return list;
  }

  /* ---------- Toast & Activity Log ---------- */
  function showToast(msg, variant = '') {
    const stack = $('toastStack');
    if (!stack) return;
    const el = document.createElement('div');
    el.className = 'toast' + (variant ? ' ' + variant : '');
    el.textContent = msg;
    stack.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(8px)';
      el.style.transition = 'opacity 0.2s, transform 0.2s';
      setTimeout(() => el.remove(), 220);
    }, 2800);
  }

  function addLog(msg, cat = 'ai') {
    logs.unshift({ time: new Date().toLocaleTimeString('vi-VN'), msg, cat });
    if (logs.length > 60) logs.pop();
    renderLogs();
  }

  /* ---------- Firebase Mutations ---------- */
  async function fbRestWrite(method, subpath, payload) {
    const clean = String(subpath || '').replace(/^\/+|\/+$/g, '');
    const path = clean ? `${FIREBASE_ROOT}/${clean}` : FIREBASE_ROOT;
    const res = await fetch(`${firebaseConfig.databaseURL}/${path}.json`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json().catch(() => null);
  }

  function fbWrite(method, sdkMethod, subpath, payload, errLabel) {
    const fallback = () => fbRestWrite(method, subpath, payload).catch(err => {
      addLog(`${errLabel} (${subpath}): ${err.message || err}`, 'alert');
      showToast('Lỗi ghi Firebase — kiểm tra kết nối mạng', 'danger');
    });
    if (!db) return fallback();
    return db.ref(`${FIREBASE_ROOT}/${subpath}`)[sdkMethod](payload).catch(() => fallback());
  }

  const fbUpdate = (subpath, payload) => fbWrite('PATCH', 'update', subpath, payload, 'Lỗi ghi Firebase');
  const fbSet    = (subpath, payload) => fbWrite('PUT', 'set', subpath, payload, 'Lỗi đồng bộ Firebase');

  function toggleCustomDevice(roomKey, fnId, forceVal) {
    const rm = state.customRooms[roomKey];
    const fn = rm?.chuc_nang?.[fnId];
    if (!fn) return;
    const next = typeof forceVal === 'boolean' ? forceVal : !toBool(fn.trang_thai, false);
    fn.trang_thai = next;
    saveCustomRoomsLocal();
    fbUpdate(`${CUSTOM_ROOMS_NODE}/${roomKey}/chuc_nang/${fnId}`, { trang_thai: next });
    const label = `${fn.ten || fnId} (${rm.thong_tin?.ten_phong || roomKey})`;
    addLog(`Người dùng đã ${next ? 'bật' : 'tắt'} ${label}`, 'device');
    showToast(`Đã ${next ? 'bật' : 'tắt'} ${label}`);
    render();
  }

  function setDevice(key, val, source = 'Người dùng', silentToast = false) {
    if (String(key).startsWith('custom:')) {
      const [, rk, fnId] = String(key).split(':');
      toggleCustomDevice(rk, fnId, !!val);
      return;
    }
    const next = !!val;
    state.dev[key] = next;
    const map = {
      den1:     { path: 'Phong1',    field: 'trang_thai_den_1',   label: 'Đèn 1 (Phòng 1)', on: 'bật',  off: 'tắt' },
      den2:     { path: 'Phong2',    field: 'trang_thai_den_2',   label: 'Đèn 2 (Phòng 2)', on: 'bật',  off: 'tắt' },
      quat:     { path: 'Phong3',    field: 'trang_thai_quat',    label: 'Quạt Phòng 3',    on: 'bật',  off: 'tắt' },
      cua:      { path: 'DieuKhien', field: 'trang_thai_cua',     label: 'Cửa chính',       on: 'mở',   off: 'đóng' },
      relay4:   { path: 'DieuKhien', field: 'trang_thai_relay_4', label: 'Relay 4',         on: 'bật',  off: 'tắt' },
      autoMode: { path: 'DieuKhien', field: 'che_do_tu_dong',     label: 'Tự động phơi đồ', on: 'bật',  off: 'tắt' },
      mic:      { path: 'DieuKhien', field: 'bat_mic_inmp441',    label: 'Micro AI Meimei', on: 'bật',  off: 'tắt' }
    };
    const cfg = map[key];
    if (!cfg) return;
    const text = `${source} đã ${next ? cfg.on : cfg.off} ${cfg.label}`;
    addLog(text, 'device');
    if (!silentToast) showToast(`Đã ${next ? cfg.on : cfg.off} ${cfg.label}`);
    // Thao tác thủ công trên Web App: ghi rõ nguồn lệnh cửa để ESP8266 không bắt xác thực SmartKey
    if (key === 'cua') {
      fbUpdate(cfg.path, { [cfg.field]: next, nguon_lenh_cua: 'web_manual' });
    } else {
      fbSet(`${cfg.path}/${cfg.field}`, next);
    }
    render();
  }

  function toggleClothes(manualThu) {
    const nextThu = typeof manualThu === 'boolean' ? manualThu : !isClothesCollected();
    state.dev.autoMode = false;
    state.san.thuManual = nextThu;
    fbUpdate('DieuKhien', { che_do_tu_dong: false, thu_quan_ao_thu_cong: nextThu });
    const msg = nextThu ? 'Giàn phơi (thủ công): thu quần áo vào mái che (90°)' : 'Giàn phơi (thủ công): đẩy quần áo ra phơi (0°)';
    addLog(msg, 'device');
    showToast(nextThu ? 'Đã thu quần áo vào mái che' : 'Đã đẩy giàn phơi ra ngoài sân');
    render();
  }

  function setOledPage(page) {
    const p = Number(page);
    state.sys.oledPage = p;
    fbUpdate('DieuKhien', { trang_oled: p });
    addLog(`OLED ESP32 chuyển sang trang: ${OLED_NAMES[p] || p}`, 'ai');
    showToast(`OLED ESP32 → ${OLED_NAMES[p] || p}`);
    render();
  }

  /* ---------- Mode / Scene Registry (Sync with Firebase /NhaThongMinh/CheDo) ---------- */
  // Mẫu khởi tạo CHỈ dùng khi /NhaThongMinh/CheDo/<key> chưa có trên Firebase; không bao giờ ghi đè cấu hình đã lưu.
  const DEFAULT_MODES = {
    home: {
      ten: 'Vào nhà',
      tu_khoa: ['vao nha', 've nha', 'o nha'],
      thiet_bi: { den1: true, den2: true, quat: true, cua: true, mic: true, trang_oled: 4 }
    },
    away: {
      ten: 'Ra ngoài',
      tu_khoa: ['ra ngoai', 'di vang', 'roi nha', 'ra khoi nha'],
      thiet_bi: { den1: false, den2: false, quat: false, relay4: false, cua: false, autoMode: true }
    },
    sleep: {
      ten: 'Đi ngủ',
      tu_khoa: ['di ngu', 'ngu ngon', 'ban dem'],
      thiet_bi: { den1: false, den2: false, quat: true, relay4: false, cua: false, trang_oled: 4 }
    },
    vent: {
      ten: 'Thông gió',
      tu_khoa: ['thong gio', 'thoang khi', 'lam mat'],
      thiet_bi: { quat: true, relay4: true, cua: true }
    },
    living: {
      ten: 'Sinh hoạt',
      tu_khoa: ['sinh hoat', 'tiep khach'],
      thiet_bi: { den1: true, den2: true, quat: true }
    }
  };

  let modesSeededOnce = false;

  function ensureFirebaseModesExist(data) {
    if (modesSeededOnce || !db || !data || typeof data !== 'object') return;
    modesSeededOnce = true;
    const existing = (data[MODES_NODE] && typeof data[MODES_NODE] === 'object') ? data[MODES_NODE] : {};
    const missing = {};
    Object.entries(DEFAULT_MODES).forEach(([k, cfg]) => {
      if (!existing[k] || typeof existing[k] !== 'object') {
        missing[`${MODES_NODE}/${k}`] = cfg;
      }
    });
    if (Object.keys(missing).length) {
      db.ref(FIREBASE_ROOT).update(missing).catch(() => {});
    }
  }

  function extractModeDeviceMap(modeCfg) {
    if (!modeCfg || typeof modeCfg !== 'object') return {};
    const raw = {};
    if (modeCfg.thiet_bi && typeof modeCfg.thiet_bi === 'object') Object.assign(raw, modeCfg.thiet_bi);
    const branchPairs = [['Phong1', 'Phong1'], ['p1', 'Phong1'], ['Phong2', 'Phong2'], ['p2', 'Phong2'], ['Phong3', 'Phong3'], ['p3', 'Phong3'], ['DieuKhien', 'DieuKhien'], ['dk', 'DieuKhien']];
    branchPairs.forEach(([bk, target]) => {
      if (modeCfg[bk] && typeof modeCfg[bk] === 'object') {
        Object.entries(modeCfg[bk]).forEach(([fk, fv]) => { raw[`${target}/${fk}`] = fv; });
      }
    });
    const aliases = {
      den1: 'den1', den_1: 'den1', trang_thai_den_1: 'den1', 'phong1/trang_thai_den_1': 'den1',
      den2: 'den2', den_2: 'den2', trang_thai_den_2: 'den2', 'phong2/trang_thai_den_2': 'den2',
      quat: 'quat', trang_thai_quat: 'quat', 'phong3/trang_thai_quat': 'quat',
      relay4: 'relay4', relay_4: 'relay4', trang_thai_relay_4: 'relay4', 'dieukhien/trang_thai_relay_4': 'relay4',
      cua: 'cua', trang_thai_cua: 'cua', 'dieukhien/trang_thai_cua': 'cua',
      automode: 'autoMode', auto_mode: 'autoMode', che_do_tu_dong: 'autoMode', 'dieukhien/che_do_tu_dong': 'autoMode',
      thu: 'thu', gian_phoi: 'thu', thu_quan_ao_thu_cong: 'thu', 'dieukhien/thu_quan_ao_thu_cong': 'thu',
      mic: 'mic', bat_mic: 'mic', bat_mic_inmp441: 'mic', 'dieukhien/bat_mic_inmp441': 'mic',
      trang_oled: 'trang_oled', oled: 'trang_oled', 'dieukhien/trang_oled': 'trang_oled'
    };
    const out = {};
    Object.entries(raw).forEach(([k, v]) => {
      if (v === undefined || v === null) return;
      const ks = String(k).trim();
      if (ks.startsWith('custom:')) { out[ks] = toBool(v, false); return; }
      const canonical = aliases[ks.replace(/^\/+/, '').toLowerCase()];
      if (!canonical) return;
      out[canonical] = canonical === 'trang_oled' ? toNum(v, 4) : toBool(v, false);
    });
    return out;
  }

  // Bảng Callback đồng bộ thiết bị khi kích hoạt chế độ trên Web App (dùng chung cấu trúc multi-path với AI Server)
  const MODE_DEVICE_CALLBACKS = {
    den1:       (v, p) => { state.dev.den1 = !!v; p['Phong1/trang_thai_den_1'] = !!v; },
    den2:       (v, p) => { state.dev.den2 = !!v; p['Phong2/trang_thai_den_2'] = !!v; },
    quat:       (v, p) => { state.dev.quat = !!v; p['Phong3/trang_thai_quat'] = !!v; },
    relay4:     (v, p) => { state.dev.relay4 = !!v; p['DieuKhien/trang_thai_relay_4'] = !!v; },
    autoMode:   (v, p) => { state.dev.autoMode = !!v; p['DieuKhien/che_do_tu_dong'] = !!v; },
    thu:        (v, p, dm) => {
      state.san.thuManual = !!v;
      if (dm.autoMode === undefined) { state.dev.autoMode = false; p['DieuKhien/che_do_tu_dong'] = false; }
      p['DieuKhien/thu_quan_ao_thu_cong'] = !!v;
    },
    mic:        (v, p) => { state.dev.mic = !!v; p['DieuKhien/bat_mic_inmp441'] = !!v; },
    trang_oled: (v, p) => { const n = toNum(v, 4); state.sys.oledPage = n; p['DieuKhien/trang_oled'] = n; },
    cua:        (v, p) => {
      state.dev.cua = !!v;
      p['DieuKhien/nguon_lenh_cua'] = 'web_manual';
      p['DieuKhien/trang_thai_cua'] = !!v;
    }
  };

  function applyScene(sceneKey) {
    const sc = (state.modes && state.modes[sceneKey]) || DEFAULT_MODES[sceneKey];
    if (!sc) return;
    const modeName = sc.ten || sc.name || sceneKey;
    const deviceMap = extractModeDeviceMap(sc);
    const multiPayload = { 'DieuKhien/che_do_hien_tai': sceneKey };
    state.sys.activeMode = sceneKey;

    Object.entries(deviceMap).forEach(([devKey, targetVal]) => {
      if (devKey.startsWith('custom:')) {
        const [, rk, fnId] = devKey.split(':');
        if (rk && fnId) {
          if (state.customRooms[rk]?.chuc_nang?.[fnId]) {
            state.customRooms[rk].chuc_nang[fnId].trang_thai = !!targetVal;
          }
          multiPayload[`${CUSTOM_ROOMS_NODE}/${rk}/chuc_nang/${fnId}/trang_thai`] = !!targetVal;
        }
      } else if (MODE_DEVICE_CALLBACKS[devKey]) {
        MODE_DEVICE_CALLBACKS[devKey](targetVal, multiPayload, deviceMap);
      }
    });

    const branchUpdates = {};
    Object.entries(multiPayload).forEach(([fullPath, val]) => {
      const idx = fullPath.lastIndexOf('/');
      if (idx <= 0) return;
      const branch = fullPath.slice(0, idx);
      const field = fullPath.slice(idx + 1);
      (branchUpdates[branch] || (branchUpdates[branch] = {}))[field] = val;
    });
    Object.entries(branchUpdates).forEach(([branch, fields]) => {
      fbUpdate(branch, fields);
    });
    addLog(`Kích hoạt ngữ cảnh nhanh: ${modeName}`, 'device');
    showToast(`Đã áp dụng ngữ cảnh: ${modeName}`, 'ok');
    render();
  }

  function clearGasLeak() {
    force.gas = false;
    state.p3.gasLeak = false;
    state.p3.gasPct = 0;
    state.p3.gasAnalog = 0;
    state.p3.gasMsg = 'An toàn';
    fbUpdate('Phong3', { ro_ri_gas: false, canh_bao_gas: 'An toàn', nong_do_gas_phan_tram: 0, gas_analog: 0 });
    addLog('Đã đặt lại trạng thái cảnh báo khí gas Phòng 3', 'alert');
    showToast('Đã tắt cảnh báo rò rỉ khí gas', 'ok');
    render();
  }

  function clearFireAlarm() {
    force.fire = false;
    state.p2.fire = false;
    state.p2.firePct = 0;
    state.p2.fireMsg = 'An toàn';
    fbUpdate('Phong2', { co_chay: false, canh_bao_chay: 'An toàn', cuong_do_lua_phan_tram: 0 });
    addLog('Đã đặt lại trạng thái báo cháy Phòng 2', 'alert');
    showToast('Đã tắt cảnh báo cháy Phòng 2', 'ok');
    render();
  }

  function runDemo(kind) {
    if (kind === 'gas') {
      force.gas = !force.gas;
      state.p3.gasLeak = force.gas;
      state.p3.gasAnalog = force.gas ? 2450 : 180;
      state.p3.gasPct = force.gas ? 60 : 4;
      state.p3.gasMsg = force.gas ? 'CẢNH BÁO: RÒ RỈ KHÍ GAS!' : 'An toàn';
      fbUpdate('Phong3', { ro_ri_gas: state.p3.gasLeak, gas_analog: state.p3.gasAnalog, nong_do_gas_phan_tram: state.p3.gasPct, canh_bao_gas: state.p3.gasMsg });
      addLog(force.gas ? 'Kiểm thử: Kích hoạt rò rỉ gas P3 (ADC 2450)' : 'Kiểm thử: Tắt rò rỉ gas P3', 'alert');
      showToast(force.gas ? 'Đã gửi giả lập Rò rỉ Gas P3' : 'Đã tắt giả lập Gas P3', force.gas ? 'danger' : 'ok');
    } else if (kind === 'fire') {
      force.fire = !force.fire;
      state.p2.fire = force.fire;
      state.p2.firePct = force.fire ? 88 : 0;
      state.p2.fireMsg = force.fire ? 'CẢNH BÁO: CÓ CHÁY!' : 'An toàn';
      fbUpdate('Phong2', { co_chay: state.p2.fire, cuong_do_lua_phan_tram: state.p2.firePct, canh_bao_chay: state.p2.fireMsg });
      addLog(force.fire ? 'Kiểm thử: Kích hoạt báo cháy P2 (88%)' : 'Kiểm thử: Tắt báo cháy P2', 'alert');
      showToast(force.fire ? 'Đã gửi giả lập Báo cháy P2' : 'Đã tắt giả lập Cháy P2', force.fire ? 'danger' : 'ok');
    } else if (kind === 'rain') {
      const nextRain = !state.san.mua;
      state.san.mua = nextRain;
      state.san.rainPct = nextRain ? 85 : 0;
      state.san.rainMsg = nextRain ? 'Có mưa' : 'Không mưa';
      fbUpdate('NgoaiTroi', { co_mua: nextRain, trang_thai_mua: state.san.rainMsg, muc_do_mua_phan_tram: state.san.rainPct });
      addLog(nextRain ? 'Kiểm thử: Trời đang mưa (85%)' : 'Kiểm thử: Trời đã tạnh mưa', 'device');
      showToast(nextRain ? 'Mô phỏng: Trời đang mưa' : 'Mô phỏng: Trời tạnh mưa');
    } else if (kind === 'hot') {
      force.hot = !force.hot;
      state.p1.t = force.hot ? 41.2 : 29.2;
      state.p2.t = force.hot ? 40.8 : 28.8;
      state.p3.t = force.hot ? 41.5 : 27.5;
      fbUpdate('Phong1', { nhiet_do: state.p1.t });
      fbUpdate('Phong2', { nhiet_do: state.p2.t });
      fbUpdate('Phong3', { nhiet_do: state.p3.t });
      addLog(force.hot ? 'Kiểm thử: Nhiệt độ quá ngưỡng (> 40°C)' : 'Kiểm thử: Nhiệt độ trở lại bình thường', 'alert');
      showToast(force.hot ? 'Mô phỏng: Quá nhiệt > 40°C' : 'Nhiệt độ đã bình thường', force.hot ? 'danger' : 'ok');
    }
    recordHistory();
    render();
  }

  /* ==========================================================================
     CREATE / EDIT ROOM MODAL + DYNAMIC FUNCTION BUILDER + WIFI OTA
     ========================================================================== */
  function pickNextGpio(board, fnType) {
    const used = new Set(modalDraftFns.map(f => String(f.gpio).trim()));
    if (fnType === 'gas' || fnType === 'fire') {
      return board === 'esp8266' ? 'A0' : (used.has('32') ? '35' : '32');
    }
    const pool = BOARD_PINS[board] || BOARD_PINS.esp8266;
    return pool.find(p => p !== 'A0' && !used.has(p)) || pool[0];
  }

  function openRoomModal(editKey = '') {
    const modal = $('roomModal');
    const existing = editKey && state.customRooms[editKey] ? state.customRooms[editKey] : null;
    $('rmEditKey').value = existing ? editKey : '';
    $('roomModalTitle').textContent = existing
      ? `Cấu hình & WiFi OTA — ${existing.thong_tin?.ten_phong || editKey}`
      : 'Tạo phòng mới & Kết nối ESP qua WiFi';

    const nextIdx = 5 + getCustomRoomKeys().length;
    $('rmName').value = existing ? (existing.thong_tin?.ten_phong || '') : '';
    $('rmFbKey').value = existing ? editKey : `Phong${nextIdx}`;
    $('rmFbKey').readOnly = !!existing;
    $('rmDesc').value = existing ? (existing.thong_tin?.mo_ta || '') : '';
    $('rmBoard').value = existing ? (existing.thong_tin?.bo_mach || 'esp8266') : 'esp8266';
    $('rmEspIp').value = existing ? (existing.thong_tin?.esp_ip || '') : '';
    $('rmActiveLow').checked = existing ? toBool(existing.thong_tin?.relay_active_low, true) : true;

    if (existing && existing.chuc_nang) {
      modalDraftFns = Object.entries(existing.chuc_nang).map(([id, f]) => ({
        id,
        loai: f.loai || 'light',
        ten: f.ten || FN_TYPES[f.loai || 'light']?.defaultName || 'Thiết bị',
        gpio: f.gpio || 'D1',
        prevData: f
      }));
    } else {
      modalDraftFns = [
        { id: 'fn_1', loai: 'light', ten: 'Đèn chiếu sáng', gpio: 'D1' },
        { id: 'fn_2', loai: 'fan',   ten: 'Quạt / Điều hòa', gpio: 'D2' },
        { id: 'fn_3', loai: 'dht',   ten: 'Cảm biến DHT22',  gpio: 'D5' }
      ];
    }

    $('otaPingStatus').textContent = 'Chưa kiểm tra kết nối.';
    $('otaUploadStatus').textContent = 'Chọn file .bin và nhập IP ESP để nạp không dây.';
    $('otaProgressWrap').hidden = true;

    setModalTab('config');
    renderModalFns();
    updateOtaPreview();
    if (typeof modal.showModal === 'function') modal.showModal();
    else modal.setAttribute('open', '');
  }

  function closeRoomModal() {
    const modal = $('roomModal');
    if (typeof modal.close === 'function' && modal.open) modal.close();
    else modal.removeAttribute('open');
  }

  function setModalTab(tab) {
    ui.modalTab = tab === 'ota' ? 'ota' : 'config';
    $('rmPaneConfig').hidden = ui.modalTab !== 'config';
    $('rmPaneOta').hidden = ui.modalTab !== 'ota';
    document.querySelectorAll('[data-rm-tab]').forEach(b => {
      b.classList.toggle('active', b.dataset.rmTab === ui.modalTab);
    });
    if (ui.modalTab === 'ota') updateOtaPreview();
  }

  function syncDraftFromInputs() {
    document.querySelectorAll('#rmFnList .fn-row').forEach(row => {
      const idx = Number(row.dataset.idx);
      const item = modalDraftFns[idx];
      if (!item) return;
      item.loai = row.querySelector('[data-fn-field="loai"]').value;
      item.ten = row.querySelector('[data-fn-field="ten"]').value.trim() || FN_TYPES[item.loai].defaultName;
      item.gpio = row.querySelector('[data-fn-field="gpio"]').value.trim() || 'D1';
    });
  }

  function renderModalFns() {
    const board = $('rmBoard').value;
    const pinHints = (BOARD_PINS[board] || BOARD_PINS.esp8266).join(', ');
    $('rmFnList').innerHTML = modalDraftFns.map((f, idx) => `
      <div class="fn-row" data-idx="${idx}">
        <select data-fn-field="loai" aria-label="Loại chức năng">
          ${Object.entries(FN_TYPES).map(([k, meta]) => `<option value="${k}" ${f.loai === k ? 'selected' : ''}>${meta.label}</option>`).join('')}
        </select>
        <input type="text" data-fn-field="ten" value="${escHtml(f.ten)}" placeholder="Tên chức năng (VD: Đèn ngủ)" maxlength="40">
        <input type="text" data-fn-field="gpio" class="mono" value="${escHtml(f.gpio)}" placeholder="GPIO (${pinHints})" maxlength="8">
        <button type="button" class="fn-del-btn" data-del-fn="${idx}" title="Xóa chức năng này" aria-label="Xóa chức năng">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
        </button>
      </div>
    `).join('') || '<div class="activity-empty">Chưa có chức năng nào — hãy bấm "+ Thêm chức năng" phía trên.</div>';

    const fbKey = slugifyFbKey($('rmFbKey').value || $('rmName').value, 'PhongMoi');
    $('rmSyncHint').textContent = `Đồng bộ tự động: /${FIREBASE_ROOT}/${CUSTOM_ROOMS_NODE}/${fbKey}`;
  }

  function buildRoomPayloadFromModal() {
    syncDraftFromInputs();
    const name = $('rmName').value.trim();
    const editKey = $('rmEditKey').value.trim();
    const fbKey = editKey || slugifyFbKey($('rmFbKey').value.trim() || name, `Phong${5 + getCustomRoomKeys().length}`);
    const board = $('rmBoard').value;
    const espIp = $('rmEspIp').value.trim();
    const activeLow = $('rmActiveLow').checked;
    const desc = $('rmDesc').value.trim() || `${board.toUpperCase()}${espIp ? ' · IP ' + espIp : ''} · Đồng bộ Firebase`;

    const chucNang = {};
    modalDraftFns.forEach((f, i) => {
      const id = f.id || `fn_${i + 1}`;
      const prev = f.prevData || {};
      const base = { loai: f.loai, ten: f.ten || FN_TYPES[f.loai].defaultName, gpio: f.gpio || 'D1' };
      if (FN_TYPES[f.loai]?.actuator) {
        base.trang_thai = toBool(prev.trang_thai, false);
      } else if (f.loai === 'dht') {
        base.nhiet_do = prev.nhiet_do ?? 28.5;
        base.do_am = prev.do_am ?? 64.0;
      } else if (f.loai === 'gas') {
        base.ro_ri_gas = toBool(prev.ro_ri_gas, false);
        base.gas_pct = prev.gas_pct ?? 3;
        base.gas_adc = prev.gas_adc ?? 150;
      } else if (f.loai === 'fire') {
        base.co_chay = toBool(prev.co_chay, false);
        base.lua_pct = prev.lua_pct ?? 0;
      }
      chucNang[id] = base;
    });

    return {
      fbKey,
      roomData: {
        thong_tin: {
          ten_phong: name || fbKey,
          mo_ta: desc,
          bo_mach: board,
          esp_ip: espIp,
          relay_active_low: activeLow,
          cap_nhat_luc: Date.now()
        },
        chuc_nang: chucNang
      }
    };
  }

  function generateUniversalInoCode(fbKey, roomData) {
    const is32 = roomData.thong_tin.bo_mach === 'esp32';
    return `/* =========================================================================
 * FIRMWARE NỀN ĐA NĂNG (${is32 ? 'ESP32' : 'ESP8266 NodeMCU'}) — TỰ NHẬN PHÒNG & CHÂN QUA WIFI + OTA
 * Nhánh mặc định: /NhaThongMinh/PhongMoRong/${fbKey}
 * Nạp 1 lần duy nhất! Mọi thay đổi chân GPIO / thêm chức năng hoặc nạp .bin mới
 * đều thực hiện không dây qua WiFi từ Web (/config, /update & Firebase RTDB).
 * ========================================================================= */
#include <Arduino.h>
${is32 ? '#include <WiFi.h>\n#include <WebServer.h>\n#include <Update.h>' : '#include <ESP8266WiFi.h>\n#include <ESP8266WebServer.h>\n#include <ESP8266HTTPUpdateServer.h>'}
#include <ArduinoOTA.h>
#include <EEPROM.h>
#include <Firebase_ESP_Client.h>
#include "addons/TokenHelper.h"
#include "addons/RTDBHelper.h"

#define WIFI_SSID     "iPhone"
#define WIFI_PASSWORD "244466666"
#define API_KEY       "${firebaseConfig.apiKey}"
#define DATABASE_URL  "${firebaseConfig.databaseURL}"

String roomKey = "${fbKey}";
bool relayActiveLow = ${roomData.thong_tin.relay_active_low ? 'true' : 'false'};

${is32 ? 'WebServer server(80);' : 'ESP8266WebServer server(80);\nESP8266HTTPUpdateServer httpUpdater;'}
FirebaseData fbdo;
FirebaseAuth auth;
FirebaseConfig config;
unsigned long lastSync = 0;

int resolvePin(const String& s) {
  if (s == "D0") return 16; if (s == "D1") return 5;  if (s == "D2") return 4;
  if (s == "D3") return 0;  if (s == "D4") return 2;  if (s == "D5") return 14;
  if (s == "D6") return 12; if (s == "D7") return 13; if (s == "D8") return 15;
  if (s == "A0") return A0;
  return s.toInt();
}

void writeRelay(int pin, bool on) {
  if (relayActiveLow) {
    if (on) { pinMode(pin, OUTPUT); digitalWrite(pin, LOW); }
    else    { pinMode(pin, INPUT); }
  } else {
    pinMode(pin, OUTPUT);
    digitalWrite(pin, on ? HIGH : LOW);
  }
}

void addCors() {
  server.sendHeader("Access-Control-Allow-Origin", "*");
  server.sendHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  server.sendHeader("Access-Control-Allow-Headers", "Content-Type");
}

void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  while (WiFi.status() != WL_CONNECTED) { delay(300); }

  // 1. Cho phép nạp OTA qua mạng WiFi (cổng HTTP /update & ArduinoOTA)
  ${is32
    ? `server.on("/update", HTTP_POST, []() {
    addCors();
    server.send(200, "text/plain", Update.hasError() ? "FAIL" : "OK");
    delay(400); ESP.restart();
  }, []() {
    HTTPUpload& up = server.upload();
    if (up.status == UPLOAD_FILE_START) Update.begin(UPDATE_SIZE_UNKNOWN);
    else if (up.status == UPLOAD_FILE_WRITE) Update.write(up.buf, up.currentSize);
    else if (up.status == UPLOAD_FILE_END) Update.end(true);
  });`
    : 'httpUpdater.setup(&server, "/update");'}

  // 2. Endpoint kiểm tra trạng thái & đổi nhánh phòng từ Web qua WiFi
  server.on("/status", HTTP_GET, []() {
    addCors();
    server.send(200, "application/json",
      "{\\"ok\\":true,\\"room\\":\\"" + roomKey + "\\",\\"ip\\":\\"" + WiFi.localIP().toString() + "\\"}");
  });
  server.on("/config", HTTP_OPTIONS, []() { addCors(); server.send(204); });
  server.on("/config", HTTP_POST, []() {
    addCors();
    if (server.hasArg("room")) roomKey = server.arg("room");
    server.send(200, "application/json", "{\\"ok\\":true,\\"room\\":\\"" + roomKey + "\\"}");
  });
  server.begin();

  ArduinoOTA.setHostname(("esp-" + roomKey).c_str());
  ArduinoOTA.begin();

  // 3. Kết nối Firebase RTDB tự động đọc cấu hình chân & trạng thái phòng
  config.api_key = API_KEY;
  config.database_url = DATABASE_URL;
  config.token_status_callback = tokenStatusCallback;
  Firebase.begin(&config, &auth);
  Firebase.reconnectWiFi(true);
  Firebase.signUp(&config, &auth, "", "");
}

void loop() {
  server.handleClient();
  ArduinoOTA.handle();

  if (Firebase.ready() && millis() - lastSync > 1200) {
    lastSync = millis();
    String base = "/NhaThongMinh/PhongMoRong/" + roomKey;
    Firebase.RTDB.setString(&fbdo, base + "/thong_tin/esp_ip", WiFi.localIP().toString());
    if (Firebase.RTDB.getJSON(&fbdo, base + "/chuc_nang")) {
      FirebaseJson root = fbdo.to<FirebaseJson>();
      size_t len = root.iteratorBegin();
      for (size_t i = 0; i < len; i++) {
        int type; String fnId, raw;
        root.iteratorGet(i, type, fnId, raw);
        if (!raw.startsWith("{")) continue;
        FirebaseJson fn; fn.setJsonData(raw);
        FirebaseJsonData dLoai, dGpio, dSt;
        fn.get(dLoai, "loai"); fn.get(dGpio, "gpio"); fn.get(dSt, "trang_thai");
        if (!dLoai.success || !dGpio.success) continue;
        String loai = dLoai.to<String>();
        int pin = resolvePin(dGpio.to<String>());
        if (loai == "light" || loai == "fan" || loai == "plug") {
          writeRelay(pin, dSt.success ? dSt.to<bool>() : false);
        }
      }
      root.iteratorEnd();
    }
  }
}`;
  }

  function updateOtaPreview() {
    const { fbKey, roomData } = buildRoomPayloadFromModal();
    const ip = roomData.thong_tin.esp_ip || '192.168.1.120';
    $('otaTargetUrl').textContent = `http://${ip}/config`;
    $('rmCodePreview').textContent = generateUniversalInoCode(fbKey, roomData);
  }

  async function pingEspOverWifi() {
    const ip = $('rmEspIp').value.trim();
    if (!ip) {
      $('otaPingStatus').textContent = 'Vui lòng nhập địa chỉ IP WiFi của ESP ở Tab 1 trước.';
      return;
    }
    $('otaPingStatus').textContent = `Đang kiểm tra http://${ip}/status …`;
    try {
      const ctrl = new AbortController();
      const tid = setTimeout(() => ctrl.abort(), 3500);
      const res = await fetch(`http://${ip}/status`, { signal: ctrl.signal });
      clearTimeout(tid);
      const txt = await res.text();
      $('otaPingStatus').textContent = `ESP trực tuyến (${res.status}): ${txt}`;
      showToast(`Đã kết nối thành công tới ESP tại ${ip}`, 'ok');
    } catch (err) {
      $('otaPingStatus').textContent = `Chưa phản hồi trực tiếp qua HTTP (${err.message || 'timeout'}) — ESP vẫn sẽ tự nhận cấu hình qua Firebase nếu đang kết nối WiFi.`;
    }
  }

  async function pushConfigOverWifi() {
    const { fbKey, roomData } = buildRoomPayloadFromModal();
    state.customRooms[fbKey] = roomData;
    saveCustomRoomsLocal();
    await fbSet(`${CUSTOM_ROOMS_NODE}/${fbKey}`, roomData);
    render();

    const ip = roomData.thong_tin.esp_ip;
    if (!ip) {
      $('otaPingStatus').textContent = `Đã lưu lên Firebase /${FIREBASE_ROOT}/${CUSTOM_ROOMS_NODE}/${fbKey}. (Chưa nhập IP nội bộ để gọi HTTP trực tiếp).`;
      showToast(`Đã đồng bộ phòng "${roomData.thong_tin.ten_phong}" lên Firebase`, 'ok');
      return;
    }

    $('otaPingStatus').textContent = `Đang đẩy cấu hình tới http://${ip}/config?room=${encodeURIComponent(fbKey)} …`;
    try {
      const ctrl = new AbortController();
      const tid = setTimeout(() => ctrl.abort(), 4000);
      const res = await fetch(`http://${ip}/config?room=${encodeURIComponent(fbKey)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room: fbKey, ...roomData }),
        signal: ctrl.signal
      });
      clearTimeout(tid);
      $('otaPingStatus').textContent = `Đã cấp phát qua WiFi thành công (HTTP ${res.status}) & đồng bộ Firebase!`;
      addLog(`Cấp phát cấu hình phòng ${fbKey} qua WiFi tới ESP (${ip})`, 'ai');
      showToast(`ESP (${ip}) đã nhận cấu hình phòng mới qua WiFi!`, 'ok');
    } catch (err) {
      $('otaPingStatus').textContent = `Đã đồng bộ lên Firebase /${CUSTOM_ROOMS_NODE}/${fbKey}! (HTTP nội bộ ${ip} không phản hồi trực tiếp — ESP sẽ tự tải cấu hình từ Firebase).`;
      showToast('Đã đồng bộ cấu hình phòng lên Firebase!', 'ok');
    }
  }

  function uploadBinOtaOverWifi() {
    const ip = $('rmEspIp').value.trim();
    const fileInput = $('otaBinFile');
    const file = fileInput.files && fileInput.files[0];
    if (!ip) {
      $('otaUploadStatus').textContent = 'Vui lòng nhập địa chỉ IP WiFi của ESP ở Tab 1.';
      showToast('Chưa nhập địa chỉ IP của ESP', 'danger');
      return;
    }
    if (!file) {
      $('otaUploadStatus').textContent = 'Vui lòng chọn tệp firmware (.bin) trước khi nạp.';
      showToast('Chưa chọn file firmware .bin', 'danger');
      return;
    }

    const wrap = $('otaProgressWrap'), fill = $('otaProgressFill');
    wrap.hidden = false;
    fill.style.width = '0%';
    $('otaUploadStatus').textContent = `Đang nạp không dây ${file.name} tới http://${ip}/update …`;

    const formData = new FormData();
    formData.append('update', file, file.name);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `http://${ip}/update`, true);
    xhr.upload.onprogress = e => {
      if (e.lengthComputable) {
        const pct = Math.round((e.loaded / e.total) * 100);
        fill.style.width = `${pct}%`;
        $('otaUploadStatus').textContent = `Đang truyền qua WiFi: ${pct}% (${(e.loaded / 1024).toFixed(0)} / ${(e.total / 1024).toFixed(0)} KB)`;
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        fill.style.width = '100%';
        $('otaUploadStatus').textContent = `Nạp WiFi OTA hoàn tất! ESP (${ip}) đang tự khởi động lại với firmware mới.`;
        addLog(`Nạp thành công firmware OTA (${file.name}) qua WiFi cho ESP ${ip}`, 'ai');
        showToast('Nạp code qua WiFi thành công!', 'ok');
      } else {
        $('otaUploadStatus').textContent = `ESP trả về mã lỗi HTTP ${xhr.status}: ${xhr.responseText || 'Thất bại'}`;
        showToast(`Lỗi nạp OTA: HTTP ${xhr.status}`, 'danger');
      }
    };
    xhr.onerror = () => {
      $('otaUploadStatus').textContent = `Không kết nối được tới http://${ip}/update — hãy kiểm tra IP ESP cùng mạng WiFi và đang mở cổng OTA.`;
      showToast('Không kết nối được tới cổng WiFi OTA của ESP', 'danger');
    };
    xhr.send(formData);
  }

  function deleteCustomRoom(roomKey) {
    const rm = state.customRooms[roomKey];
    if (!rm) return;
    const name = rm.thong_tin?.ten_phong || roomKey;
    if (!window.confirm(`Xóa phòng "${name}" khỏi giao diện và Firebase /${FIREBASE_ROOT}/${CUSTOM_ROOMS_NODE}/${roomKey}?`)) return;
    delete state.customRooms[roomKey];
    saveCustomRoomsLocal();
    if (db) db.ref(`${FIREBASE_ROOT}/${CUSTOM_ROOMS_NODE}/${roomKey}`).remove().catch(() => {});
    if (ui.roomFilter === roomKey) ui.roomFilter = 'all';
    addLog(`Đã xóa phòng mở rộng: ${name} (${roomKey})`, 'device');
    showToast(`Đã xóa phòng "${name}"`);
    render();
  }

  /* ---------- Sparkline SVG Builder ---------- */
  function recordHistory() {
    const tAvg = avg(getAllTemps());
    const hAvg = avg(getAllHums());
    if (tAvg != null) { history.temp.push(tAvg); if (history.temp.length > 20) history.temp.shift(); }
    if (hAvg != null) { history.hum.push(hAvg); if (history.hum.length > 20) history.hum.shift(); }
    history.gas.push(state.p3.gasAnalog ?? 0);
    if (history.gas.length > 20) history.gas.shift();
  }

  function sparklineSvg(vals, strokeColor, minBound, maxBound) {
    if (!vals.length) return '';
    const pts = vals.length === 1 ? [vals[0], vals[0]] : vals;
    const w = 88, h = 30;
    const lo = minBound != null ? Math.min(minBound, ...pts) : Math.min(...pts) - 1;
    const hi = maxBound != null ? Math.max(maxBound, ...pts) : Math.max(...pts) + 1;
    const span = Math.max(1, hi - lo);
    const coords = pts.map((v, i) => {
      const x = (i / (pts.length - 1)) * w;
      const y = h - ((v - lo) / span) * (h - 6) - 3;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    const poly = coords.join(' ');
    const area = `0,${h} ${poly} ${w},${h}`;
    return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
      <polygon points="${area}" fill="${strokeColor}" fill-opacity="0.14"/>
      <polyline points="${poly}" fill="none" stroke="${strokeColor}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>`;
  }

  /* ---------- Render Functions ---------- */
  function badgeClass(code) {
    if (code === 'bad') return 'badge-bad';
    if (code === 'warn') return 'badge-warn';
    if (code === 'ok') return 'badge-ok';
    return '';
  }

  function progressBar(val, min, max, labels, fillCls = '') {
    const pct = val == null ? 0 : Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100));
    return `
      <div class="progress-track"><div class="progress-fill ${fillCls}" style="width:${pct.toFixed(1)}%"></div></div>
      <div class="progress-scale">${labels.map(l => `<span>${l}</span>`).join('')}</div>
    `;
  }

  function renderHeaderAndSidebar() {
    const lv = roomLevels();
    const tAvg = avg(getAllTemps());
    const devices = getDevicesList();
    const activeCount = devices.filter(d => d.on).length;
    const hasAlert = Object.values(lv).some(v => v === 'bad');
    const customKeys = getCustomRoomKeys();

    $('topAvgTemp').textContent = tAvg != null ? `${tAvg.toFixed(1)}°C` : '--°C';
    $('topWeather').textContent = state.san.mua ? `Mưa ${state.san.rainPct ?? 0}%` : 'Khô ráo';
    $('topActiveCount').textContent = `${activeCount} thiết bị bật`;
    $('navSafetyDot').hidden = !hasAlert;
    $('navRoomBadge').textContent = String(4 + customKeys.length);

    // Sidebar quick room list (4 built-in + custom rooms)
    const quickVals = {
      1: `${fmt(state.p1.t)}°C`,
      2: state.p2.fire ? 'CHÁY!' : `${fmt(state.p2.t)}°C`,
      3: isGasDanger() ? 'GAS!' : `${fmt(state.p3.t)}°C`,
      4: state.san.mua ? 'Mưa' : 'Khô'
    };
    const builtInHtml = [1, 2, 3, 4].map(r => `
      <button type="button" class="room-quick-item" data-action="open-room" data-room="${r}">
        <span class="room-quick-left">
          <span class="status-dot ${lv[r] || 'ok'}"></span>
          <span>${ROOM_INFO[r].short}</span>
        </span>
        <span class="room-quick-val">${quickVals[r]}</span>
      </button>
    `).join('');

    const customHtml = customKeys.map(rk => {
      const rm = state.customRooms[rk];
      const fns = Object.values(rm?.chuc_nang || {});
      const dht = fns.find(f => f.loai === 'dht');
      const quick = dht ? `${fmt(dht.nhiet_do)}°C` : `${fns.length} CN`;
      return `
        <button type="button" class="room-quick-item" data-action="open-room" data-room="${escHtml(rk)}">
          <span class="room-quick-left">
            <span class="status-dot ${lv[rk] || 'ok'}"></span>
            <span>${escHtml(rm?.thong_tin?.ten_phong || rk)}</span>
          </span>
          <span class="room-quick-val">${quick}</span>
        </button>
      `;
    }).join('');

    $('sidebarRooms').innerHTML = builtInHtml + customHtml;

    $('sidebarEspIp').textContent = state.sys.esp32Ip || '--';
    if ($('sysEspIp')) $('sysEspIp').textContent = state.sys.esp32Ip || '--';
    if ($('sysLastSync')) $('sysLastSync').textContent = state.sys.lastSync ? state.sys.lastSync.toLocaleTimeString('vi-VN') : '--';
  }

  function renderEmergencyBanner() {
    const gasBad = isGasDanger();
    const fireBad = !!state.p2.fire;
    const overTemp = getAllTemps().some(v => v >= TEMP_FAN_ON);
    const msgs = [];
    if (fireBad) msgs.push(`Phòng 2 phát hiện CÓ CHÁY (${state.p2.firePct}%)`);
    if (gasBad) msgs.push(`Phòng 3 phát hiện RÒ RỈ KHÍ GAS (ADC ${state.p3.gasAnalog})`);
    if (overTemp) msgs.push(`Nhiệt độ vượt ngưỡng ${TEMP_FAN_ON}°C`);

    // Check custom rooms for fire/gas alerts
    for (const rk of getCustomRoomKeys()) {
      const rm = state.customRooms[rk];
      const rName = rm?.thong_tin?.ten_phong || rk;
      for (const fn of Object.values(rm?.chuc_nang || {})) {
        if (fn.loai === 'fire' && toBool(fn.co_chay)) msgs.push(`${rName} phát hiện CÓ CHÁY!`);
        if (fn.loai === 'gas' && (toBool(fn.ro_ri_gas) || toNum(fn.gas_adc, 0) > GAS_WARN_ADC)) msgs.push(`${rName} RÒ RỈ KHÍ GAS!`);
      }
    }

    const banner = $('emergencyBanner');
    banner.hidden = msgs.length === 0;
    $('emergencyText').textContent = msgs.join(' · ');
    $('btnBannerClearFire').hidden = !fireBad;
    $('btnBannerClearGas').hidden = !gasBad;
    $('btnBannerFan').hidden = !(gasBad || overTemp) || state.dev.quat;
  }

  function renderOverview() {
    const lv = roomLevels();
    const tAvg = avg(getAllTemps());
    const hAvg = avg(getAllHums());
    const gl = gasLevel();
    const collected = isClothesCollected();
    const hasAlert = Object.values(lv).some(v => v === 'bad');

    const hr = new Date().getHours();
    const greet = hr < 11 ? 'Chào buổi sáng' : hr < 14 ? 'Chào buổi trưa' : hr < 18 ? 'Chào buổi chiều' : 'Chào buổi tối';
    $('heroGreeting').textContent = `${greet}, anh Thiện`;
    $('heroAiReply').textContent = state.sys.aiReply || '--';
    const heroBadge = $('heroStatusBadge');
    heroBadge.classList.toggle('danger', hasAlert);
    heroBadge.innerHTML = `<span class="pulse-dot"></span>${hasAlert ? 'Cảnh báo an toàn đang kích hoạt' : (state.sys.connected ? 'Hệ thống an toàn · Trực tuyến' : 'Chế độ mô phỏng cục bộ')}`;

    const tl = tempLevel(tAvg);
    $('kpiTempVal').textContent = tAvg != null ? `${tAvg.toFixed(1)}°C` : '--°C';
    $('kpiTempBadge').className = `badge ${badgeClass(tl[0])}`;
    $('kpiTempBadge').textContent = tl[1];
    $('sparkTemp').innerHTML = sparklineSvg(history.temp, tl[0] === 'bad' ? '#DC2626' : '#2563EB', 18, 42);

    const hl = humLevel(hAvg);
    $('kpiHumVal').textContent = hAvg != null ? `${hAvg.toFixed(1)}%` : '--%';
    $('kpiHumBadge').className = `badge ${badgeClass(hl[0])}`;
    $('kpiHumBadge').textContent = hl[1];
    $('sparkHum').innerHTML = sparklineSvg(history.hum, '#0D9488', 25, 95);

    const safetyBad = state.p2.fire || isGasDanger();
    $('kpiGasVal').textContent = state.p2.fire ? `Lửa ${state.p2.firePct}%` : `${state.p3.gasPct ?? 0}%`;
    $('kpiSafetyBadge').className = `badge ${safetyBad ? 'badge-bad' : badgeClass(gl[0])}`;
    $('kpiSafetyBadge').textContent = state.p2.fire ? 'Có cháy' : gl[1];
    $('kpiSafetySub').textContent = `MQ-2 ADC: ${state.p3.gasAnalog ?? 0} / 4095 · Flame: ${state.p2.firePct ?? 0}%`;
    $('sparkGas').innerHTML = sparklineSvg(history.gas, safetyBad ? '#DC2626' : '#10B981', 0, 2600);

    $('kpiYardVal').textContent = collected ? 'Đã thu vào mái' : 'Đang phơi ngoài';
    $('kpiYardBadge').className = `badge ${state.san.mua ? 'badge-warn' : 'badge-ok'}`;
    $('kpiYardBadge').textContent = state.san.mua ? `Mưa ${state.san.rainPct ?? 0}%` : 'Khô ráo';
    $('kpiYardSub').textContent = state.dev.autoMode ? 'Chế độ Tự động theo cảm biến mưa' : 'Đang điều khiển Thủ công (Servo 2)';

    document.querySelectorAll('.scene-card[data-scene]').forEach(btn => {
      const isAct = btn.dataset.scene === state.sys.activeMode;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-pressed', isAct ? 'true' : 'false');
    });

    // Device Grid (includes custom room actuators)
    const devices = getDevicesList();
    const activeCount = devices.filter(d => d.on).length;
    $('deviceSummaryPill').textContent = `${activeCount} / ${devices.length} đang bật`;
    $('overviewDeviceGrid').innerHTML = devices.map(d => `
      <div class="device-tile ${d.on ? 'on' : ''} ${d.accent}" data-tile-device="${escHtml(d.key)}">
        <div class="dev-top">
          <span class="dev-icon ${d.spin ? 'spin' : ''}" aria-hidden="true">${d.icon}</span>
          <label class="switch">
            <input type="checkbox" ${d.on ? 'checked' : ''} data-device="${escHtml(d.key)}" aria-label="${escHtml(d.name)}">
            <span></span>
          </label>
        </div>
        <div class="dev-meta">
          <strong>${escHtml(d.name)}</strong>
          <small>${escHtml(d.room)}</small>
          <span class="dev-state">${d.on ? d.onTxt : d.offTxt}</span>
        </div>
      </div>
    `).join('');

    // Room Summary Cards (4 built-in + custom rooms)
    const roomSpecs = [
      { r: 1, metrics: [`<span>Nhiệt độ <b>${fmt(state.p1.t)}°C</b></span>`, `<span>Độ ẩm <b>${fmt(state.p1.h)}%</b></span>`, `<span>Đèn 1 <b>${state.dev.den1 ? 'Bật' : 'Tắt'}</b></span>`] },
      { r: 2, metrics: [`<span>Nhiệt độ <b>${fmt(state.p2.t)}°C</b></span>`, `<span>Độ ẩm <b>${fmt(state.p2.h)}%</b></span>`, `<span>Báo cháy <b>${state.p2.fire ? 'CÓ CHÁY' : 'An toàn'}</b></span>`] },
      { r: 3, metrics: [`<span>Nhiệt độ <b>${fmt(state.p3.t)}°C</b></span>`, `<span>Gas <b>${state.p3.gasPct ?? 0}%</b></span>`, `<span>Quạt P3 <b>${state.dev.quat ? 'Chạy' : 'Tắt'}</b></span>`] },
      { r: 4, metrics: [`<span>Mưa <b>${state.san.mua ? `${state.san.rainPct ?? 0}%` : 'Không'}</b></span>`, `<span>Giàn phơi <b>${collected ? 'Đã thu' : 'Đang phơi'}</b></span>`] }
    ];

    const builtInCards = roomSpecs.map(({ r, metrics }) => `
      <article class="room-summary-card ${lv[r]}">
        <div class="room-sum-head">
          <strong>${ROOM_INFO[r].name}</strong>
          <span class="badge ${badgeClass(lv[r] || 'ok')}">${LV_LABEL[lv[r]]}</span>
        </div>
        <div class="room-sum-metrics">${metrics.join('')}</div>
        <div class="room-sum-actions">
          <button type="button" class="btn btn-subtle btn-xs" data-action="open-room" data-room="${r}">Chi tiết</button>
          <button type="button" class="btn btn-ghost btn-xs" data-action="focus-3d" data-room="${r}">Xem trên 3D →</button>
        </div>
      </article>
    `).join('');

    const customCards = getCustomRoomKeys().map(rk => {
      const rm = state.customRooms[rk];
      const info = rm?.thong_tin || {};
      const fns = Object.values(rm?.chuc_nang || {});
      const summaryItems = fns.slice(0, 3).map(f => {
        if (f.loai === 'dht') return `<span>${escHtml(f.ten)} <b>${fmt(f.nhiet_do)}°C · ${fmt(f.do_am)}%</b></span>`;
        if (f.loai === 'gas') return `<span>${escHtml(f.ten)} <b>${f.gas_pct ?? 0}%</b></span>`;
        if (f.loai === 'fire') return `<span>${escHtml(f.ten)} <b>${toBool(f.co_chay) ? 'CHÁY!' : 'An toàn'}</b></span>`;
        return `<span>${escHtml(f.ten)} <b>${toBool(f.trang_thai) ? 'Bật' : 'Tắt'}</b></span>`;
      });
      return `
        <article class="room-summary-card ${lv[rk] || ''}">
          <div class="room-sum-head">
            <strong>${escHtml(info.ten_phong || rk)}</strong>
            <span class="badge ${badgeClass(lv[rk] || 'ok')}">${LV_LABEL[lv[rk] || '']}</span>
          </div>
          <div class="room-sum-metrics">${summaryItems.join('') || '<span>Chưa gắn chức năng</span>'}</div>
          <div class="room-sum-actions">
            <button type="button" class="btn btn-subtle btn-xs" data-action="open-room" data-room="${escHtml(rk)}">Điều khiển</button>
            <button type="button" class="btn btn-ghost btn-xs" data-action="edit-room" data-room="${escHtml(rk)}">Cấu hình / WiFi OTA</button>
          </div>
        </article>
      `;
    }).join('');

    $('overviewRoomsGrid').innerHTML = builtInCards + customCards;
    renderOledWidget();
  }

  function renderOledWidget() {
    const p = state.sys.oledPage;
    $('oledPageTag').textContent = p === 4 ? 'AI' : `P${p + 1}`;
    const screen = $('oledPreview');
    if (p === 0) {
      screen.innerHTML = `<div class="oled-top-line"><span>PHONG 1</span><span>DHT22</span></div>
        <div>Nhiet do : ${fmt(state.p1.t)} C</div>
        <div>Do am    : ${fmt(state.p1.h)} %</div>
        <div>Den 1    : ${state.dev.den1 ? 'ON' : 'OFF'}</div>`;
    } else if (p === 1) {
      screen.innerHTML = `<div class="oled-top-line"><span>PHONG 2</span><span>FLAME</span></div>
        <div>Nhiet do : ${fmt(state.p2.t)} C | ${fmt(state.p2.h)}%</div>
        <div>Bao chay : ${state.p2.fire ? `CHAY! (${state.p2.firePct}%)` : 'AN TOAN'}</div>
        <div>Den 2: ${state.dev.den2 ? 'ON' : 'OFF'} | Cua: ${state.dev.cua ? 'MO' : 'DONG'}</div>`;
    } else if (p === 2) {
      screen.innerHTML = `<div class="oled-top-line"><span>PHONG 3</span><span>MQ-2</span></div>
        <div>Nhiet do : ${fmt(state.p3.t)} C | ${fmt(state.p3.h)}%</div>
        <div>Gas ADC  : ${state.p3.gasAnalog ?? 0} (${state.p3.gasPct ?? 0}%)</div>
        <div>Quat P3  : ${state.dev.quat ? 'ON' : 'OFF'}</div>`;
    } else if (p === 3) {
      const col = isClothesCollected();
      screen.innerHTML = `<div class="oled-top-line"><span>NGOAI SAN</span><span>SERVO 2</span></div>
        <div>Thoi tiet: ${state.san.mua ? `CO MUA (${state.san.rainPct ?? 0}%)` : 'KHO RAO'}</div>
        <div>Gian phoi: ${col ? 'DA THU (90)' : 'DANG PHOI (0)'}</div>
        <div>Che do   : ${state.dev.autoMode ? 'TU DONG' : 'THU CONG'}</div>`;
    } else {
      screen.innerHTML = `<div class="oled-face">
        <div class="oled-eyes"><span class="oled-eye"></span><span class="oled-eye"></span></div>
        <div class="oled-reply">${escHtml(state.sys.aiReply || 'Meimei san sang!')}</div>
      </div>`;
    }
    document.querySelectorAll('#oledPageButtons button').forEach(btn => {
      btn.classList.toggle('active', Number(btn.dataset.oled) === p);
    });
  }

  /* ---------- Room Sensor HTML Helpers ---------- */
  function sensorCardHtml(title, [code, badgeTxt], valHtml, subText, extra = '') {
    return `<div class="sensor-card">
      <div class="sensor-top"><span>${title}</span><span class="badge ${badgeClass(code)}">${badgeTxt}</span></div>
      <div class="sensor-val mono">${valHtml}</div>
      <div class="sensor-sub">${subText}</div>
      ${extra}
    </div>`;
  }

  function customRoomCardsHtml(roomKey, rm) {
    const fns = Object.entries(rm?.chuc_nang || {});
    if (!fns.length) {
      return '<div class="activity-empty">Phòng này chưa có chức năng nào — bấm "Sửa / WiFi OTA" để thêm thiết bị hoặc cảm biến.</div>';
    }
    return fns.map(([fnId, f]) => {
      const pinInfo = `GPIO ${escHtml(f.gpio || '--')} · /${CUSTOM_ROOMS_NODE}/${escHtml(roomKey)}/chuc_nang/${escHtml(fnId)}`;
      if (f.loai === 'dht') {
        const tl = tempLevel(toNum(f.nhiet_do));
        return sensorCardHtml(escHtml(f.ten), [tl[0], tl[1]],
          `${fmt(f.nhiet_do)}<small> °C · ${fmt(f.do_am)}%</small>`,
          pinInfo,
          progressBar(toNum(f.nhiet_do), 15, 45, ['15°C', '30°C', '45°C'], 'temp'));
      }
      if (f.loai === 'gas') {
        const bad = toBool(f.ro_ri_gas) || toNum(f.gas_adc, 0) > GAS_WARN_ADC;
        return sensorCardHtml(escHtml(f.ten), [bad ? 'bad' : 'ok', bad ? 'Nguy hiểm' : 'An toàn'],
          `${f.gas_pct ?? 0}<small>% · ADC ${f.gas_adc ?? 0}</small>`,
          pinInfo,
          progressBar(toNum(f.gas_adc, 0), 0, 4095, ['0', '1200', '4095'], bad ? 'danger' : 'ok'));
      }
      if (f.loai === 'fire') {
        const bad = toBool(f.co_chay);
        return sensorCardHtml(escHtml(f.ten), [bad ? 'bad' : 'ok', bad ? 'CÓ CHÁY' : 'An toàn'],
          bad ? `CHÁY (${f.lua_pct ?? 80}%)` : `An toàn <small>${f.lua_pct ?? 0}%</small>`,
          pinInfo,
          progressBar(toNum(f.lua_pct, 0), 0, 100, ['0%', '50%', '100%'], bad ? 'danger' : 'ok'));
      }
      const on = toBool(f.trang_thai, false);
      const stateWord = f.loai === 'servo' ? (on ? 'MỞ (90°)' : 'ĐÓNG (0°)') : (on ? 'ĐANG BẬT' : 'ĐANG TẮT');
      const btnWord = f.loai === 'servo' ? (on ? 'Đóng lại (0°)' : 'Mở ra (90°)') : (on ? `Tắt ${f.ten}` : `Bật ${f.ten}`);
      return sensorCardHtml(escHtml(f.ten), [on ? 'ok' : '', on ? 'Đang bật' : 'Đang tắt'],
        stateWord,
        pinInfo,
        `<div class="action-row">
          <button type="button" class="btn ${on ? 'btn-primary' : 'btn-subtle'} btn-sm" data-custom-toggle="${escHtml(roomKey)}:${escHtml(fnId)}">${escHtml(btnWord)}</button>
        </div>`);
    }).join('');
  }

  function roomCardsHtml(r) {
    const { p1, p2, p3, san, dev, sys } = state;
    if (r === 1) {
      const tl = tempLevel(p1.t), hl = humLevel(p1.h);
      return sensorCardHtml('Nhiệt độ (DHT22)', [tl[0], tl[1]], `${fmt(p1.t)}<small> °C</small>`, tl[2], progressBar(p1.t, 15, 45, ['15°C', '30°C', '45°C'], 'temp')) +
        sensorCardHtml('Độ ẩm không khí', [hl[0], hl[1]], `${fmt(p1.h)}<small> %</small>`, hl[2], progressBar(p1.h, 0, 100, ['0%', '50%', '100%'])) +
        sensorCardHtml('Đèn 1 (Relay IN1)', [dev.den1 ? 'ok' : '', dev.den1 ? 'Đang bật' : 'Đang tắt'], dev.den1 ? 'BẬT' : 'TẮT', 'Đồng bộ /Phong1/trang_thai_den_1',
          `<div class="action-row">
            <button type="button" class="btn ${dev.den1 ? 'btn-primary' : 'btn-subtle'} btn-sm" data-toggle-dev="den1">${dev.den1 ? 'Tắt Đèn 1' : 'Bật Đèn 1'}</button>
            <button type="button" class="btn btn-subtle btn-sm" data-oled-jump="0">Xem trên OLED</button>
          </div>`);
    }
    if (r === 2) {
      const tl = tempLevel(p2.t), hl = humLevel(p2.h);
      return sensorCardHtml('Nhiệt độ (DHT22)', [tl[0], tl[1]], `${fmt(p2.t)}<small> °C</small>`, tl[2], progressBar(p2.t, 15, 45, ['15°C', '30°C', '45°C'], 'temp')) +
        sensorCardHtml('Độ ẩm không khí', [hl[0], hl[1]], `${fmt(p2.h)}<small> %</small>`, hl[2], progressBar(p2.h, 0, 100, ['0%', '50%', '100%'])) +
        sensorCardHtml('Cảm biến Báo cháy (Flame)', [p2.fire ? 'bad' : 'ok', p2.fire ? 'CÓ CHÁY' : 'An toàn'],
          p2.fire ? `CHÁY (${p2.firePct}%)` : `An toàn <small>${p2.firePct}%</small>`,
          escHtml(p2.fireMsg || 'Giám sát lửa & bức xạ hồng ngoại'),
          progressBar(p2.firePct, 0, 100, ['0%', '50%', '100%'], p2.fire ? 'danger' : 'ok') +
          `<div class="action-row">
            <button type="button" class="btn ${dev.den2 ? 'btn-primary' : 'btn-subtle'} btn-sm" data-toggle-dev="den2">${dev.den2 ? 'Tắt Đèn 2' : 'Bật Đèn 2'}</button>
            <button type="button" class="btn ${dev.cua ? 'btn-primary' : 'btn-subtle'} btn-sm" data-toggle-dev="cua">Cửa: ${dev.cua ? 'Mở' : 'Đóng'}</button>
            <button type="button" class="btn btn-subtle btn-sm" data-oled-jump="1">OLED P2</button>
            ${p2.fire ? '<button type="button" class="btn btn-danger btn-sm" data-action="clear-fire">Tắt báo cháy</button>' : ''}
          </div>`);
    }
    if (r === 3) {
      const tl = tempLevel(p3.t), hl = humLevel(p3.h), gl = gasLevel(), gasBad = isGasDanger();
      return sensorCardHtml('Nhiệt độ (DHT22)', [tl[0], tl[1]], `${fmt(p3.t)}<small> °C</small>`, tl[2], progressBar(p3.t, 15, 45, ['15°C', '30°C', '45°C'], 'temp')) +
        sensorCardHtml('Độ ẩm không khí', [hl[0], hl[1]], `${fmt(p3.h)}<small> %</small>`, hl[2], progressBar(p3.h, 0, 100, ['0%', '50%', '100%'])) +
        sensorCardHtml('Cảm biến Khí Gas MQ-2', [gl[0], gl[1]],
          `${p3.gasPct ?? 0}<small>% · ADC ${p3.gasAnalog ?? 0}</small>`,
          escHtml(gl[2]),
          progressBar(p3.gasAnalog, 0, 4095, ['0', 'Ngưỡng 1200', '4095'], gasBad ? 'danger' : gl[0] === 'warn' ? 'warn' : 'ok') +
          `<div class="action-row">
            <button type="button" class="btn ${dev.quat ? 'btn-primary' : 'btn-subtle'} btn-sm" data-toggle-dev="quat">${dev.quat ? 'Tắt Quạt P3' : 'Bật Quạt P3'}</button>
            <button type="button" class="btn ${dev.relay4 ? 'btn-primary' : 'btn-subtle'} btn-sm" data-toggle-dev="relay4">Relay 4: ${dev.relay4 ? 'Bật' : 'Tắt'}</button>
            <button type="button" class="btn btn-subtle btn-sm" data-oled-jump="2">OLED P3</button>
            ${gasBad ? '<button type="button" class="btn btn-danger btn-sm" data-action="clear-gas">Tắt cảnh báo Gas</button>' : ''}
          </div>`);
    }
    const collected = isClothesCollected();
    const warn = san.mua && !collected;
    return sensorCardHtml('Cảm biến Mưa ngoài trời', [san.mua ? 'warn' : 'ok', san.mua ? 'Có mưa' : 'Khô ráo'],
      san.mua ? `Đang mưa <small>${san.rainPct ?? 0}%</small>` : `Không mưa <small>${san.rainPct ?? 0}%</small>`,
      escHtml(san.rainMsg || 'Theo dõi thời tiết ngoài sân'),
      progressBar(san.rainPct, 0, 100, ['0%', '50%', '100%'], san.mua ? 'warn' : 'ok')) +
      sensorCardHtml('Giàn phơi thông minh (Servo 2)', [warn ? 'bad' : 'ok', warn ? 'Cần thu đồ' : (collected ? '90° · Đã thu' : '0° · Đang phơi')],
        collected ? 'Đã thu vào mái' : 'Đang phơi ngoài',
        dev.autoMode ? 'Tự động thu khi phát hiện mưa' : 'Đang điều khiển thủ công',
        `<div class="action-row">
          <button type="button" class="btn btn-primary btn-sm" data-action="toggle-clothes">${collected ? 'Đem phơi (0°)' : 'Thu quần áo (90°)'}</button>
          <button type="button" class="btn ${dev.autoMode ? 'btn-primary' : 'btn-subtle'} btn-sm" data-toggle-dev="autoMode">Tự động: ${dev.autoMode ? 'Bật' : 'Tắt'}</button>
        </div>`) +
      sensorCardHtml('Trợ lý AI Meimei & OLED', [dev.mic ? 'ok' : 'warn', dev.mic ? 'Mic đang bật' : 'Mic đang tắt'],
        `<span style="font-size:1rem">${escHtml(sys.aiReply || '--')}</span>`,
        `ESP32 IP: ${escHtml(sys.esp32Ip || '--')} · Trang OLED: ${OLED_NAMES[sys.oledPage] ?? sys.oledPage}`,
        `<div class="action-row">
          <button type="button" class="btn btn-subtle btn-sm" data-oled-jump="3">OLED Sân</button>
          <button type="button" class="btn btn-subtle btn-sm" data-oled-jump="4">Mặt Robot AI</button>
        </div>`);
  }

  function renderRoomsDetail() {
    const lv = roomLevels();
    const customKeys = getCustomRoomKeys();

    // Update filter tabs dynamically (built-in 1..4 + custom rooms)
    const tabEntries = [
      ['all', 'Tất cả khu vực'],
      ['1', 'Phòng 1'],
      ['2', 'Phòng 2'],
      ['3', 'Phòng 3'],
      ['4', 'Ngoài sân'],
      ...customKeys.map(rk => [rk, state.customRooms[rk]?.thong_tin?.ten_phong || rk])
    ];
    $('roomFilterTabs').innerHTML = tabEntries.map(([val, label]) => `
      <button type="button" class="${ui.roomFilter === val ? 'active' : ''}" data-room-filter="${escHtml(val)}">${escHtml(label)}</button>
    `).join('');

    const rules = {
      1: '<b>Tự động hóa:</b> Cảm biến DHT22 (GPIO 4) đo nhiệt độ ≥ 40.0°C sẽ kích hoạt Quạt hút Phòng 3 tự động.',
      2: '<b>An toàn Phòng 2:</b> Cảm biến Flame phát hiện tia lửa lập tức gửi cảnh báo khẩn cấp lên Firebase và màn hình OLED.',
      3: '<b>Tự động hóa Phòng 3:</b> Khi khí gas MQ-2 vượt ADC 1200 hoặc nhiệt độ ≥ 40.0°C, ESP32 tự bật Quạt thông gió.',
      4: '<b>Tự động hóa Ngoài sân:</b> Khi bật chế độ Tự động phơi, cảm biến phát hiện mưa sẽ quay Servo 2 góc 90° kéo giàn phơi vào mái che.'
    };

    const showBuiltIn = ui.roomFilter === 'all'
      ? [1, 2, 3, 4]
      : ([1, 2, 3, 4].includes(Number(ui.roomFilter)) ? [Number(ui.roomFilter)] : []);
    const showCustom = ui.roomFilter === 'all'
      ? customKeys
      : (state.customRooms[ui.roomFilter] ? [ui.roomFilter] : []);

    const builtInHtml = showBuiltIn.map(r => `
      <section class="card room-detail-card">
        <div class="room-detail-head">
          <div>
            <h2>${ROOM_INFO[r].name}</h2>
            <small>${ROOM_INFO[r].desc}</small>
          </div>
          <div class="head-actions">
            <span class="badge ${badgeClass(lv[r] || 'ok')}">${LV_LABEL[lv[r]]}</span>
            <button type="button" class="btn btn-subtle btn-xs" data-action="focus-3d" data-room="${r}">Mở trên 3D</button>
          </div>
        </div>
        <div class="room-detail-grid">${roomCardsHtml(r)}</div>
        <div class="rule-note">${rules[r]}</div>
      </section>
    `).join('');

    const customHtml = showCustom.map(rk => {
      const rm = state.customRooms[rk];
      const info = rm?.thong_tin || {};
      const espMeta = `${(info.bo_mach || 'esp8266').toUpperCase()}${info.esp_ip ? ' · IP WiFi: ' + info.esp_ip : ' · Chưa đặt IP tĩnh'}`;
      return `
        <section class="card room-detail-card">
          <div class="room-detail-head">
            <div>
              <h2>${escHtml(info.ten_phong || rk)}</h2>
              <small>${escHtml(info.mo_ta || '')} (${escHtml(espMeta)})</small>
            </div>
            <div class="head-actions">
              <span class="badge ${badgeClass(lv[rk] || 'ok')}">${LV_LABEL[lv[rk] || '']}</span>
              <button type="button" class="btn btn-subtle btn-xs" data-action="edit-room" data-room="${escHtml(rk)}">Sửa chức năng / Nạp WiFi OTA</button>
              <button type="button" class="btn btn-danger btn-xs" data-action="delete-room" data-room="${escHtml(rk)}">Xóa phòng</button>
            </div>
          </div>
          <div class="room-detail-grid">${customRoomCardsHtml(rk, rm)}</div>
          <div class="rule-note"><b>Đồng bộ động Firebase &amp; WiFi OTA:</b> Mọi thiết bị và cảm biến trong phòng này tự động đồng bộ hai chiều qua nhánh <code class="mono">/${FIREBASE_ROOT}/${CUSTOM_ROOMS_NODE}/${escHtml(rk)}</code> mà không cần nạp lại code thủ công.</div>
        </section>
      `;
    }).join('');

    $('roomsDetailContainer').innerHTML = builtInHtml + customHtml;
  }

  function renderTwin3D() {
    const lv = roomLevels();
    const tabs = [[null, 'Tổng quan'], ...[1, 2, 3, 4].map(r => [r, ROOM_INFO[r].short])];
    $('twinTabs').innerHTML = tabs.map(([r, label]) => `
      <button type="button" class="${ui.selectedRoom === r ? 'active' : ''}" data-select-3d="${r == null ? '' : r}">
        ${r ? `<i class="${lv[r]}"></i>` : ''}${label}
      </button>
    `).join('');

    const rects = { 1: [2, 2, 50, 44], 2: [52, 2, 70, 44], 3: [2, 46, 70, 46], 4: [72, 46, 50, 46] };
    $('mini').innerHTML = [1, 2, 3, 4].map(r => {
      const [x, y, w, h] = rects[r];
      return `<g data-select-3d="${r}" class="${lv[r]} ${ui.selectedRoom === r ? 'sel' : ''}">
        <rect x="${x}" y="${y}" width="${w - 2}" height="${h - 2}" rx="3"/>
        <text x="${x + (w - 2) / 2}" y="${y + (h - 2) / 2}">${r === 4 ? 'Sân' : 'P' + r}</text>
      </g>`;
    }).join('');

    const r = ui.selectedRoom;
    if (r == null) {
      const tAvg = avg(getAllTemps());
      const hAvg = avg(getAllHums());
      const nAlert = Object.values(lv).filter(v => v === 'bad').length;
      const collected = isClothesCollected();
      const sums = {
        1: `${fmt(state.p1.t)}°C · ${fmt(state.p1.h)}% · Đèn 1: ${state.dev.den1 ? 'Bật' : 'Tắt'}`,
        2: `${fmt(state.p2.t)}°C · ${state.p2.fire ? 'ĐANG CHÁY' : 'An toàn'} · Đèn 2: ${state.dev.den2 ? 'Bật' : 'Tắt'}`,
        3: `${fmt(state.p3.t)}°C · Gas ${state.p3.gasPct ?? 0}% · Quạt: ${state.dev.quat ? 'Bật' : 'Tắt'}`,
        4: `${state.san.mua ? 'Đang mưa' : 'Khô ráo'} · ${collected ? 'Đã thu' : 'Đang phơi'}`
      };
      $('roomPanel').innerHTML = `
        <div class="inspector-head">
          <h2>Tổng quan 3D</h2>
          <span class="badge ${nAlert ? 'badge-bad' : 'badge-ok'}">${nAlert ? `${nAlert} cảnh báo` : 'Ổn định'}</span>
        </div>
        <div class="inspector-sub">Nhấn vào phòng trên mô hình hoặc danh sách bên dưới để phóng to</div>
        <div class="mini-stats">
          <div class="mini-stat"><b class="mono">${tAvg != null ? tAvg.toFixed(1) + '°' : '--'}</b><span>Nhiệt độ TB</span></div>
          <div class="mini-stat"><b class="mono">${hAvg != null ? hAvg.toFixed(1) + '%' : '--'}</b><span>Độ ẩm TB</span></div>
          <div class="mini-stat"><b class="mono" style="color:${nAlert ? 'var(--danger)' : 'var(--ok)'}">${nAlert}</b><span>Cảnh báo</span></div>
        </div>
        ${[1, 2, 3, 4].map(id => `
          <button type="button" class="room-list-btn" data-select-3d="${id}">
            <div><strong>${ROOM_INFO[id].name}</strong><small>${sums[id]}</small></div>
            <span class="badge ${badgeClass(lv[id] || 'ok')}">${LV_LABEL[lv[id]]}</span>
          </button>
        `).join('')}
      `;
    } else {
      $('roomPanel').innerHTML = `
        <div style="margin-bottom:8px">
          <button type="button" class="btn btn-subtle btn-xs" data-select-3d="">← Về tổng quan</button>
        </div>
        <div class="inspector-head">
          <h2>${ROOM_INFO[r].name}</h2>
          <span class="badge ${badgeClass(lv[r] || 'ok')}">${LV_LABEL[lv[r]]}</span>
        </div>
        <div class="inspector-sub">${ROOM_INFO[r].desc}</div>
        ${roomCardsHtml(r)}
      `;
    }

    $('twinDeviceGrid').innerHTML = getDevicesList().map(d => `
      <div class="compact-dev ${d.on ? 'on' : ''}" data-tile-device="${escHtml(d.key)}">
        <div><strong>${escHtml(d.name)}</strong><small>${d.on ? d.onTxt : d.offTxt}</small></div>
        <label class="switch">
          <input type="checkbox" ${d.on ? 'checked' : ''} data-device="${escHtml(d.key)}" aria-label="${escHtml(d.name)}">
          <span></span>
        </label>
      </div>
    `).join('');

    if (house3d) {
      house3d.sync({
        door: state.dev.cua,
        fan: state.dev.quat,
        den1: state.dev.den1,
        den2: state.dev.den2,
        relay4: state.dev.relay4,
        thu: isClothesCollected(),
        rain: state.san.mua,
        gas: isGasDanger(),
        fire: !!state.p2.fire
      }, lv, ui.selectedRoom, gasLevel()[0]);
    }
  }

  function renderSafety() {
    const gl = gasLevel();
    const gasBad = isGasDanger();
    const fireBad = !!state.p2.fire;
    const temps = getAllTemps();
    const maxT = Math.max(...temps, 0);
    const hasTemp = temps.length > 0;
    const hotBad = hasTemp && maxT >= TEMP_FAN_ON;
    const collected = isClothesCollected();

    $('safetyCardsGrid').innerHTML = `
      <article class="card safety-card ${fireBad ? 'bad' : ''}">
        <div class="card-head">
          <div><h3>Cảm biến Báo cháy — Phòng 2</h3><small>Flame Sensor · /Phong2/co_chay</small></div>
          <span class="badge ${fireBad ? 'badge-bad' : 'badge-ok'}">${fireBad ? 'ĐANG BÁO CHÁY' : 'An toàn'}</span>
        </div>
        <div class="sensor-val mono">${fireBad ? `CHÁY (${state.p2.firePct}%)` : `${state.p2.firePct ?? 0}%`}</div>
        <div class="sensor-sub">${escHtml(state.p2.fireMsg || 'Không phát hiện ngọn lửa')}</div>
        ${progressBar(state.p2.firePct, 0, 100, ['0%', '50%', '100%'], fireBad ? 'danger' : 'ok')}
        ${fireBad ? '<div class="action-row"><button type="button" class="btn btn-danger btn-sm" data-action="clear-fire">Đặt lại báo cháy</button></div>' : ''}
      </article>

      <article class="card safety-card ${gasBad ? 'bad' : (gl[0] === 'warn' ? 'warn' : '')}">
        <div class="card-head">
          <div><h3>Cảm biến Khí Gas MQ-2 — Phòng 3</h3><small>Ngưỡng cảnh báo ESP32: ADC &gt; 1200</small></div>
          <span class="badge ${badgeClass(gl[0])}">${gl[1]}</span>
        </div>
        <div class="sensor-val mono">${state.p3.gasPct ?? 0}<small>% · ADC ${state.p3.gasAnalog ?? 0}</small></div>
        <div class="sensor-sub">${escHtml(gl[2])}</div>
        ${progressBar(state.p3.gasAnalog, 0, 4095, ['0', '1200', '4095'], gasBad ? 'danger' : (gl[0] === 'warn' ? 'warn' : 'ok'))}
        <div class="action-row">
          <button type="button" class="btn ${state.dev.quat ? 'btn-primary' : 'btn-subtle'} btn-sm" data-toggle-dev="quat">Quạt thông gió P3: ${state.dev.quat ? 'Bật' : 'Tắt'}</button>
          ${gasBad ? '<button type="button" class="btn btn-danger btn-sm" data-action="clear-gas">Đặt lại cảnh báo Gas</button>' : ''}
        </div>
      </article>

      <article class="card safety-card ${hotBad ? 'bad' : ''}">
        <div class="card-head">
          <div><h3>Giám sát Quá nhiệt toàn nhà</h3><small>Cảm biến DHT22 các phòng · Ngưỡng tự bật quạt: 40.0°C</small></div>
          <span class="badge ${hotBad ? 'badge-bad' : 'badge-ok'}">${hotBad ? 'Quá nhiệt' : 'Bình thường'}</span>
        </div>
        <div class="sensor-val mono">${hasTemp ? `${maxT.toFixed(1)}°C` : '--°C'} <small>Cao nhất</small></div>
        <div class="sensor-sub">P1: ${fmt(state.p1.t)}°C · P2: ${fmt(state.p2.t)}°C · P3: ${fmt(state.p3.t)}°C</div>
        ${progressBar(hasTemp ? maxT : 0, 15, 45, ['15°C', '30°C', '40°C (Ngưỡng)', '45°C'], 'temp')}
      </article>

      <article class="card safety-card ${state.san.mua && !collected ? 'warn' : ''}">
        <div class="card-head">
          <div><h3>Cảm biến Mưa &amp; Giàn phơi tự động</h3><small>ESP8266 · Servo 2 (0° phơi / 90° thu)</small></div>
          <span class="badge ${state.san.mua ? 'badge-warn' : 'badge-ok'}">${state.san.mua ? 'Đang mưa' : 'Khô ráo'}</span>
        </div>
        <div class="sensor-val mono">${state.san.rainPct ?? 0}<small>% · ${collected ? 'Đã thu đồ' : 'Đang phơi'}</small></div>
        <div class="sensor-sub">${escHtml(state.san.rainMsg)} · Chế độ: ${state.dev.autoMode ? 'Tự động' : 'Thủ công'}</div>
        ${progressBar(state.san.rainPct, 0, 100, ['0%', '50%', '100%'], state.san.mua ? 'warn' : 'ok')}
        <div class="action-row">
          <button type="button" class="btn btn-primary btn-sm" data-action="toggle-clothes">${collected ? 'Đem phơi (0°)' : 'Thu quần áo (90°)'}</button>
          <button type="button" class="btn ${state.dev.autoMode ? 'btn-primary' : 'btn-subtle'} btn-sm" data-toggle-dev="autoMode">Tự động: ${state.dev.autoMode ? 'Bật' : 'Tắt'}</button>
        </div>
      </article>
    `;

    $('demoBtnGas').classList.toggle('active', force.gas);
    $('demoBtnFire').classList.toggle('active', force.fire);
    $('demoBtnRain').classList.toggle('active', state.san.mua);
    $('demoBtnHot').classList.toggle('active', force.hot);
  }

  function renderLogs() {
    const renderList = (el, items) => {
      if (!el) return;
      if (!items.length) {
        el.innerHTML = '<li class="activity-empty">Chưa có sự kiện nào trong mục này.</li>';
        return;
      }
      el.innerHTML = items.map(it => `
        <li class="activity-item">
          <span class="activity-dot ${it.cat}" aria-hidden="true"></span>
          <div class="activity-body">
            <div class="activity-msg">${escHtml(it.msg)}</div>
            <time class="activity-time">${it.time}</time>
          </div>
        </li>
      `).join('');
    };

    renderList($('overviewLogList'), logs.slice(0, 7));
    const filtered = ui.logCat === 'all' ? logs : logs.filter(l => l.cat === ui.logCat);
    renderList($('fullLogList'), filtered);
  }

  function render() {
    renderHeaderAndSidebar();
    renderEmergencyBanner();
    if (ui.view === 'overview') renderOverview();
    else if (ui.view === 'twin3d') renderTwin3D();
    else if (ui.view === 'rooms') renderRoomsDetail();
    else if (ui.view === 'safety') renderSafety();
    else if (ui.view === 'logs') renderLogs();
  }

  /* ---------- Navigation & Theme ---------- */
  function navigate(nextView, opts = {}) {
    if (!VIEW_META[nextView]) nextView = 'overview';
    ui.view = nextView;

    document.querySelectorAll('.view-pane').forEach(sec => {
      sec.hidden = sec.id !== `view-${nextView}`;
    });
    document.querySelectorAll('.nav-item[data-nav]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.nav === nextView);
    });

    $('pageTitle').textContent = VIEW_META[nextView].title;
    $('pageSubtitle').textContent = VIEW_META[nextView].sub;

    if (house3d) house3d.setActive(nextView === 'twin3d');
    if (opts.room != null) {
      if (nextView === 'twin3d') {
        const rNum = Number(opts.room);
        if ([1, 2, 3, 4].includes(rNum)) {
          ui.selectedRoom = rNum;
          if (house3d) house3d.focus(rNum);
        }
      } else if (nextView === 'rooms') {
        ui.roomFilter = String(opts.room);
      }
    }

    closeSidebar();
    try { localStorage.setItem('dhkm_view', nextView); } catch (e) {}
    render();
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  function selectRoom3D(r) {
    ui.selectedRoom = r ? Number(r) : null;
    if (house3d) house3d.focus(ui.selectedRoom);
    renderTwin3D();
  }

  function applyTheme(theme) {
    ui.theme = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', ui.theme);
    if (house3d) house3d.setTheme(ui.theme);
    try { localStorage.setItem('dhkm_theme', ui.theme); } catch (e) {}
  }

  function openSidebar() {
    $('sidebar').classList.add('open');
    $('sidebarBackdrop').classList.add('show');
  }
  function closeSidebar() {
    $('sidebar').classList.remove('open');
    $('sidebarBackdrop').classList.remove('show');
  }

  /* ---------- Connection Status & Firebase Sync ---------- */
  function setConnStatus(ok, title, sub) {
    state.sys.connected = ok;
    $('connDot').className = `status-dot ${ok ? 'ok' : 'warn'}`;
    $('connTitle').textContent = title;
    $('connSub').textContent = sub;
    if ($('sysConnState')) $('sysConnState').textContent = title;
  }

  function applyFirebaseSnapshot(data) {
    if (!data || typeof data !== 'object') return;
    const p1 = data.Phong1 || {}, p2 = data.Phong2 || {}, p3 = data.Phong3 || {};
    const nt = data.NgoaiTroi || {}, dk = data.DieuKhien || {}, ht = data.HeThong || {};

    const prev = {
      fire: state.p2.fire,
      gas: state.p3.gasLeak,
      mua: state.san.mua,
      aiReply: state.sys.aiReply
    };

    state.p1.t = toNum(p1.nhiet_do, state.p1.t);
    state.p1.h = toNum(p1.do_am, state.p1.h);
    if (p1.trang_thai_den_1 !== undefined) state.dev.den1 = toBool(p1.trang_thai_den_1, state.dev.den1);

    state.p2.t = toNum(p2.nhiet_do, state.p2.t);
    state.p2.h = toNum(p2.do_am, state.p2.h);
    if (p2.co_chay !== undefined) state.p2.fire = toBool(p2.co_chay, false);
    if (p2.cuong_do_lua_phan_tram !== undefined) state.p2.firePct = toNum(p2.cuong_do_lua_phan_tram, 0);
    if (p2.canh_bao_chay !== undefined) state.p2.fireMsg = String(p2.canh_bao_chay);
    if (p2.trang_thai_den_2 !== undefined) state.dev.den2 = toBool(p2.trang_thai_den_2, state.dev.den2);
    force.fire = state.p2.fire;

    state.p3.t = toNum(p3.nhiet_do, state.p3.t);
    state.p3.h = toNum(p3.do_am, state.p3.h);
    if (p3.ro_ri_gas !== undefined) state.p3.gasLeak = toBool(p3.ro_ri_gas, false);
    if (p3.nong_do_gas_phan_tram !== undefined) state.p3.gasPct = toNum(p3.nong_do_gas_phan_tram, 0);
    if (p3.gas_analog !== undefined) state.p3.gasAnalog = toNum(p3.gas_analog, 0);
    if (p3.canh_bao_gas !== undefined) state.p3.gasMsg = String(p3.canh_bao_gas);
    if (p3.trang_thai_quat !== undefined) state.dev.quat = toBool(p3.trang_thai_quat, state.dev.quat);
    force.gas = state.p3.gasLeak;

    if (nt.co_mua !== undefined) state.san.mua = toBool(nt.co_mua, false);
    if (nt.muc_do_mua_phan_tram !== undefined) state.san.rainPct = toNum(nt.muc_do_mua_phan_tram, 0);
    if (nt.trang_thai_mua !== undefined) state.san.rainMsg = String(nt.trang_thai_mua);

    if (dk.trang_thai_cua !== undefined) state.dev.cua = toBool(dk.trang_thai_cua, state.dev.cua);
    if (dk.trang_thai_relay_4 !== undefined) state.dev.relay4 = toBool(dk.trang_thai_relay_4, state.dev.relay4);
    if (dk.che_do_tu_dong !== undefined) state.dev.autoMode = toBool(dk.che_do_tu_dong, state.dev.autoMode);
    if (dk.thu_quan_ao_thu_cong !== undefined) state.san.thuManual = toBool(dk.thu_quan_ao_thu_cong, state.san.thuManual);
    if (dk.bat_mic_inmp441 !== undefined) state.dev.mic = toBool(dk.bat_mic_inmp441, state.dev.mic);
    if (dk.ai_tra_loi !== undefined) state.sys.aiReply = String(dk.ai_tra_loi);
    if (dk.trang_oled !== undefined) state.sys.oledPage = toNum(dk.trang_oled, 4);
    if (dk.che_do_hien_tai !== undefined) state.sys.activeMode = String(dk.che_do_hien_tai || '');

    if (ht.esp32_ip) state.sys.esp32Ip = String(ht.esp32_ip);

    // Sync Saved Modes (/NhaThongMinh/CheDo) without overwriting user-configured modes
    if (data[MODES_NODE] && typeof data[MODES_NODE] === 'object') {
      state.modes = data[MODES_NODE];
    }
    ensureFirebaseModesExist(data);

    // Sync Dynamic Custom Rooms (/NhaThongMinh/PhongMoRong)
    if (data[CUSTOM_ROOMS_NODE] && typeof data[CUSTOM_ROOMS_NODE] === 'object') {
      state.customRooms = data[CUSTOM_ROOMS_NODE];
      saveCustomRoomsLocal();
    } else if (hasReceivedSnapshot && data[CUSTOM_ROOMS_NODE] === undefined) {
      // If local has rooms not yet pushed, push them once on initial connect; otherwise empty
      state.customRooms = {};
      saveCustomRoomsLocal();
    }

    state.sys.lastSync = new Date();

    if (hasReceivedSnapshot) {
      if (state.p2.fire !== prev.fire) addLog(state.p2.fire ? 'CẢNH BÁO: Phòng 2 phát hiện CÓ CHÁY!' : 'Phòng 2 đã hết báo cháy', 'alert');
      if (state.p3.gasLeak !== prev.gas) addLog(state.p3.gasLeak ? 'CẢNH BÁO: Phòng 3 phát hiện RÒ RỈ KHÍ GAS!' : 'Phòng 3 đã hết cảnh báo gas', 'alert');
      if (state.san.mua !== prev.mua) addLog(state.san.mua ? 'Cảm biến phát hiện trời đang mưa' : 'Trời đã tạnh mưa', 'device');
      if (state.sys.aiReply && state.sys.aiReply !== prev.aiReply) addLog(`Meimei / OLED: ${state.sys.aiReply}`, 'ai');
    } else {
      hasReceivedSnapshot = true;
      addLog(`Đã đồng bộ dữ liệu thời gian thực từ Firebase /${FIREBASE_ROOT}`, 'ai');
    }

    if (demoTimer) { clearInterval(demoTimer); demoTimer = null; }
    setConnStatus(true, 'Đã kết nối Firebase', `Đồng bộ lúc ${state.sys.lastSync.toLocaleTimeString('vi-VN')}`);
    recordHistory();
    render();
  }

  function startDemo() {
    if (demoTimer) return;
    const rnd = (b, r) => Number((b + (Math.random() - 0.5) * r).toFixed(1));
    state.sys.aiReply = 'Meimei sẵn sàng phục vụ anh Thiện!';
    state.sys.esp32Ip = '192.168.1.105 (Demo)';
    function tick() {
      state.p1 = { t: rnd(force.hot ? 41.2 : 28.6, 0.5), h: rnd(64, 1.8) };
      state.p2 = { t: rnd(force.hot ? 40.8 : 29.1, 0.5), h: rnd(61, 1.8), fire: force.fire, firePct: force.fire ? 88 : 0, fireMsg: force.fire ? 'CẢNH BÁO: CÓ CHÁY!' : 'An toàn' };
      state.p3 = { t: rnd(force.hot ? 41.5 : 27.4, 0.5), h: rnd(68, 1.8), gasLeak: force.gas, gasPct: force.gas ? 60 : 4, gasAnalog: force.gas ? 2450 : 185, gasMsg: force.gas ? 'CẢNH BÁO: RÒ RỈ KHÍ GAS!' : 'An toàn' };
      // Gently update simulated DHT values in custom rooms during offline demo
      for (const rk of getCustomRoomKeys()) {
        for (const fn of Object.values(state.customRooms[rk]?.chuc_nang || {})) {
          if (fn.loai === 'dht') {
            fn.nhiet_do = rnd(force.hot ? 40.6 : 28.2, 0.4);
            fn.do_am = rnd(63, 1.5);
          }
        }
      }
      state.sys.lastSync = new Date();
      recordHistory();
      render();
    }
    tick();
    demoTimer = setInterval(tick, 3000);
    setConnStatus(false, 'Chế độ mô phỏng cục bộ', 'Chưa kết nối Firebase (offline)');
  }

  function startFirebase() {
    if (!window.firebase) {
      addLog('Không tải được Firebase SDK — chuyển sang mô phỏng cục bộ', 'ai');
      startDemo();
      return;
    }
    try {
      if (!firebase.apps.length) firebase.initializeApp(firebaseConfig);
      db = firebase.database();

      const attachListeners = () => {
        const rootRef = db.ref(FIREBASE_ROOT);
        rootRef.off('value');
        rootRef.on('value', snap => {
          const val = snap.val();
          if (val) applyFirebaseSnapshot(val);
          else setConnStatus(true, 'Đã kết nối Firebase', `Chưa có dữ liệu tại /${FIREBASE_ROOT}`);
        }, err => {
          setConnStatus(false, 'Lỗi đọc Firebase', err.code || err.message);
          addLog(`Không đọc được /${FIREBASE_ROOT}: ${err.message || err.code}`, 'alert');
        });
      };

      db.ref('.info/connected').on('value', s => {
        if (s.val() === true) {
          const suffix = state.sys.lastSync ? `Đồng bộ ${state.sys.lastSync.toLocaleTimeString('vi-VN')}` : `/${FIREBASE_ROOT}`;
          setConnStatus(true, 'Đã kết nối Firebase', suffix);
        } else {
          setConnStatus(false, 'Đang kết nối Firebase…', 'Tự động đồng bộ khi có mạng');
        }
      });

      if (firebase.auth) {
        try {
          firebase.auth().signInAnonymously().then(attachListeners).catch(attachListeners);
        } catch (authErr) {
          attachListeners();
        }
      } else {
        attachListeners();
      }

      setTimeout(() => {
        if (!hasReceivedSnapshot && !state.sys.connected) {
          addLog('Chưa nhận phản hồi Firebase sau 5 giây — tạm bật dữ liệu mô phỏng', 'ai');
          startDemo();
        }
      }, 5000);
    } catch (err) {
      addLog(`Lỗi khởi tạo Firebase: ${err.message || err}`, 'alert');
      startDemo();
    }
  }

  /* ---------- Event Wiring (Delegated) ---------- */
  document.addEventListener('click', e => {
    const navBtn = e.target.closest('[data-nav]');
    if (navBtn) {
      e.preventDefault();
      navigate(navBtn.dataset.nav);
      return;
    }

    const sceneBtn = e.target.closest('[data-scene]');
    if (sceneBtn) {
      applyScene(sceneBtn.dataset.scene);
      return;
    }

    const oledBtn = e.target.closest('[data-oled], [data-oled-jump]');
    if (oledBtn) {
      setOledPage(oledBtn.dataset.oled ?? oledBtn.dataset.oledJump);
      return;
    }

    const toggleDevBtn = e.target.closest('[data-toggle-dev]');
    if (toggleDevBtn) {
      const k = toggleDevBtn.dataset.toggleDev;
      setDevice(k, !state.dev[k]);
      return;
    }

    const customToggleBtn = e.target.closest('[data-custom-toggle]');
    if (customToggleBtn) {
      const [rk, fnId] = customToggleBtn.dataset.customToggle.split(':');
      toggleCustomDevice(rk, fnId);
      return;
    }

    const tile = e.target.closest('[data-tile-device]');
    if (tile && !e.target.closest('label.switch')) {
      const key = tile.dataset.tileDevice;
      if (key === 'thu') toggleClothes();
      else if (key.startsWith('custom:')) {
        const [, rk, fnId] = key.split(':');
        toggleCustomDevice(rk, fnId);
      } else setDevice(key, !state.dev[key]);
      return;
    }

    const sel3d = e.target.closest('[data-select-3d]');
    if (sel3d) {
      const val = sel3d.getAttribute('data-select-3d');
      selectRoom3D(val ? Number(val) : null);
      return;
    }

    const demoBtn = e.target.closest('[data-demo]');
    if (demoBtn) {
      runDemo(demoBtn.dataset.demo);
      return;
    }

    const filterBtn = e.target.closest('[data-room-filter]');
    if (filterBtn) {
      ui.roomFilter = filterBtn.dataset.roomFilter;
      renderRoomsDetail();
      return;
    }

    const logTab = e.target.closest('[data-log-cat]');
    if (logTab) {
      ui.logCat = logTab.dataset.logCat;
      document.querySelectorAll('#logFilterTabs button').forEach(b => b.classList.toggle('active', b === logTab));
      renderLogs();
      return;
    }

    const rmTab = e.target.closest('[data-rm-tab]');
    if (rmTab) {
      setModalTab(rmTab.dataset.rmTab);
      return;
    }

    const presetBtn = e.target.closest('[data-add-preset]');
    if (presetBtn) {
      syncDraftFromInputs();
      const type = presetBtn.dataset.addPreset;
      const board = $('rmBoard').value;
      modalDraftFns.push({
        id: `fn_${Date.now().toString(36)}_${modalDraftFns.length + 1}`,
        loai: type,
        ten: FN_TYPES[type]?.defaultName || 'Thiết bị mới',
        gpio: pickNextGpio(board, type)
      });
      renderModalFns();
      return;
    }

    const delFnBtn = e.target.closest('[data-del-fn]');
    if (delFnBtn) {
      syncDraftFromInputs();
      modalDraftFns.splice(Number(delFnBtn.dataset.delFn), 1);
      renderModalFns();
      return;
    }

    const actEl = e.target.closest('[data-action]');
    if (actEl) {
      const act = actEl.dataset.action;
      const rAttr = actEl.dataset.room;
      if (act === 'open-room') navigate('rooms', { room: rAttr });
      else if (act === 'focus-3d') navigate('twin3d', { room: Number(rAttr) });
      else if (act === 'open-room-modal') openRoomModal('');
      else if (act === 'edit-room') openRoomModal(rAttr);
      else if (act === 'delete-room') deleteCustomRoom(rAttr);
      else if (act === 'clear-fire') clearFireAlarm();
      else if (act === 'clear-gas') clearGasLeak();
      else if (act === 'toggle-clothes') toggleClothes();
    }
  });

  document.addEventListener('change', e => {
    const devInput = e.target.closest('input[data-device]');
    if (devInput) {
      const key = devInput.dataset.device;
      if (key === 'thu') toggleClothes(devInput.checked);
      else setDevice(key, devInput.checked);
      return;
    }
    if (e.target.closest('#rmFnList [data-fn-field="loai"]')) {
      const row = e.target.closest('.fn-row');
      const idx = Number(row.dataset.idx);
      const nextType = e.target.value;
      syncDraftFromInputs();
      if (modalDraftFns[idx]) {
        modalDraftFns[idx].loai = nextType;
        modalDraftFns[idx].ten = FN_TYPES[nextType].defaultName;
        modalDraftFns[idx].gpio = pickNextGpio($('rmBoard').value, nextType);
        renderModalFns();
      }
    }
  });

  /* Modal Form & OTA Event Handlers */
  $('btnAddFn').addEventListener('click', () => {
    syncDraftFromInputs();
    const board = $('rmBoard').value;
    modalDraftFns.push({
      id: `fn_${Date.now().toString(36)}_${modalDraftFns.length + 1}`,
      loai: 'light',
      ten: `Thiết bị ${modalDraftFns.length + 1}`,
      gpio: pickNextGpio(board, 'light')
    });
    renderModalFns();
  });

  $('rmName').addEventListener('input', () => {
    if (!$('rmEditKey').value) {
      $('rmFbKey').value = slugifyFbKey($('rmName').value, `Phong${5 + getCustomRoomKeys().length}`);
      $('rmSyncHint').textContent = `Đồng bộ tự động: /${FIREBASE_ROOT}/${CUSTOM_ROOMS_NODE}/${$('rmFbKey').value}`;
    }
  });
  $('rmFbKey').addEventListener('input', () => {
    const k = slugifyFbKey($('rmFbKey').value, 'PhongMoi');
    $('rmSyncHint').textContent = `Đồng bộ tự động: /${FIREBASE_ROOT}/${CUSTOM_ROOMS_NODE}/${k}`;
  });
  $('rmBoard').addEventListener('change', () => {
    syncDraftFromInputs();
    renderModalFns();
    updateOtaPreview();
  });
  $('rmEspIp').addEventListener('input', updateOtaPreview);

  $('btnCloseRoomModal').addEventListener('click', closeRoomModal);
  $('btnCancelRoomModal').addEventListener('click', closeRoomModal);
  $('roomModal').addEventListener('click', e => {
    if (e.target === $('roomModal')) closeRoomModal();
  });

  $('roomModalForm').addEventListener('submit', async e => {
    e.preventDefault();
    const { fbKey, roomData } = buildRoomPayloadFromModal();
    if (!roomData.thong_tin.ten_phong) {
      showToast('Vui lòng nhập tên phòng mới', 'danger');
      return;
    }
    state.customRooms[fbKey] = roomData;
    saveCustomRoomsLocal();
    await fbSet(`${CUSTOM_ROOMS_NODE}/${fbKey}`, roomData);

    // If ESP IP was provided, also push config non-blockingly over WiFi
    if (roomData.thong_tin.esp_ip) {
      fetch(`http://${roomData.thong_tin.esp_ip}/config?room=${encodeURIComponent(fbKey)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room: fbKey, ...roomData })
      }).catch(() => {});
    }

    addLog(`Đã lưu & đồng bộ phòng "${roomData.thong_tin.ten_phong}" lên /${FIREBASE_ROOT}/${CUSTOM_ROOMS_NODE}/${fbKey}`, 'device');
    showToast(`Đã tạo/cập nhật "${roomData.thong_tin.ten_phong}" & đồng bộ Firebase!`, 'ok');
    closeRoomModal();
    navigate('rooms', { room: fbKey });
  });

  $('btnPingEsp').addEventListener('click', pingEspOverWifi);
  $('btnPushWifiConfig').addEventListener('click', pushConfigOverWifi);
  $('btnUploadOtaBin').addEventListener('click', uploadBinOtaOverWifi);

  $('btnCopyIno').addEventListener('click', () => {
    updateOtaPreview();
    navigator.clipboard.writeText($('rmCodePreview').textContent).then(() => {
      showToast('Đã sao chép code Firmware Nền ESP!', 'ok');
    }).catch(() => showToast('Không thể sao chép tự động — hãy bôi đen mã để chép'));
  });

  $('btnDownloadIno').addEventListener('click', () => {
    const { fbKey, roomData } = buildRoomPayloadFromModal();
    const code = generateUniversalInoCode(fbKey, roomData);
    const blob = new Blob([code], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `esp_universal_ota_${fbKey}.ino`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 200);
    showToast(`Đã tải esp_universal_ota_${fbKey}.ino`, 'ok');
  });

  /* Global Header & Controls */
  $('btnTheme').addEventListener('click', () => applyTheme(ui.theme === 'dark' ? 'light' : 'dark'));
  $('btnOpenSidebar').addEventListener('click', openSidebar);
  $('btnCloseSidebar').addEventListener('click', closeSidebar);
  $('sidebarBackdrop').addEventListener('click', closeSidebar);
  $('btnQuickTest').addEventListener('click', () => {
    navigate('safety');
    setTimeout(() => {
      const card = document.querySelector('.testlab-card');
      if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 60);
  });

  $('btnBannerClearGas').addEventListener('click', clearGasLeak);
  $('btnBannerClearFire').addEventListener('click', clearFireAlarm);
  $('btnBannerFan').addEventListener('click', () => setDevice('quat', true));

  $('btnCamOverview').addEventListener('click', () => selectRoom3D(null));
  $('btnCamTop').addEventListener('click', () => { if (house3d) house3d.top(); });
  $('btnCamAuto').addEventListener('click', e => {
    if (house3d) e.currentTarget.classList.toggle('active', house3d.auto());
  });
  $('btnClearLogs').addEventListener('click', () => {
    logs.length = 0;
    renderLogs();
    showToast('Đã xóa danh sách nhật ký trên trình duyệt');
  });

  /* ---------- Clock ---------- */
  function tickClock() {
    const n = new Date();
    $('clkTime').textContent = n.toLocaleTimeString('vi-VN');
    $('clkDate').textContent = n.toLocaleDateString('vi-VN');
  }
  tickClock();
  setInterval(tickClock, 1000);

  /* ---------- Bootstrap ---------- */
  loadCustomRoomsLocal();

  house3d = window.createHouse3D({
    wrap: $('canvasWrap'),
    canvas: $('c3d'),
    pinsEl: $('pins'),
    roomInfo: ROOM_INFO,
    onSelectRoom: selectRoom3D
  });

  let savedTheme = 'light';
  let savedView = 'overview';
  try {
    const t = localStorage.getItem('dhkm_theme');
    if (t === 'dark' || t === 'light') savedTheme = t;
    else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) savedTheme = 'dark';
    const v = localStorage.getItem('dhkm_view');
    if (v && VIEW_META[v]) savedView = v;
  } catch (e) {}

  applyTheme(savedTheme);
  addLog('Khởi động bảng điều khiển DHKM17A1CL Smart Home OS', 'ai');
  navigate(savedView);
  startFirebase();
})();