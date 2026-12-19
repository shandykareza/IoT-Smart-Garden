/*
 * Smart Irrigation ESP32 Control Studio (v3, sidebar). Vanilla JS, zero dependencies.
 * Design rules: DESIGN.md. API contract: backend/routes/api.js (unchanged).
 */

const API_BASE =
  window.location.protocol === "file:" ||
  (["localhost", "127.0.0.1"].includes(window.location.hostname) &&
    ["", "80", "5500"].includes(window.location.port))
    ? `http://${window.location.hostname || "localhost"}:3001/api`
    : "/api";

const NO_DATA = "–";
const STALE_MS = 30000;
const DESKTOP_MQ = window.matchMedia("(min-width: 1024px)");

const VIEWS = {
  overview: { hash: "ringkasan", title: "Ringkasan" },
  history: { hash: "riwayat", title: "Riwayat" },
  telegram: { hash: "telegram", title: "Telegram" },
  calibration: { hash: "kalibrasi", title: "Kalibrasi" },
  database: { hash: "database", title: "Database" },
  accounts: { hash: "akun", title: "Akun" },
};

const DB_TABLES = [
  "device_config",
  "telemetry_readings",
  "irrigation_events",
  "pump_sessions",
  "telegram_users",
  "app_settings",
  "device_commands",
];

const PRESETS = {
  hw: { adc_dry: 3318, adc_wet: 1149, dry_threshold: 40, wet_threshold: 55 },
  wokwi: { adc_dry: 3600, adc_wet: 600, dry_threshold: 35, wet_threshold: 65 },
};

const ROLE_ORDER = {
  pending: 0,
  superadmin: 1,
  operator: 2,
  viewer: 3,
  blocked: 4,
};
const ROLE_TONE = {
  pending: "warn",
  blocked: "down",
  viewer: "up",
  operator: "accent",
  superadmin: "accent",
};

const state = {
  view: "overview",
  authenticated: false,
  user: null,
  online: null,
  runtime: "local",
  mqtt: null,
  dbConnected: false,
  dbEngine: "",
  telemetry: null,
  config: {
    dry_threshold: 40,
    wet_threshold: 55,
    adc_dry: 3318,
    adc_wet: 1149,
    max_pump_sec: 30,
    safety_lock_enabled: true,
    mode: "AUTO",
  },
  configDirty: false,
  stats: null,
  telegramSummary: { total: 0, active: 0, pending: 0, blocked: 0 },
  readings: [],
  hoverIdx: -1,
  clockOffset: 0,
  eventFilter: "all",
  exportFormat: "xlsx",
  dbTable: "irrigation_events",
  streamLive: false,
  eventSource: null,
  mqttWs: null,
  mqttLive: false,
  mqttPingTimer: null,
  mqttRetryTimer: null,
  mqttRetryMs: 1500,
  pollTick: 0,
  lastChartPushAt: 0,
  range: 60,
  recent: [],
  users: null,
  accounts: null,
  resetTarget: "",
  lastCredText: "",
  reqSeq: {
    events: 0,
    db: 0,
    readings: 0,
    recent: 0,
    status: 0,
    users: 0,
    accounts: 0,
  },
  pollTimer: null,
  statusBusy: false,
};

const els = {};

/* ---------- Utilities ---------- */

function cacheEls() {
  document.querySelectorAll("[id]").forEach((el) => {
    els[el.id] = el;
  });
}

function announce(msg) {
  els["live-announcer"].textContent = "";
  window.requestAnimationFrame(() => {
    els["live-announcer"].textContent = msg;
  });
}

function fmtTime(val) {
  if (!val) return NO_DATA;
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return String(val);
  return d.toLocaleString("id-ID", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function fmtClock(val, withSec = false) {
  if (!val) return NO_DATA;
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return NO_DATA;
  return d.toLocaleTimeString("id-ID", {
    hour: "2-digit",
    minute: "2-digit",
    ...(withSec ? { second: "2-digit" } : {}),
  });
}

function fmtDur(totalSec) {
  const s = Math.max(0, Math.round(Number(totalSec) || 0));
  if (s < 60) return `${s} dtk`;
  if (s < 3600) {
    const m = Math.floor(s / 60);
    return `${m} mnt ${String(s % 60).padStart(2, "0")} dtk`;
  }
  const h = Math.floor(s / 3600);
  return `${h} j ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")} mnt`;
}

function fmtAgo(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} dtk lalu`;
  if (s < 3600) return `${Math.floor(s / 60)} mnt lalu`;
  if (s < 86400) return `${Math.floor(s / 3600)} j lalu`;
  return `${Math.floor(s / 86400)} hari lalu`;
}

function isNum(v) {
  return (
    v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v))
  );
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function mapAdcPct(adc, dry, wet) {
  if (dry === wet) return 0;
  return clamp(Math.round(((adc - dry) * 100) / (wet - dry)), 0, 100);
}

function pctToAdc(pct, dry, wet) {
  return clamp(Math.round(dry + ((wet - dry) * pct) / 100), 0, 4095);
}

function soilWord(status) {
  if (status === "KERING") return "KERING";
  if (status === "BASAH") return "BASAH";
  return "OPTIMAL";
}

function soilTone(status) {
  if (status === "KERING") return "down";
  if (status === "BASAH") return "accent";
  return "up";
}

function cssVar(name) {
  return getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim();
}

function withAlpha(color, a) {
  const hex = color.replace("#", "");
  if (/^[0-9a-f]{6}$/i.test(hex)) {
    const n = parseInt(hex, 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
  }
  return color;
}

function activeCfg() {
  const t = state.telemetry;
  const c = state.config;
  return {
    dry_threshold: Number(t?.dry_threshold ?? c.dry_threshold),
    wet_threshold: Number(t?.wet_threshold ?? c.wet_threshold),
    adc_dry: Number(t?.adc_dry ?? c.adc_dry),
    adc_wet: Number(t?.adc_wet ?? c.adc_wet),
    max_pump_sec: Number(t?.max_pump_sec ?? c.max_pump_sec),
    safety_lock_enabled:
      t?.safety_lock_enabled !== undefined
        ? Boolean(t.safety_lock_enabled)
        : c.safety_lock_enabled !== false,
    mode: t?.mode ?? c.mode ?? "AUTO",
  };
}

function telemetryAgeMs() {
  const t = state.telemetry;
  if (!t || !t.received_at) return Infinity;
  const ts = Date.parse(t.received_at);
  if (Number.isNaN(ts)) return Infinity;
  return Date.now() + state.clockOffset - ts;
}

function isFresh() {
  return telemetryAgeMs() <= STALE_MS;
}

function fitCanvas(canvas) {
  const rect = canvas.getBoundingClientRect();
  const w = Math.round(rect.width);
  const h = Math.round(rect.height);
  if (w < 2 || h < 2) return null;
  const dpr = window.devicePixelRatio || 1;
  const pw = Math.round(w * dpr);
  const ph = Math.round(h * dpr);
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

/* ---------- API ---------- */

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function api(path, { method = "GET", body, admin = false } = {}) {
  const init = {
    method,
    credentials: "include",
    cache: "no-store",
    signal: AbortSignal.timeout(20000),
  };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${API_BASE}${path}`, init);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (res.status === 401 && admin) {
    state.authenticated = false;
    state.user = null;
    updateAuthUI();
    openLoginModal();
    throw new ApiError("Sesi berakhir. Silakan masuk lagi.", 401);
  }
  if (!res.ok) {
    throw new ApiError(
      (data && data.error) || `HTTP ${res.status}`,
      res.status,
    );
  }
  if (data === null) throw new ApiError("Respons API tidak valid.", res.status);
  return data;
}

function showPageError(msg) {
  els["page-error-text"].textContent = msg;
  els["page-error-note"].hidden = false;
}

function clearPageError() {
  els["page-error-note"].hidden = true;
}

/* ---------- Theme & sidebar ---------- */

function applyTheme(theme) {
  const dark = theme === "dark";
  document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
  try {
    localStorage.setItem("sarden-dashboard-theme", dark ? "dark" : "light");
  } catch {
    // Storage may be unavailable; theme still applies for this visit.
  }
  els["btn-theme-toggle"].setAttribute("aria-checked", String(dark));
  els["theme-icon-use"].setAttribute("href", dark ? "#i-sun" : "#i-moon");
  redrawCanvases();
}

function setCollapsed(collapsed) {
  if (collapsed)
    document.documentElement.setAttribute("data-sidebar", "collapsed");
  else document.documentElement.removeAttribute("data-sidebar");
  try {
    localStorage.setItem(
      "sarden-sidebar",
      collapsed ? "collapsed" : "expanded",
    );
  } catch {
    // Ignore storage failures.
  }
  const btn = els["btn-sidebar-collapse"];
  btn.setAttribute("aria-expanded", String(!collapsed));
  const label = collapsed ? "Bentangkan sidebar" : "Ciutkan sidebar";
  btn.setAttribute("aria-label", label);
  btn.title = label;
}

function isDrawerOpen() {
  return els.app.classList.contains("drawer-open");
}

function focusablesIn(root) {
  return [
    ...root.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ].filter((el) => el.offsetParent !== null);
}

function openDrawer() {
  if (DESKTOP_MQ.matches) return;
  els["sb-backdrop"].hidden = false;
  window.requestAnimationFrame(() => els.app.classList.add("drawer-open"));
  els.sidebar.setAttribute("role", "dialog");
  els.sidebar.setAttribute("aria-modal", "true");
  els.workspace.inert = true;
  els["btn-menu"].setAttribute("aria-expanded", "true");
  window.setTimeout(() => els["btn-sidebar-close"].focus(), 40);
}

function closeDrawer(returnFocus = true) {
  if (!isDrawerOpen() && els["sb-backdrop"].hidden) return;
  els.app.classList.remove("drawer-open");
  els.sidebar.removeAttribute("role");
  els.sidebar.removeAttribute("aria-modal");
  els.workspace.inert = false;
  els["btn-menu"].setAttribute("aria-expanded", "false");
  window.setTimeout(() => {
    if (!isDrawerOpen()) els["sb-backdrop"].hidden = true;
  }, 230);
  if (returnFocus) els["btn-menu"].focus();
}

/* ---------- Routing ---------- */

function viewFromHash() {
  const h = window.location.hash.replace("#", "");
  const hit = Object.entries(VIEWS).find(([, v]) => v.hash === h);
  return hit ? hit[0] : "overview";
}

function showView(view) {
  state.view = view;
  document.querySelectorAll(".nav-item").forEach((a) => {
    if (a.dataset.view === view) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
  document.querySelectorAll("section.view").forEach((s) => {
    s.hidden = s.dataset.view !== view;
  });
  els["crumb-current"].textContent = VIEWS[view].title;
  document.title = `${VIEWS[view].title} | Smart Irrigation ESP32`;

  if (view === "overview") {
    drawChart();
    renderOverview();
    fetchReadings();
    fetchRecent();
  } else if (view === "history") {
    fetchHistory();
  } else if (view === "telegram") {
    updateAuthUI();
  } else if (view === "calibration") {
    renderCalibration();
  } else if (view === "database") {
    fetchDatabase();
  } else if (view === "accounts") {
    renderAccountView();
    if (canAdmin()) fetchAccounts();
  }
}

/* ---------- Auth ---------- */

function userRole() {
  return state.authenticated ? state.user?.role || null : null;
}

function canControl() {
  const role = userRole();
  return role === "operator" || role === "superadmin";
}

function canAdmin() {
  return userRole() === "superadmin";
}

function roleLabel(role) {
  if (role === "superadmin") return "Superadmin";
  if (role === "operator") return "Operator";
  if (role === "viewer") return "Viewer";
  return "Pengunjung";
}

function roleSub(role) {
  if (role === "superadmin") return "Superadmin · Penuh";
  if (role === "operator") return "Operator · Kendali";
  if (role === "viewer") return "Viewer · Pantau";
  return "Mode pantau";
}

function generateRandomPassword(len = 16) {
  const chars =
    "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%&*_-";
  const buf = new Uint8Array(len);
  window.crypto.getRandomValues(buf);
  let out = "";
  for (let i = 0; i < len; i++) out += chars[buf[i] % chars.length];
  return out;
}

function setPwFieldVisible(inputId, visible) {
  const input = els[inputId];
  const btn = document.querySelector(`.pw-toggle[data-pw-target="${inputId}"]`);
  if (!input) return;
  input.type = visible ? "text" : "password";
  if (!btn) return;
  btn.title = visible ? "Sembunyikan password" : "Tampilkan password";
  btn.setAttribute("aria-pressed", String(visible));
  const use = btn.querySelector("use");
  if (use) use.setAttribute("href", visible ? "#i-eye-off" : "#i-eye");
}

function updateAuthUI() {
  const authed = state.authenticated;
  const role = userRole();
  const isControl = canControl();
  const isSuper = canAdmin();
  const displayName =
    state.user?.display_name || state.user?.username || roleLabel(role);
  const avatarIcon = isSuper
    ? "#i-shield"
    : role === "operator"
      ? "#i-sliders"
      : "#i-user";

  els["admin-card"].dataset.auth = String(authed);
  els["admin-title"].textContent = authed ? displayName : "Pengunjung";
  els["admin-sub"].textContent = roleSub(role);
  els["admin-avatar"].querySelector("use").setAttribute("href", avatarIcon);
  const label = authed ? `${roleLabel(role)} · Keluar` : "Masuk";
  els["auth-btn-label"].textContent = label;
  els["btn-auth-action"].title = label;
  els["btn-auth-action"].setAttribute("aria-label", label);
  els["top-auth-label"].textContent = authed
    ? state.user?.username || "Keluar"
    : "Masuk";
  els["btn-top-auth"].dataset.auth = String(authed);
  els["btn-top-auth"].setAttribute("aria-label", label);
  els["top-avatar"]
    .querySelector("use")
    .setAttribute("href", authed ? avatarIcon : "#i-lock");

  if (!isSuper) {
    els["tg-add-error"].hidden = true;
    els["tg-add-chat-id"].removeAttribute("aria-invalid");
    ++state.reqSeq.users;
    state.users = null;
    els["tg-users-list"].replaceChildren();
    els["tg-add-form"].reset();
    els["tg-webhook-meta"].textContent = "Multi-user bot";
    els["tg-webhook-meta"].removeAttribute("title");
    ++state.reqSeq.accounts;
    state.accounts = null;
    els["acc-list"].replaceChildren();
    els["acc-add-form"].reset();
    els["acc-add-error"].hidden = true;
    hideCreatedCred();
    if (els["reset-pw-dialog"].open) els["reset-pw-dialog"].close();
    if (state.dbTable === "telegram_users") {
      ++state.reqSeq.db;
      renderDbPreview([]);
      els["db-table-wrap"].classList.remove("is-loading");
      els["db-engine-meta"].textContent = "Khusus Superadmin";
    }
  }
  if (!isControl) {
    els["override-dialog"].close();
    if (els["safety-dialog"].open) els["safety-dialog"].close();
  }

  els["pump-lock-chip"].hidden = isControl;
  els["cal-lock-chip"].hidden = isControl;
  const lockText = authed ? "Peran Viewer" : "Operator";
  const lockTitle = authed
    ? "Peran Viewer hanya dapat memantau"
    : "Memerlukan peran Operator atau Superadmin";
  els["pump-lock-label"].textContent = lockText;
  els["cal-lock-label"].textContent = lockText;
  els["pump-lock-chip"].title = lockTitle;
  els["cal-lock-chip"].title = lockTitle;

  els["tg-locked-card"].hidden = isSuper;
  els["tg-admin-content"].hidden = !isSuper;
  els["btn-refresh-tg"].hidden = !isSuper;
  if (!isSuper) {
    els["tg-locked-desc"].textContent = authed
      ? `Akun Anda (@${state.user?.username || ""}) berperan sebagai ${roleLabel(role)}. Hanya Superadmin yang dapat mengelola bot Telegram.`
      : "Persetujuan /start, role Viewer atau Operator, siaran, dan webhook.";
    els["btn-tg-open-login"].hidden = authed;
  }

  renderTelegramSummary();
  renderAccountView();
  if (isSuper && state.view === "telegram") fetchTelegramUsers();
  if (isSuper && state.view === "accounts") fetchAccounts();
}

function setPasswordVisible(visible) {
  const btn = els["btn-toggle-password"];
  els["login-password"].type = visible ? "text" : "password";
  btn.title = visible ? "Sembunyikan password" : "Tampilkan password";
  btn.setAttribute("aria-label", btn.title);
  btn.setAttribute("aria-pressed", String(visible));
  els["pw-icon-use"].setAttribute("href", visible ? "#i-eye-off" : "#i-eye");
}
function clearPassword() {
  els["login-password"].value = "";
  setPasswordVisible(false);
  els["login-caps"].hidden = true;
}
function openLoginModal() {
  const dlg = els["login-dialog"];
  if (dlg.open) return;
  closeDrawer(false);
  els["override-dialog"].close();
  els["login-error"].hidden = true;
  for (const field of ["login-username", "login-password"]) {
    els[field].removeAttribute("aria-invalid");
    els[field + "-error"].hidden = true;
  }
  clearPassword();
  dlg.showModal();
  els[
    els["login-username"].value ? "login-password" : "login-username"
  ].focus();
}
async function handleLogin(e) {
  e.preventDefault();
  const btn = els["btn-submit-login"];
  if (btn.disabled) return;
  els["login-error"].hidden = true;
  const body = {
    username: els["login-username"].value.trim(),
    password: els["login-password"].value,
  };
  let invalid = null;
  for (const [field, value] of Object.entries(body)) {
    const id = "login-" + field;
    els[id].setAttribute("aria-invalid", String(!value));
    els[id + "-error"].hidden = Boolean(value);
    if (!value && !invalid) invalid = els[id];
  }
  if (invalid) {
    invalid.focus();
    return;
  }
  btn.disabled = true;
  btn.setAttribute("aria-busy", "true");
  els["login-submit-label"].textContent = "Memeriksa…";
  try {
    const data = await api("/auth/login", { method: "POST", body });
    if (!data?.ok) throw new Error("Sesi gagal dibuat.");
    ++state.reqSeq.status;
    state.authenticated = true;
    state.user = data.user || null;
    els["login-dialog"].close();
    updateAuthUI();
    notify(
      `Berhasil masuk sebagai ${roleLabel(state.user?.role)} (${state.user?.username || ""}).`,
    );
    if (state.view === "database") fetchDatabase();
    await fetchStatus();
  } catch (err) {
    els["login-error-text"].textContent =
      err.status === 401 ? "Username atau password salah." : err.message;
    els["login-error"].hidden = false;
    setPasswordVisible(false);
    els["login-password"].select();
  } finally {
    btn.disabled = false;
    btn.removeAttribute("aria-busy");
    els["login-submit-label"].textContent = "Masuk";
  }
}
async function handleAuthButton() {
  closeDrawer(false);
  if (!state.authenticated) {
    openLoginModal();
    return;
  }
  if (
    !(await confirmAction(
      "Keluar dari dashboard?",
      "Pemantauan tetap tersedia untuk pengunjung.",
      "Keluar",
    ))
  )
    return;
  try {
    await api("/auth/logout", { method: "POST" });
    ++state.reqSeq.status;
    state.statusBusy = false;
    state.authenticated = false;
    state.user = null;
    updateAuthUI();
    notify("Sesi akun berakhir.");
  } catch (err) {
    notify(err.message, "error");
  }
}

async function fetchStatus() {
  const seq = ++state.reqSeq.status;
  state.statusBusy = true;
  try {
    const data = await api("/status");
    if (seq !== state.reqSeq.status) return;
    clearPageError();
    if (data.server_time) {
      const st = Date.parse(data.server_time);
      if (!Number.isNaN(st)) state.clockOffset = st - Date.now();
    }
    state.runtime = data.runtime === "vercel" ? "vercel" : "local";
    const nextAuthed = Boolean(data.authenticated);
    const nextUser = data.user || null;
    const authChanged =
      state.authenticated !== nextAuthed ||
      state.user?.username !== nextUser?.username ||
      state.user?.role !== nextUser?.role ||
      state.user?.display_name !== nextUser?.display_name;
    if (authChanged) {
      state.authenticated = nextAuthed;
      state.user = nextUser;
      updateAuthUI();
    }
    state.mqtt = data.mqtt || null;
    state.dbConnected = Boolean(data.database_connected);
    state.dbEngine = data.database_engine || "";
    if (data.device_id) {
      els["sb-device-id"].textContent = data.device_id;
      els["ov-device-tab"].textContent = data.device_id;
    }
    if (data.config) {
      state.config = { ...state.config, ...data.config };
      if (!state.configDirty) hydrateConfigForm(state.config);
    }
    state.stats = data.stats || null;
    if (
      data.telemetry &&
      (!state.telemetry ||
        Date.parse(data.telemetry.received_at) >=
          Date.parse(state.telemetry.received_at))
    )
      state.telemetry = data.telemetry;
    if (data.telegram) state.telegramSummary = data.telegram;
    state.online = true;
    if (!data.database_connected && data.database_error) {
      showPageError(`Database: ${data.database_error}`);
    }
  } catch (err) {
    if (seq !== state.reqSeq.status) return;
    state.online = false;
    showPageError(`Server tidak merespons (${err.message}).`);
  }
  state.statusBusy = false;
  if (state.runtime === "local" && state.online && !state.eventSource) {
    connectStream();
  } else if (
    state.runtime === "vercel" &&
    state.online &&
    !state.mqttWs &&
    !state.mqttRetryTimer
  ) {
    connectMqttLive();
  }
  renderAll();
}

function renderAll() {
  renderConnection();
  renderOverview();
  renderTelegramSummary();
  if (state.view === "calibration") renderCalibration();
}

function renderConnection() {
  let s = "checking";
  let label = "Memeriksa";
  if (state.online === false) {
    s = "offline";
    label = "Offline";
  } else if (state.online) {
    if (!state.dbConnected) {
      s = "offline";
      label = "Database putus";
    } else if (isFresh()) {
      s = "online";
      label = "Terhubung";
    } else {
      s = "waiting";
      label = "Menunggu ESP32";
    }
  }
  els["sb-device"].dataset.state = s;
  els["sb-conn-label"].textContent = label;
  els["top-conn"].dataset.state = s;
  els["top-conn"].title = label;
  els["top-conn"].setAttribute("aria-label", `Status koneksi: ${label}`);

  els["top-conn-label"].textContent = label;
  let runtime = NO_DATA;
  if (state.online) {
    if (state.runtime === "vercel") {
      runtime = state.mqttLive ? "Cloud · Live MQTT" : "Vercel · 2 dtk";
    } else if (state.streamLive) {
      runtime = state.mqtt?.connected
        ? "Lokal · Live SSE"
        : "Lokal · MQTT putus";
    } else {
      runtime = state.mqtt?.connected ? "Lokal · MQTT" : "Lokal · MQTT putus";
    }
  }
  els["sb-conn-runtime"].textContent = runtime;
  els["sb-device"].title = `${label} · ${runtime}`;
}

function renderTicks(container, count, filled, toneFn) {
  if (container.childElementCount !== count) {
    container.textContent = "";
    for (let i = 0; i < count; i++)
      container.appendChild(document.createElement("i"));
  }
  [...container.children].forEach((tick, i) => {
    if (i < filled) tick.dataset.on = toneFn(i, count);
    else delete tick.dataset.on;
  });
}

function renderOverview() {
  const t = state.telemetry;
  const cfg = activeCfg();
  const fresh = state.online && isFresh();
  const age = telemetryAgeMs();

  // Header pills
  els["ov-updated-text"].textContent = t
    ? "Diperbarui " + fmtClock(t.received_at, true)
    : "Menunggu data";
  els["ov-mode-pill"].textContent = `Mode ${cfg.mode}`;

  // Alerts
  const locked = Boolean(t && t.safety_locked);
  els["alert-safety"].hidden = !locked;
  els["alert-safety-meta"].textContent =
    `Batas aman ${cfg.max_pump_sec} dtk tercapai`;
  els["alert-stale"].hidden = !t || fresh;
  if (t && !fresh) {
    els["alert-stale-meta"].textContent =
      `Terakhir ${fmtTime(t.received_at)} · ${fmtAgo(age)}`;
  }

  renderGauge(t, cfg);

  // Pump
  const safetyOn = cfg.safety_lock_enabled !== false;
  const maxSec = cfg.max_pump_sec;
  const runSec = t ? Number(t.pump_run_sec || 0) : 0;
  const pumpOn = Boolean(t && t.pump_on);
  const stateEl = els["p-state"];
  if (!t) {
    stateEl.textContent = NO_DATA;
    stateEl.dataset.tone = "muted";
  } else if (locked) {
    stateEl.textContent = "TERKUNCI";
    stateEl.dataset.tone = "down";
  } else if (!fresh) {
    stateEl.textContent = "TERTUNDA";
    stateEl.dataset.tone = "warn";
  } else if (pumpOn) {
    stateEl.textContent = "MENYALA";
    stateEl.dataset.tone = "accent";
  } else {
    stateEl.textContent = "MATI";
    stateEl.dataset.tone = "muted";
  }
  els["p-run"].textContent = safetyOn
    ? `${!t ? NO_DATA : locked ? maxSec : runSec} / ${maxSec} dtk`
    : `${!t ? NO_DATA : runSec} dtk · Tanpa batas`;
  const tickCount = 56;
  const filled = locked
    ? tickCount
    : safetyOn && maxSec > 0
      ? Math.min(tickCount, Math.round((runSec / maxSec) * tickCount))
      : !safetyOn && pumpOn
        ? Math.min(
            tickCount,
            Math.max(4, Math.round((runSec / 60) * tickCount)),
          )
        : 0;
  renderTicks(els["p-ticks"], tickCount, filled, (i, n) =>
    locked ? "down" : safetyOn && i / n >= 0.75 ? "warn" : "accent",
  );

  const manual = cfg.mode === "MANUAL";
  els["btn-mode-auto"].setAttribute("aria-pressed", String(!manual));
  els["btn-mode-manual"].setAttribute("aria-pressed", String(manual));
  const toggle = els["btn-pump-toggle"];
  toggle.textContent = pumpOn ? "Matikan" : "Nyalakan";
  toggle.className = pumpOn ? "btn btn-danger-ghost" : "btn btn-primary";
  toggle.disabled =
    locked || (!pumpOn && canControl() && (!fresh || !state.online));
  els["btn-reset-safety"].hidden = !locked;

  const ovr = Boolean(t && t.override_active);
  els["override-chip"].textContent = ovr ? "Aktif" : "Nonaktif";
  els["override-chip"].dataset.tone = ovr ? "warn" : "muted";

  els["safety-cfg-chip"].textContent = safetyOn
    ? `Aktif · ${maxSec} dtk`
    : "Nonaktif";
  els["safety-cfg-chip"].dataset.tone = safetyOn ? "accent" : "warn";

  renderMetrics(cfg);
  renderAttention();
  renderStation();
}

function setChip(el, text, tone) {
  el.textContent = text;
  el.dataset.tone = tone;
}

function renderTelegramSummary() {
  const tg = state.telegramSummary || {
    total: 0,
    active: 0,
    pending: 0,
    blocked: 0,
  };
  const pending = canAdmin() ? Number(tg.pending || 0) : 0;
  els["nav-pending-count"].textContent = String(pending);
  els["nav-pending-count"].hidden = pending <= 0;
  els["nav-pending-count"].title = `${pending} pendaftar menunggu persetujuan`;
}

function renderGauge(t, cfg) {
  const value = t ? clamp(Number(t.moisture_pct), 0, 100) : null;
  const gauge = els["m-gauge"];
  els["m-value"].textContent = value ?? NO_DATA;
  els["m-adc-line"].textContent = "ADC " + (t?.adc_raw ?? NO_DATA);
  if (t) gauge.setAttribute("aria-valuenow", value);
  else gauge.removeAttribute("aria-valuenow");
  gauge.setAttribute(
    "aria-valuetext",
    t ? value + "% · " + soilWord(t.soil_status) : "Belum ada data",
  );
  setChip(
    els["m-class"],
    t ? soilWord(t.soil_status) : "Menunggu",
    t ? soilTone(t.soil_status) : "muted",
  );
  const ticks = els["gauge-ticks"];
  function mark(pct, start, end, tone, width) {
    const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
    line.setAttribute("transform", "rotate(" + pct * 1.8 + " 120 124)");
    line.setAttribute("x1", start);
    line.setAttribute("x2", end);
    line.setAttribute("y1", 124);
    line.setAttribute("y2", 124);
    line.setAttribute("stroke-width", width);
    line.setAttribute("stroke-linecap", "round");
    line.setAttribute("stroke", "var(--" + tone + ")");
    return line;
  }
  if (!ticks.hasChildNodes()) {
    for (let i = 0; i < 50; i++)
      ticks.append(mark((i * 100) / 49, 14, 32, "line-2", 3.9));
  }
  Array.from(ticks.children).forEach((tick, i) => {
    const active = t && value > i * 2;
    tick.setAttribute(
      "stroke",
      active
        ? "var(--" +
            (value < cfg.dry_threshold
              ? "down"
              : value >= cfg.wet_threshold
                ? "accent"
                : "up") +
            ")"
        : "var(--line-2)",
    );
  });
  els["gauge-marks"].replaceChildren(
    mark(cfg.dry_threshold, 4, 9, "down", 3),
    mark(cfg.wet_threshold, 4, 9, "accent", 3),
  );
  els["r-mode"].textContent = cfg.mode;
  els["r-band"].textContent = cfg.dry_threshold + "–" + cfg.wet_threshold + "%";
  els["r-cal"].textContent = cfg.adc_dry + " / " + cfg.adc_wet;
  els["r-uptime"].textContent = isNum(t?.uptime_sec)
    ? fmtDur(t.uptime_sec)
    : NO_DATA;
}

function renderMetrics(cfg) {
  const s = state.stats;
  const cycles = s?.cycles_today,
    cutoffs = s?.safety_cutoffs_today,
    secs = s?.pump_seconds_today,
    avg = s?.avg_moisture_today;
  els["k-cycles"].textContent = cycles ?? NO_DATA;
  els["k-pump"].textContent = isNum(secs) ? fmtDur(secs) : NO_DATA;
  els["k-avg"].textContent = isNum(avg) ? avg + "%" : NO_DATA;
  els["k-readings"].textContent =
    s?.readings_today?.toLocaleString("id-ID") ?? NO_DATA;
  els["k-readings-foot"].textContent = fmtClock(
    state.telemetry?.received_at,
    true,
  );
  els["k-avg-target"].textContent =
    cfg.dry_threshold + "–" + cfg.wet_threshold + "%";
  els["k-cycles-foot"].textContent = isNum(cutoffs)
    ? cutoffs + " penghentian otomatis"
    : NO_DATA;
  els["k-pump-foot"].textContent = cycles
    ? "Rata-rata " + fmtDur(secs / cycles)
    : "Per siklus";
  els["k-pump-target"].textContent =
    cfg.safety_lock_enabled !== false
      ? "Maks. " + cfg.max_pump_sec + " dtk"
      : "Pengaman nonaktif";
  const bar = (name, fraction) =>
    els["k-" + name + "-bar"].style.setProperty(
      "--progress",
      clamp(fraction || 0, 0, 1) * 100 + "%",
    );
  bar("cycles", cycles ? 1 - cutoffs / cycles : 0);
  els["k-cycles-bar"].classList.toggle("has-cutoffs", cutoffs > 0);
  bar("pump", cycles ? secs / cycles / cfg.max_pump_sec : 0);
  bar("avg", avg / 100);
  const band = els["k-avg-bar"].querySelector(".kb-zone");
  band.style.left = cfg.dry_threshold + "%";
  band.style.width = cfg.wet_threshold - cfg.dry_threshold + "%";
}

function renderActivity() {
  const rows = state.readings;
  const area = els["act-grid"];
  area.replaceChildren();
  const totals = { KERING: 0, OPTIMAL: 0, BASAH: 0 };
  const path = [];
  rows.forEach((r, i) => {
    const cell = document.createElement("i"),
      status = soilWord(r.soil_status);
    totals[status]++;
    cell.dataset.s = status;
    cell.classList.toggle("watering", Boolean(Number(r.pump_on)));
    cell.title =
      fmtTime(r.recorded_at) +
      " · " +
      r.moisture_pct +
      "% · " +
      status +
      (Number(r.pump_on) ? " · Pompa ON" : "");
    area.append(cell);
    const x = rows.length === 1 ? 100 : (200 * i) / (rows.length - 1);
    path.push(
      (i ? "L" : "M") +
        x +
        " " +
        (26 - 0.24 * clamp(Number(r.moisture_pct), 0, 100)),
    );
  });
  els["k-spark-line"].setAttribute("d", path.join(" "));
  els["k-spark-area"].setAttribute(
    "d",
    rows.length > 1 ? path.join(" ") + " L200 28 H0Z" : "",
  );
  els["act-count"].textContent = rows.length;
  els["act-dry"].textContent = totals.KERING;
  els["act-ok"].textContent = totals.OPTIMAL;
  els["act-wet"].textContent = totals.BASAH;
  els["act-from"].textContent = fmtClock(rows[0]?.recorded_at, true);
  els["act-to"].textContent = fmtClock(rows.at(-1)?.recorded_at, true);
  area.setAttribute(
    "aria-label",
    Object.entries(totals)
      .map(([k, v]) => k + " " + v)
      .join(", "),
  );
  if (!rows.length) area.textContent = "Belum ada bacaan";
}

function renderAttention() {
  const warnings = [];
  if (state.telemetry?.safety_locked)
    warnings.push(["Pompa terkunci", "Reset kunci", "#ringkasan"]);
  if (state.telemetry && (!state.online || !isFresh()))
    warnings.push(["Data tertunda", fmtAgo(telemetryAgeMs()), "#ringkasan"]);
  if (canAdmin() && state.telegramSummary?.pending)
    warnings.push([
      "Pendaftar Telegram",
      state.telegramSummary.pending + " menunggu",
      "#telegram",
    ]);
  const count = warnings.length;
  els["attention-count"].hidden = !count;
  els["attention-count"].textContent = count;
  els["btn-attention"].setAttribute("aria-label", "Perlu perhatian " + count);
  const list = els["alert-list"];
  list.replaceChildren();
  const items = [
    ...warnings,
    ...state.recent.map((r) => [
      r.event_type.replaceAll("_", " "),
      fmtTime(r.created_at),
      "#riwayat",
      r.detail,
    ]),
  ];
  for (const [name, time, href, desc] of items.slice(0, 4)) {
    const item = document.createElement("li"),
      link = document.createElement("a"),
      meta = document.createElement("span");
    link.textContent = name;
    link.href = href;
    link.title = desc || name;
    meta.textContent = time;
    item.append(link, meta);
    list.append(item);
  }
  if (!items.length) list.append(makeRow("Belum ada kejadian", ""));
}

async function fetchRecent() {
  const seq = ++state.reqSeq.recent;
  try {
    const data = await api("/events?limit=4");
    if (seq !== state.reqSeq.recent) return;
    state.recent = data.rows || [];
    renderAttention();
  } catch {
    if (seq === state.reqSeq.recent)
      els["alert-list"].replaceChildren(makeRow("Kejadian tidak tersedia", ""));
  }
}

async function fetchReadings() {
  const seq = ++state.reqSeq.readings;
  try {
    const data = await api("/readings?limit=" + state.range);
    if (seq !== state.reqSeq.readings) return;
    state.readings = Array.isArray(data) ? data : [];
    state.hoverIdx = -1;
    renderActivity();
    drawChart();
  } catch (err) {
    if (seq === state.reqSeq.readings)
      showPageError("Bacaan gagal dimuat. " + err.message);
  }
}

function drawChart() {
  if (state.view !== "overview") return;
  const readings = state.readings;
  const empty = readings.length === 0;
  els["chart-empty"].hidden = !empty;
  els["chart-wrap"].hidden = empty;
  if (empty) {
    els["chip-min"].textContent = NO_DATA;
    els["chip-avg"].textContent = NO_DATA;
    els["chip-max"].textContent = NO_DATA;
    els["chart-window-meta"].textContent = "0 bacaan";
    return;
  }

  const canvas = els["moisture-chart"];
  const fit = fitCanvas(canvas);
  if (!fit) return;
  const { ctx, w, h } = fit;
  const pad = { top: 12, right: 40, bottom: 26, left: 6 };
  const plotW = w - pad.left - pad.right;
  const plotH = h - pad.top - pad.bottom;
  const yOf = (p) => pad.top + plotH * (1 - p / 100);

  const line = cssVar("--line");
  const muted = cssVar("--muted");
  const card = cssVar("--card");
  const accent = cssVar("--accent");
  const up = cssVar("--up");
  const down = cssVar("--down");
  const cfg = activeCfg();

  ctx.font = '11px "IBM Plex Mono", ui-monospace, monospace';
  ctx.lineWidth = 1;

  // Dry band below the ON threshold.
  ctx.fillStyle = withAlpha(down, 0.06);
  ctx.fillRect(
    pad.left,
    yOf(cfg.dry_threshold),
    plotW,
    yOf(0) - yOf(cfg.dry_threshold),
  );

  // Grid + right axis.
  ctx.strokeStyle = line;
  ctx.fillStyle = muted;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  for (let p = 0; p <= 100; p += 25) {
    const y = Math.round(yOf(p)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(pad.left + plotW, y);
    ctx.stroke();
    ctx.fillText(`${p}%`, pad.left + plotW + 8, y);
  }

  const thresh = (p, color, label) => {
    const y = Math.round(yOf(p)) + 0.5;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.setLineDash([5, 4]);
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(pad.left + plotW, y);
    ctx.stroke();
    ctx.restore();
    ctx.font = '600 10.5px "IBM Plex Mono", ui-monospace, monospace';
    const tw = ctx.measureText(label).width;
    ctx.fillStyle = card;
    ctx.fillRect(pad.left + 4, y - 8, tw + 8, 15);
    ctx.fillStyle = color;
    ctx.textAlign = "left";
    ctx.fillText(label, pad.left + 8, y);
  };

  const n = readings.length;
  const pts = readings.map((r, i) => ({
    x: n === 1 ? pad.left + plotW / 2 : pad.left + (i / (n - 1)) * plotW,
    y: yOf(clamp(Number(r.moisture_pct), 0, 100)),
    r,
  }));

  // Area + line.
  const grad = ctx.createLinearGradient(0, pad.top, 0, pad.top + plotH);
  grad.addColorStop(0, withAlpha(accent, 0.16));
  grad.addColorStop(1, withAlpha(accent, 0));
  ctx.beginPath();
  pts.forEach((p, i) =>
    i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y),
  );
  ctx.lineTo(pts[n - 1].x, yOf(0));
  ctx.lineTo(pts[0].x, yOf(0));
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();

  ctx.beginPath();
  pts.forEach((p, i) =>
    i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y),
  );
  ctx.strokeStyle = accent;
  ctx.lineWidth = 2;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.stroke();

  thresh(cfg.dry_threshold, down, `ON ${cfg.dry_threshold}%`);
  thresh(cfg.wet_threshold, up, `OFF ${cfg.wet_threshold}%`);

  // X labels (up to 5).
  ctx.font = '11px "IBM Plex Mono", ui-monospace, monospace';
  ctx.fillStyle = muted;
  ctx.textBaseline = "alphabetic";
  const steps = Math.min(4, n - 1);
  for (let k = 0; k <= steps; k++) {
    const idx = steps === 0 ? 0 : Math.round((k / steps) * (n - 1));
    ctx.textAlign = k === 0 ? "left" : k === steps ? "right" : "center";
    ctx.fillText(fmtClock(readings[idx].recorded_at), pts[idx].x, h - 7);
  }

  // Hover.
  const tip = els["chart-tooltip"];
  if (state.hoverIdx >= 0 && state.hoverIdx < n) {
    const hp = pts[state.hoverIdx];
    ctx.save();
    ctx.strokeStyle = muted;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(Math.round(hp.x) + 0.5, pad.top);
    ctx.lineTo(Math.round(hp.x) + 0.5, yOf(0));
    ctx.stroke();
    ctx.restore();
    ctx.beginPath();
    ctx.arc(hp.x, hp.y, 5, 0, Math.PI * 2);
    ctx.fillStyle = card;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = accent;
    ctx.stroke();

    els["tip-val"].textContent = `${hp.r.moisture_pct}%`;
    els["tip-sub"].textContent =
      `ADC ${hp.r.adc_raw} · ${fmtClock(hp.r.recorded_at, true)}`;
    tip.hidden = false;
    const tw = tip.offsetWidth;
    tip.style.left = `${clamp(hp.x, tw / 2 + 2, w - tw / 2 - 2)}px`;
    tip.style.top = `${Math.max(hp.y, tip.offsetHeight + 14)}px`;
  } else {
    tip.hidden = true;
  }

  const vals = readings.map((r) => Number(r.moisture_pct));
  const minV = Math.min(...vals);
  const maxV = Math.max(...vals);
  const avgV = Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
  els["chip-min"].textContent = `${minV}%`;
  els["chip-avg"].textContent = `${avgV}%`;
  els["chip-max"].textContent = `${maxV}%`;
  els["chart-window-meta"].textContent =
    `${n} bacaan · ${fmtClock(readings[0].recorded_at)}-${fmtClock(readings[n - 1].recorded_at)}`;
  canvas.setAttribute(
    "aria-label",
    `Tren kelembaban ${n} bacaan: terendah ${minV}%, rata-rata ${avgV}%, tertinggi ${maxV}%. Gunakan panah kiri dan kanan untuk menelusuri.`,
  );
}

function scrubTo(idx) {
  state.hoverIdx = idx;
  drawChart();
  if (idx >= 0 && state.readings[idx]) {
    const r = state.readings[idx];
    announce(
      `${r.moisture_pct}%, ADC ${r.adc_raw}, ${fmtClock(r.recorded_at, true)}`,
    );
  }
}

/* ---------- OLED mirror (pixel replica of renderOled() in src_hardware/main.cpp) ---------- */

const OLED_W = 128;
const OLED_H = 64;

function oledText(ctx, str, x, y, size = 1) {
  ctx.font = `bold ${size === 2 ? 16 : 8}px "IBM Plex Mono", Consolas, monospace`;
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  for (let i = 0; i < str.length; i++) {
    ctx.fillText(str[i], x + i * 6 * size, y);
  }
}

function oledLinkCode() {
  if (!state.telemetry || !state.online || !isFresh()) return "--";
  if (state.runtime === "vercel") return "CL";
  return state.mqtt?.connected ? "MQ" : "W+";
}

function composeOled(ctx) {
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, OLED_W, OLED_H);
  ctx.fillStyle = "#fff";
  ctx.strokeStyle = "#fff";
  const t = state.telemetry;

  if (!t) {
    oledText(ctx, "SARDEN SMART FARMING", 0, 18);
    oledText(ctx, "Menunggu telemetri", 0, 34);
    return;
  }

  const cfg = activeCfg();
  oledText(
    ctx,
    state.online && isFresh() ? "KELOMPOK 5 - SARDEN" : "DATA TERTUNDA",
    0,
    0,
  );
  ctx.fillStyle = "#000";
  ctx.fillRect(114, 0, 14, 9);
  ctx.fillStyle = "#fff";
  oledText(ctx, oledLinkCode(), 116, 0);
  ctx.fillRect(0, 10, OLED_W, 1);

  const pct = clamp(Number(t.moisture_pct), 0, 100);
  oledText(ctx, `${pct}%`, 0, 14, 2);
  oledText(ctx, soilWord(t.soil_status), 62, 14);
  oledText(ctx, `ADC:${t.adc_raw}`, 62, 24);

  const barX = 0;
  const barY = 35;
  const barW = 128;
  const barH = 8;
  ctx.fillRect(barX, barY, barW, 1);
  ctx.fillRect(barX, barY + barH - 1, barW, 1);
  ctx.fillRect(barX, barY, 1, barH);
  ctx.fillRect(barX + barW - 1, barY, 1, barH);
  const fillW = Math.round((pct * (barW - 4)) / 100);
  if (fillW > 0) ctx.fillRect(barX + 2, barY + 2, fillW, barH - 4);
  const mapX = (p) => Math.round(barX + 1 + (p * (barW - 3)) / 100);
  ctx.fillRect(mapX(cfg.dry_threshold), barY - 2, 1, barH + 4);
  ctx.fillRect(mapX(cfg.wet_threshold), barY - 2, 1, barH + 4);

  let pumpLine = "POMPA: OFF";
  if (t.safety_locked) pumpLine = "POMPA: LOCKED (MAX)";
  else if (t.pump_on) pumpLine = `POMPA: ON (${Number(t.pump_run_sec || 0)}s)`;
  oledText(ctx, pumpLine, 0, 47);

  let foot = `${cfg.mode === "MANUAL" ? "MAN " : "AUTO "}${cfg.dry_threshold}-${cfg.wet_threshold}% TS:--`;
  if (t.override_active) foot += " OVR";
  oledText(ctx, foot, 0, 56);
}

// ---------- Station illustration and detail dialog ----------
const PARTS = {
  sensor: ["Sensor kelembaban", "HW-390 v2.0", "gauge"],
  pump: ["Pompa diafragma", "R385 · 12 V DC", "power"],
  reservoir: ["Reservoir air", "Saluran masuk pompa", "drop"],
  oled: ["Layar OLED", "SH1106G · 128 × 64", "wave"],
  esp32: ["Kontroler ESP32", "ESP32-WROOM-32", "cpu"],
  mosfet: ["Penggerak pompa", "IRF520 · Active-HIGH", "chip"],
  adapter: ["Adaptor daya", "12 V DC", "power"],
};
const stage = () => els["hero-stage"];
let detailPart = null;
let expanded = false;

function notify(message, tone = "ok") {
  const note = document.createElement("div");
  note.className = "toast";
  note.dataset.tone = tone;
  note.textContent = message;
  els["toast-stack"].replaceChildren(note);
  setTimeout(() => note.remove(), 4400);
}

function confirmAction(title, text, label, danger = false) {
  const dialog = els["confirm-dialog"];
  if (dialog.open) return Promise.resolve(false);
  els["confirm-title"].textContent = title;
  els["confirm-body"].textContent = text;
  els["confirm-ok"].textContent = label;
  els["confirm-ok"].className = danger ? "btn btn-danger" : "btn btn-primary";
  dialog.returnValue = "";
  dialog.showModal();
  els["confirm-cancel"].focus();
  return new Promise((resolve) =>
    dialog.addEventListener(
      "close",
      () => resolve(dialog.returnValue === "yes"),
      { once: true },
    ),
  );
}

async function loadArt(kind) {
  const wrap = els["art-" + kind];
  // Trusted, same-origin assets only. The img remains available if loading fails.
  if (location.protocol === "file:") return;
  try {
    const res = await fetch(wrap.querySelector("img").src, {
      mode: "same-origin",
    });
    if (!res.ok) return;
    const svg = new DOMParser().parseFromString(
      await res.text(),
      "image/svg+xml",
    ).documentElement;
    if (svg.localName !== "svg" || !svg.classList.contains(kind + "-art"))
      return;
    wrap.replaceChildren(document.importNode(svg, true));
    const names =
      kind === "station"
        ? { "part-pot": "sensor", "part-tubes": "pump", "part-wires": "esp32" }
        : {};
    for (const group of wrap.querySelectorAll(".st-part,.wd-part")) {
      group.dataset.part = names[group.id] || group.id.split("-")[1];
    }
  } catch {
    wrap.dataset.fallback = "true";
  }
}

function setArt(kind) {
  const wiring = kind === "wiring";
  stage().dataset.art = kind;
  els["art-station"].hidden = wiring;
  els["art-wiring"].hidden = !wiring;
  els["hero-sub"].textContent = wiring
    ? "Jalur sinyal dan daya"
    : "Komponen fisik & nilai langsung";
  document
    .querySelectorAll("button[data-art]")
    .forEach((b) =>
      b.setAttribute("aria-pressed", String(b.dataset.art === kind)),
    );
  drawOled();
}

function renderStation() {
  const t = state.telemetry;
  const live = state.online && isFresh();
  for (const b of document.querySelectorAll("button[data-part=pump]"))
    b.dataset.tone = els["p-state"].dataset.tone;
  const running = Boolean(live && t?.pump_on && !t.safety_locked);
  stage().dataset.live = String(Boolean(live));
  stage().dataset.running = String(running);
  const values = {
    sensor: t?.moisture_pct ?? NO_DATA,
    pump: els["p-state"].textContent,
    esp: live ? "Online" : t ? "Tertunda" : NO_DATA,
  };
  for (const [key, value] of Object.entries(values)) {
    els["co-" + key + "-val"].textContent = value;
    els["cl-" + key].textContent = key === "sensor" && t ? value + "%" : value;
  }
  els["co-pump-sub"].textContent = els["p-run"].textContent;
  els["co-esp-sub"].textContent =
    state.runtime === "vercel" ? "HTTPS · Cloud" : "MQTT · Lokal";
  els["co-sensor-sub"].textContent = t
    ? "ADC " + t.adc_raw
    : "HW-390 · GPIO 34";
  drawOled();
  if (detailPart) renderDetail();
}

function renderDetail() {
  const t = state.telemetry,
    cfg = activeCfg();
  const pump = els["p-state"].textContent;
  const rows = {
    sensor: [
      ["Kelembaban", t ? t.moisture_pct + "%" : NO_DATA],
      ["ADC mentah", t?.adc_raw],
      ["Analog", "GPIO 34 · ADC1_CH6"],
      ["Daya", "3V3 · GND"],
      ["Ambang", cfg.dry_threshold + "–" + cfg.wet_threshold + "%"],
    ],
    esp32: [
      ["Perangkat", els["sb-device-id"].textContent],
      ["Chip", "ESP32-D0WD-V3"],
      ["Koneksi", els["sb-conn-label"].textContent],
      ["Uptime", els["r-uptime"].textContent],
      ["Pompa", "GPIO 26"],
      ["Sensor", "GPIO 34"],
    ],
    pump: [
      ["Status", pump],
      ["Durasi", els["p-run"].textContent],
      ["Mode", cfg.mode],
      ["Daya", "V+ / V− dari IRF520"],
      ["Aliran", "Reservoir → pot"],
    ],
    reservoir: [
      ["Saluran keluar", "Inlet R385"],
      ["Pompa", pump],
      ["Ketinggian air", "Tanpa sensor level"],
    ],
    oled: [
      ["Alamat I2C", "0x3C"],
      ["SDA / SCL", "GPIO 21 / GPIO 22"],
      ["Daya", "3V3 · GND"],
      ["Telemetri terakhir", fmtTime(t?.received_at)],
    ],
    mosfet: [
      ["SIG", "GPIO 26"],
      ["Referensi", "GND bersama"],
      ["VIN+ / VIN−", "Adaptor 12 V"],
      ["V+ / V−", "Pompa R385"],
      ["Pompa", pump],
    ],
    adapter: [
      ["Keluaran", "12 V DC"],
      ["Tujuan", "VIN+ / VIN− IRF520"],
      ["Ground", "GND bersama ESP32"],
    ],
  };
  const body = els["detail-body"];
  const list = body.querySelector("ul");
  list.replaceChildren();
  if (t && (!state.online || !isFresh()))
    list.append(makeRow("Data tertunda", fmtTime(t.received_at)));
  for (const [label, value] of rows[detailPart])
    list.append(makeRow(label, value));
}

function makeRow(label, value) {
  const row = document.createElement("li");
  const key = document.createElement("span"),
    val = document.createElement("strong");
  key.textContent = label;
  val.textContent = value ?? NO_DATA;
  row.append(key, val);
  return row;
}

function openDetail(part) {
  if (!Object.hasOwn(PARTS, part)) return;
  detailPart = part;
  const [name, sub, icon] = PARTS[part];
  els["detail-title"].textContent = name;
  els["detail-sub"].textContent = sub;
  els["detail-icon-use"].setAttribute("href", "#i-" + icon);
  const body = els["detail-body"];
  body.replaceChildren();
  if (part === "oled") {
    const screen = document.createElement("canvas");
    screen.className = "detail-screen";
    screen.setAttribute("role", "img");
    body.append(screen);
  }
  const list = document.createElement("ul");
  list.className = "stat-rows";
  body.append(list);
  renderDetail();
  els["detail-dialog"].showModal();
  drawOled();
}

function bindStation() {
  const card = els["hero-card"];
  const dialog = document.createElement("dialog");
  dialog.className = "modal expanded";
  dialog.setAttribute("aria-labelledby", "h-hero");
  document.body.append(dialog);
  const anchor = document.createComment("Station");
  card.before(anchor);
  const expand = els["btn-hero-expand"];
  function expandStation() {
    if (expanded) {
      dialog.close();
      return;
    }
    expanded = true;
    dialog.append(card);
    expand.querySelector("use").setAttribute("href", "#i-close");
    expand.title = "Tutup tampilan besar";
    expand.setAttribute("aria-label", expand.title);
    dialog.showModal();
    expand.focus();
    dialog.scrollLeft = 0;
  }
  dialog.addEventListener("close", () => {
    expanded = false;
    anchor.after(card);
    if (state.view === "calibration") setArt("station");
    expand.querySelector("use").setAttribute("href", "#i-expand");
    expand.title = "Perbesar arsitektur";
    expand.setAttribute("aria-label", expand.title);
    (state.view === "calibration" ? els["btn-open-wiring"] : expand).focus({
      preventScroll: true,
    });
  });
  expand.addEventListener("click", expandStation);
  els["btn-open-wiring"].addEventListener("click", () => {
    setArt("wiring");
    expandStation();
  });
  card
    .querySelectorAll("button[data-art]")
    .forEach((b) => b.addEventListener("click", () => setArt(b.dataset.art)));
  card.addEventListener("click", (ev) => {
    const part = ev.target.closest("[data-part]")?.dataset.part;
    if (part) openDetail(part);
  });
  els["detail-close"].addEventListener("click", () =>
    els["detail-dialog"].close(),
  );
  els["detail-dialog"].addEventListener("close", () => {
    detailPart = null;
  });
  const mini = card.querySelector(".callout-list");
  mini.removeAttribute("aria-hidden");
  mini.querySelectorAll("button").forEach((b) => b.removeAttribute("tabindex"));
  loadArt("station");
  loadArt("wiring");
}

function drawOled() {
  // Keep the native pixel resolution even when the in-card display is very small.
  const screen = els["hero-oled"];
  if (screen.width !== OLED_W || screen.height !== OLED_H) {
    screen.width = OLED_W;
    screen.height = OLED_H;
  }
  const ctx = screen.getContext("2d");
  composeOled(ctx);
  const t = state.telemetry;
  const label = t
    ? "OLED " +
      t.moisture_pct +
      "%, ADC " +
      t.adc_raw +
      ", pompa " +
      els["p-state"].textContent
    : "Menunggu telemetri";
  screen.setAttribute("aria-label", label);
  const duplicate = els["detail-body"].querySelector("canvas");
  if (duplicate) {
    duplicate.width = OLED_W;
    duplicate.height = OLED_H;
    duplicate.getContext("2d").drawImage(screen, 0, 0);
    duplicate.setAttribute("aria-label", label);
  }
}

/* ---------- Riwayat ---------- */

function fetchHistory() {
  fetchEvents();
  fetchSessions();
}

function syncExportLinks() {
  const fmt = state.exportFormat === "csv" ? "csv" : "xlsx";
  const extLabel = fmt.toUpperCase();
  const filter = state.eventFilter;
  els["link-export-readings"].href =
    `${API_BASE}/readings/export?format=${fmt}&limit=500`;
  els["export-readings-label"].textContent = `Ekspor Data ${extLabel}`;
  els["link-export-csv"].href =
    `${API_BASE}/events/export?category=${encodeURIComponent(filter)}&format=${fmt}`;
  els["export-events-label"].textContent = `Ekspor ${extLabel}`;
}

async function fetchEvents() {
  const seq = ++state.reqSeq.events;
  const filter = state.eventFilter;
  syncExportLinks();
  els["events-wrap"].classList.add("is-loading");
  try {
    const payload = await api(
      `/events?limit=50&category=${encodeURIComponent(filter)}`,
    );
    if (seq !== state.reqSeq.events) return;
    const rows = Array.isArray(payload) ? payload : payload.rows || [];
    renderBreakdown(payload.breakdown || []);
    renderEvents(rows);
  } catch (err) {
    if (seq === state.reqSeq.events) showPageError(`Riwayat: ${err.message}`);
  } finally {
    if (seq === state.reqSeq.events)
      els["events-wrap"].classList.remove("is-loading");
  }
}

function eventTone(type) {
  if (type === "SAFETY_CUTOFF") return "down";
  if (type === "PUMP_OFF") return "up";
  if (type === "PUMP_ON") return "accent";
  return "muted";
}

function renderBreakdown(breakdown) {
  const list = els["breakdown-list"];
  list.textContent = "";
  const total = breakdown.reduce((a, b) => a + Number(b.count || 0), 0);
  els["hist-meta"].textContent = `${total} kejadian tercatat`;
  els["breakdown-empty"].hidden = breakdown.length > 0;

  for (const item of breakdown) {
    const row = document.createElement("div");
    row.className = "ranked-row";
    row.title = `${item.event_type}: ${item.count} dari ${total}`;

    const name = document.createElement("span");
    name.className = "ranked-name mono";
    name.textContent = item.event_type;

    const cnt = document.createElement("span");
    cnt.className = "ranked-count mono";
    cnt.textContent = String(item.count);

    const share = document.createElement("span");
    share.className = "ranked-share mono";
    const sh = Number(item.share);
    share.textContent = sh > 0 && sh < 0.1 ? "<0.1%" : `${sh}%`;

    const track = document.createElement("span");
    track.className = "ranked-track";
    const fill = document.createElement("span");
    fill.className = "ranked-fill";
    fill.style.display = "block";
    fill.style.width = `${clamp(sh, 1.5, 100)}%`;
    const tone = eventTone(item.event_type);
    if (tone === "down" || tone === "up") fill.dataset.tone = tone;
    track.appendChild(fill);

    row.append(name, cnt, share, track);
    list.appendChild(row);
  }
}

function renderEvents(rows) {
  const tbody = els["events-tbody"];
  tbody.textContent = "";
  els["events-empty"].hidden = rows.length > 0;
  els["events-wrap"].hidden = rows.length === 0;

  for (const r of rows) {
    const tr = document.createElement("tr");
    const tdT = document.createElement("td");
    tdT.className = "mono t-time";
    tdT.textContent = fmtTime(r.created_at);

    const tdType = document.createElement("td");
    const chip = document.createElement("span");
    chip.className = "chip mono";
    chip.textContent = r.event_type;
    chip.dataset.tone = eventTone(r.event_type);
    tdType.appendChild(chip);

    const tdM = document.createElement("td");
    tdM.className = "mono num";
    tdM.textContent = isNum(r.moisture_pct) ? `${r.moisture_pct}%` : NO_DATA;

    const tdA = document.createElement("td");
    tdA.className = "mono num";
    tdA.textContent = isNum(r.adc_raw) ? String(r.adc_raw) : NO_DATA;

    const tdD = document.createElement("td");
    tdD.className = "t-detail";
    tdD.textContent = r.detail || NO_DATA;

    tr.append(tdT, tdType, tdM, tdA, tdD);
    tbody.appendChild(tr);
  }
}

async function fetchSessions() {
  try {
    const rows = await api("/sessions?limit=30");
    renderSessions(Array.isArray(rows) ? rows : []);
  } catch (err) {
    showPageError(`Sesi pompa: ${err.message}`);
  }
}

function renderSessions(rows) {
  const tbody = els["sessions-tbody"];
  tbody.textContent = "";
  els["sessions-empty"].hidden = rows.length > 0;
  els["sessions-wrap"].hidden = rows.length === 0;

  const done = rows.filter((r) => isNum(r.duration_seconds));
  const sum = done.reduce((a, r) => a + Number(r.duration_seconds), 0);
  els["sessions-meta"].textContent = rows.length
    ? `${rows.length} terakhir · total ${fmtDur(sum)}${done.length ? ` · rata ${fmtDur(sum / done.length)}` : ""}`
    : NO_DATA;

  for (const r of rows) {
    const tr = document.createElement("tr");
    const running = !r.ended_at;

    const tdS = document.createElement("td");
    tdS.className = "mono t-time";
    tdS.textContent = fmtTime(r.started_at);

    const tdM = document.createElement("td");
    const chip = document.createElement("span");
    chip.className = "chip mono";
    chip.textContent = r.trigger_mode || NO_DATA;
    chip.dataset.tone = r.trigger_mode === "MANUAL" ? "accent" : "muted";
    tdM.appendChild(chip);

    const tdMo = document.createElement("td");
    tdMo.className = "mono num";
    const a = isNum(r.start_moisture) ? `${r.start_moisture}%` : NO_DATA;
    const b = isNum(r.end_moisture)
      ? `${r.end_moisture}%`
      : running
        ? "..."
        : NO_DATA;
    tdMo.textContent = `${a} → ${b}`;

    const tdD = document.createElement("td");
    tdD.className = "mono num";
    if (running) {
      const c = document.createElement("span");
      c.className = "chip";
      c.dataset.tone = "accent";
      c.textContent = "Berjalan";
      tdD.appendChild(c);
    } else {
      tdD.textContent = isNum(r.duration_seconds)
        ? fmtDur(r.duration_seconds)
        : NO_DATA;
    }

    tr.append(tdS, tdM, tdMo, tdD);
    tbody.appendChild(tr);
  }
}

/* ---------- Telegram ---------- */

async function fetchTelegramUsers(quiet = false) {
  if (quiet && els["tg-users-list"].classList.contains("is-loading")) return;
  const seq = ++state.reqSeq.users;
  if (!canAdmin()) return;
  if (!quiet) els["tg-users-list"].classList.add("is-loading");
  try {
    const data = await api("/telegram/users" + (quiet ? "?brief=1" : ""), {
      admin: true,
    });
    if (seq !== state.reqSeq.users || !canAdmin()) return;
    els["auto-approve-state"].textContent = data.auto_approve_viewer
      ? "Aktif · Langsung bisa memantau"
      : "Perlu persetujuan Superadmin";
    els["btn-auto-approve"].setAttribute(
      "aria-checked",
      String(Boolean(data.auto_approve_viewer)),
    );
    if (!quiet)
      els["tg-webhook-meta"].textContent = data.webhook_url
        ? data.webhook_url === location.origin + "/api/telegram/webhook"
          ? "Webhook aktif"
          : "Webhook di alamat lain"
        : data.bot_configured
          ? state.runtime === "vercel"
            ? "Webhook belum aktif"
            : "Polling lokal"
          : "Token bot belum disetel";
    if (!quiet) els["tg-webhook-meta"].title = data.webhook_url || "";
    if (quiet && JSON.stringify(state.users) === JSON.stringify(data.users))
      return;
    state.users = data.users;
    renderUsers(data.users || []);
  } catch (err) {
    if (err.status !== 401) notify(err.message, "error");
  } finally {
    els["tg-users-list"].classList.remove("is-loading");
  }
}

function renderUsers(users) {
  const counts = { total: users.length, active: 0, pending: 0, blocked: 0 };
  for (const u of users) {
    if (u.role === "pending") counts.pending++;
    else if (u.role === "blocked") counts.blocked++;
    else counts.active++;
  }
  state.telegramSummary = counts;
  renderTelegramSummary();
  els["tg-s-total"].textContent = String(counts.total);
  els["tg-s-active"].textContent = String(counts.active);
  els["tg-s-pending"].textContent = String(counts.pending);
  els["tg-s-pending"].dataset.tone = counts.pending > 0 ? "warn" : "";
  els["tg-s-blocked"].textContent = String(counts.blocked);
  els["tg-users-meta"].textContent = `${counts.total} pengguna`;

  const list = els["tg-users-list"];
  list.textContent = "";
  els["tg-users-empty"].hidden = users.length > 0;

  const sorted = [...users].sort(
    (a, b) =>
      (ROLE_ORDER[a.role] ?? 9) - (ROLE_ORDER[b.role] ?? 9) ||
      String(a.first_name || "").localeCompare(String(b.first_name || "")),
  );

  for (const u of sorted) {
    const li = document.createElement("li");
    li.className = "person";
    li.dataset.role = u.role;

    const name = u.first_name || `User ${u.chat_id}`;
    const av = document.createElement("span");
    av.className = "avatar";
    av.setAttribute("aria-hidden", "true");
    av.dataset.tone =
      ROLE_TONE[u.role] === "accent" ? "" : ROLE_TONE[u.role] || "";
    av.textContent = name.trim().slice(0, 1).toUpperCase() || "U";

    const info = document.createElement("span");
    info.className = "person-info";
    const nm = document.createElement("strong");
    nm.textContent = name;
    const sub = document.createElement("span");
    sub.className = "mono";
    sub.textContent = `${u.username ? `@${u.username} · ` : ""}ID ${u.chat_id}`;
    info.append(nm, sub);

    const chip = document.createElement("span");
    chip.className = "chip";
    chip.dataset.tone = ROLE_TONE[u.role] || "muted";
    chip.textContent = String(u.role || "").toUpperCase();

    const actions = document.createElement("span");
    actions.className = "person-actions";
    const btn = (label, cls, fn, title) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `btn ${cls}`;
      b.textContent = label;
      if (title) b.title = title;
      b.addEventListener("click", () => fn(b));
      actions.appendChild(b);
      return b;
    };

    const setRole = (role) => () => patchTelegramUser(u.chat_id, role);
    if (u.role === "pending") {
      btn("Setujui", "btn-accent", setRole("viewer"), "Setujui sebagai Viewer");
      btn("Operator", "btn-outline", setRole("operator"));
      btn("Blokir", "btn-outline", setRole("blocked"));
    } else if (u.role === "blocked") {
      btn(
        "Buka Blokir",
        "btn-outline",
        setRole("viewer"),
        "Pulihkan sebagai Viewer",
      );
    } else {
      if (u.role !== "viewer") btn("Viewer", "btn-outline", setRole("viewer"));
      if (u.role !== "operator")
        btn("Operator", "btn-outline", setRole("operator"));
      if (u.role !== "superadmin")
        btn("Blokir", "btn-outline", setRole("blocked"));
    }
    if (u.role !== "superadmin") {
      btn("Hapus", "btn-danger-ghost", (b) => confirmDelete(b, u.chat_id));
    }

    if (!["blocked", "pending"].includes(u.role))
      btn(
        u.notify_enabled ? "Bisukan" : "Aktifkan notifikasi",
        "btn-outline",
        () =>
          patchTelegramUser(u.chat_id, { notify_enabled: !u.notify_enabled }),
      );
    li.append(av, info, chip, actions);
    list.appendChild(li);
  }
}

async function confirmDelete(button, chatId) {
  if (
    !(await confirmAction(
      "Hapus pengguna?",
      "ID " +
        chatId +
        " bisa mendaftar kembali. Gunakan Blokir untuk menolak akses.",
      "Hapus",
      true,
    ))
  )
    return;
  try {
    await api("/telegram/users/" + encodeURIComponent(chatId), {
      method: "DELETE",
      admin: true,
    });
    notify("Pengguna dihapus.");
    await fetchTelegramUsers();
  } catch (err) {
    notify(err.message, "error");
  }
}
async function patchTelegramUser(chatId, role) {
  const patch = typeof role === "string" ? { role } : role;
  if (
    patch.role &&
    !(await confirmAction(
      "Ubah akses Telegram?",
      "ID " +
        chatId +
        " menjadi " +
        patch.role +
        ". Bot akan memberi tahu pengguna.",
      "Terapkan",
      patch.role === "blocked",
    ))
  )
    return;
  try {
    await api("/telegram/users/" + encodeURIComponent(chatId), {
      method: "PATCH",
      body: patch,
      admin: true,
    });
    notify("Pengguna diperbarui.");
    await fetchTelegramUsers();
  } catch (err) {
    notify(err.message, "error");
  }
}
async function toggleAutoApprove() {
  const btn = els["btn-auto-approve"];
  const next = btn.getAttribute("aria-checked") !== "true";
  btn.disabled = true;
  try {
    await api("/telegram/settings", {
      method: "PUT",
      body: { auto_approve_viewer: next },
      admin: true,
    });
    btn.setAttribute("aria-checked", String(next));
    els["auto-approve-state"].textContent = next
      ? "Aktif · Langsung bisa memantau"
      : "Perlu persetujuan Superadmin";
    notify(
      next
        ? "Auto-Approve aktif."
        : "Auto-Approve nonaktif. Pendaftar baru menunggu.",
      "ok",
    );
  } catch (err) {
    if (err.status !== 401) notify(err.message, "error");
  } finally {
    btn.disabled = false;
  }
}

async function addTelegramUser(e) {
  e.preventDefault();
  const input = els["tg-add-chat-id"],
    error = els["tg-add-error"];
  const chat_id = input.value.trim();
  const role = els["tg-add-role"].value;
  const btn = e.currentTarget.querySelector("button[type=submit]");
  error.hidden = true;
  input.removeAttribute("aria-invalid");
  if (!/^[1-9]\d{3,19}$/.test(chat_id)) {
    error.textContent = "Masukkan User ID Telegram berupa 4–20 digit.";
    error.hidden = false;
    input.setAttribute("aria-invalid", "true");
    input.focus();
    return;
  }
  if (state.users?.some((u) => String(u.chat_id) === chat_id)) {
    error.textContent = "ID sudah terdaftar. Ubah akses di daftar pengguna.";
    error.hidden = false;
    input.focus();
    return;
  }
  if (
    role !== "viewer" &&
    !(await confirmAction(
      "Berikan akses kendali?",
      "ID " +
        chat_id +
        " akan menjadi " +
        role +
        " dan dapat mengendalikan pompa.",
      "Tambahkan",
    ))
  )
    return;
  btn.disabled = true;
  try {
    await api("/telegram/users", {
      method: "POST",
      admin: true,
      body: { chat_id, role, first_name: els["tg-add-name"].value.trim() },
    });
    els["tg-add-form"].reset();
    notify("Pengguna Telegram ditambahkan.");
    await fetchTelegramUsers();
  } catch (err) {
    error.hidden = false;
    error.textContent = err.message;
  } finally {
    btn.disabled = false;
  }
}
async function broadcastTest() {
  if (
    !(await confirmAction(
      "Kirim siaran uji?",
      "Bot akan mengirim pesan ke semua pengguna aktif yang menerima notifikasi.",
      "Kirim",
    ))
  )
    return;
  try {
    const data = await api("/telegram/broadcast", {
      method: "POST",
      body: {},
      admin: true,
    });
    notify(
      `Siaran terkirim ke ${data.sent ?? 0} dari ${data.total ?? 0} pengguna aktif.`,
      "ok",
    );
  } catch (err) {
    if (err.status !== 401) notify(err.message, "error");
  }
}

async function setWebhook() {
  if (
    !(await confirmAction(
      "Pasang webhook?",
      location.origin + "/api/telegram/webhook",
      "Pasang",
    ))
  )
    return;
  try {
    const data = await api("/telegram/set-webhook", {
      method: "POST",
      body: {},
      admin: true,
    });
    notify(`Webhook aktif: ${data.url || NO_DATA}`, "ok");
    fetchTelegramUsers();
  } catch (err) {
    if (err.status !== 401) notify(err.message, "error");
  }
}

/* ---------- Kendali ---------- */

function deliveryWord(via) {
  if (via === "mqtt") return "via MQTT";
  if (via === "queued") return "masuk antrean";
  return via || "";
}

async function sendControl(payload, okText) {
  if (!state.authenticated) {
    openLoginModal();
    return;
  }
  if (!canControl()) {
    notify(
      "Peran Viewer hanya dapat memantau. Diperlukan peran Operator atau Superadmin.",
      "error",
    );
    return;
  }
  if (state.sending) return;
  if (
    payload.pump_on &&
    !(await confirmAction(
      "Nyalakan pompa?",
      activeCfg().safety_lock_enabled !== false
        ? "Mode manual dengan batas " + activeCfg().max_pump_sec + " detik."
        : "Mode manual tanpa batas kunci otomatis.",
      "Nyalakan",
    ))
  )
    return;
  if (
    payload.pump_on &&
    (!isFresh() || !state.online || state.telemetry?.safety_locked)
  ) {
    notify("Tunggu telemetri terbaru dan periksa kunci pompa.", "error");
    return;
  }
  state.sending = true;
  try {
    const data = await api("/control", {
      method: "POST",
      body: payload,
      admin: true,
    });
    if (data.config) {
      state.config = { ...state.config, ...data.config };
      if (!state.configDirty) hydrateConfigForm(state.config);
      renderOverview();
    }
    const msg = `${okText} (${deliveryWord(data.delivery)})`;
    els["override-dialog"].close();
    if (els["safety-dialog"].open) els["safety-dialog"].close();
    notify(msg);
    announce(okText);
    window.setTimeout(() => {
      if (!document.hidden && !state.statusBusy) fetchStatus();
    }, 600);
  } catch (err) {
    els["override-dialog"].close();
    notify(err.message, "error");
  } finally {
    state.sending = false;
  }
}

function updateOverridePreview() {
  const adc = Number(els["override-adc-range"].value);
  const cfg = activeCfg();
  els["override-adc-val"].textContent = String(adc);
  const pct = mapAdcPct(adc, cfg.adc_dry, cfg.adc_wet);
  const status =
    pct < cfg.dry_threshold
      ? "KERING"
      : pct >= cfg.wet_threshold
        ? "BASAH"
        : "OPTIMAL";
  setChip(els["override-class"], status, soilTone(status));
  els["override-pct-val"].textContent =
    `${mapAdcPct(adc, cfg.adc_dry, cfg.adc_wet)}%`;
}

function overrideZoneAdc(zone) {
  const c = activeCfg();
  const pct =
    zone === "dry"
      ? Math.max(0, c.dry_threshold - 12)
      : zone === "wet"
        ? Math.min(100, c.wet_threshold + 12)
        : Math.round((c.dry_threshold + c.wet_threshold) / 2);
  return pctToAdc(pct, c.adc_dry, c.adc_wet);
}

/* ---------- Kalibrasi ---------- */

const CFG_FIELDS = {
  dry_threshold: "cfg-dry-threshold",
  wet_threshold: "cfg-wet-threshold",
  adc_dry: "cfg-adc-dry",
  adc_wet: "cfg-adc-wet",
  max_pump_sec: "cfg-max-pump",
};

function setCfgSafetyUI(enabled) {
  const active = Boolean(enabled);
  els["btn-cfg-safety-toggle"].setAttribute("aria-checked", String(active));
  els["cfg-safety-state"].textContent = active
    ? "Aktif · Matikan & kunci pompa saat batas tercapai"
    : "Nonaktif · Pompa tidak terkunci otomatis";
  els["cfg-max-pump"].disabled = !active;
}

function setSafetyModalUI(enabled) {
  const active = Boolean(enabled);
  els["btn-safety-toggle"].setAttribute("aria-checked", String(active));
  els["safety-toggle-state"].textContent = active
    ? "Aktif · Mengunci pompa saat batas durasi tercapai"
    : "Nonaktif · Tanpa batas otomatis (kunci aktif ikut dibuka)";
  els["safety-max-sec"].disabled = !active;
  document
    .querySelectorAll("[data-safety-sec]")
    .forEach((b) => (b.disabled = !active));
}

function hydrateConfigForm(cfg) {
  for (const [key, id] of Object.entries(CFG_FIELDS)) {
    els[id].value = cfg[key];
    els[id].removeAttribute("aria-invalid");
  }
  setCfgSafetyUI(cfg.safety_lock_enabled !== false);
  els["config-error"].hidden = true;
  renderCalibration();
  updateOverridePreview();
}

function readForm() {
  const out = {};
  for (const [key, id] of Object.entries(CFG_FIELDS))
    out[key] = els[id].valueAsNumber;
  out.safety_lock_enabled =
    els["btn-cfg-safety-toggle"].getAttribute("aria-checked") === "true";
  return out;
}

function renderCalibration() {
  const f = readForm();
  const saved = state.config;
  const safetyLabel =
    saved.safety_lock_enabled !== false
      ? `${saved.max_pump_sec} dtk`
      : "Pengaman nonaktif";
  els["cal-active-meta"].textContent =
    `Aktif ${saved.adc_dry}/${saved.adc_wet} · ${saved.dry_threshold}-${saved.wet_threshold}% · ${safetyLabel}`;

  const gap = f.wet_threshold - f.dry_threshold;
  const gapEl = els["cfg-gap"];
  if (Number.isFinite(gap)) {
    gapEl.textContent = `${gap}%`;
    gapEl.dataset.tone = gap >= 5 ? "up" : "down";
  } else {
    gapEl.textContent = NO_DATA;
    gapEl.dataset.tone = "";
  }

  for (const [key, p] of Object.entries(PRESETS)) {
    const match = Object.entries(p).every(([k, v]) => f[k] === v);
    els[key === "hw" ? "btn-preset-hw" : "btn-preset-wokwi"].setAttribute(
      "aria-pressed",
      String(match),
    );
  }
  drawCalCurve(f);
}

function drawCalCurve(f) {
  if (state.view !== "calibration") return;
  const canvas = els["cal-canvas"];
  const fit = fitCanvas(canvas);
  if (!fit) return;
  const { ctx, w, h } = fit;
  const pad = { top: 12, right: 40, bottom: 26, left: 8 };
  const plotW = w - pad.left - pad.right;
  const plotH = h - pad.top - pad.bottom;
  const xOf = (adc) => pad.left + (clamp(adc, 0, 4095) / 4095) * plotW;
  const yOf = (p) => pad.top + plotH * (1 - p / 100);

  const line = cssVar("--line");
  const muted = cssVar("--muted");
  const accent = cssVar("--accent");
  const up = cssVar("--up");
  const down = cssVar("--down");
  const card = cssVar("--card");
  const ink2 = cssVar("--ink-2");

  ctx.font = '11px "IBM Plex Mono", ui-monospace, monospace';
  ctx.lineWidth = 1;
  ctx.strokeStyle = line;
  ctx.fillStyle = muted;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  for (let p = 0; p <= 100; p += 25) {
    const y = Math.round(yOf(p)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(pad.left + plotW, y);
    ctx.stroke();
    ctx.fillText(`${p}%`, pad.left + plotW + 8, y);
  }
  ctx.textBaseline = "alphabetic";
  [0, 1024, 2048, 3072, 4095].forEach((v, i, arr) => {
    ctx.textAlign =
      i === 0 ? "left" : i === arr.length - 1 ? "right" : "center";
    ctx.fillText(String(v), xOf(v), h - 7);
  });

  const valid =
    Number.isFinite(f.adc_dry) &&
    Number.isFinite(f.adc_wet) &&
    f.adc_dry !== f.adc_wet;
  if (!valid) {
    els["cal-curve-meta"].textContent = "ADC tidak valid";
    return;
  }

  // Calibration anchors.
  ctx.save();
  ctx.strokeStyle = ink2;
  ctx.globalAlpha = 0.35;
  [f.adc_dry, f.adc_wet].forEach((a) => {
    const x = Math.round(xOf(a)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, pad.top);
    ctx.lineTo(x, yOf(0));
    ctx.stroke();
  });
  ctx.restore();

  const thresh = (p, color, label) => {
    if (!Number.isFinite(p)) return;
    const y = Math.round(yOf(clamp(p, 0, 100))) + 0.5;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.setLineDash([5, 4]);
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(pad.left + plotW, y);
    ctx.stroke();
    ctx.restore();
    ctx.font = '600 10.5px "IBM Plex Mono", ui-monospace, monospace';
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    const tw = ctx.measureText(label).width;
    ctx.fillStyle = card;
    ctx.fillRect(pad.left + 4, y - 8, tw + 8, 15);
    ctx.fillStyle = color;
    ctx.fillText(label, pad.left + 8, y);
  };

  // Mapping curve.
  ctx.beginPath();
  for (let a = 0; a <= 4095; a += 15) {
    const x = xOf(a);
    const y = yOf(mapAdcPct(a, f.adc_dry, f.adc_wet));
    if (a === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.lineTo(xOf(4095), yOf(mapAdcPct(4095, f.adc_dry, f.adc_wet)));
  ctx.strokeStyle = accent;
  ctx.lineWidth = 2;
  ctx.lineJoin = "round";
  ctx.stroke();

  thresh(f.dry_threshold, down, `ON ${f.dry_threshold}%`);
  thresh(f.wet_threshold, up, `OFF ${f.wet_threshold}%`);

  // Anchor labels at the top.
  ctx.font = '10.5px "IBM Plex Mono", ui-monospace, monospace';
  ctx.fillStyle = muted;
  ctx.textBaseline = "top";
  const labelAnchor = (a, text) => {
    const x = xOf(a);
    const tw = ctx.measureText(text).width;
    ctx.textAlign = "left";
    const lx = clamp(x + 4, pad.left, pad.left + plotW - tw);
    ctx.fillStyle = card;
    ctx.fillRect(lx - 2, pad.top + 1, tw + 4, 13);
    ctx.fillStyle = muted;
    ctx.fillText(text, lx, pad.top + 2);
  };
  labelAnchor(f.adc_wet, `Basah ${f.adc_wet}`);
  labelAnchor(f.adc_dry, `Kering ${f.adc_dry}`);

  // Current reading.
  const t = state.telemetry;
  if (t && isNum(t.adc_raw)) {
    const adc = Number(t.adc_raw);
    const pct = mapAdcPct(adc, f.adc_dry, f.adc_wet);
    const x = xOf(adc);
    const y = yOf(pct);
    ctx.beginPath();
    ctx.arc(x, y, 5, 0, Math.PI * 2);
    ctx.fillStyle = accent;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = card;
    ctx.stroke();
    els["cal-curve-meta"].textContent = `ADC ${adc} = ${pct}%`;
  } else {
    els["cal-curve-meta"].textContent = "Tanpa bacaan";
  }
  canvas.setAttribute(
    "aria-label",
    `Pemetaan ADC: ${f.adc_dry} = 0%, ${f.adc_wet} = 100%, ambang ON ${f.dry_threshold}%, OFF ${f.wet_threshold}%`,
  );
}

function validateConfig(p) {
  const rules = [
    ["dry_threshold", 5, 90, "Ambang kering 5-90%."],
    ["wet_threshold", 10, 95, "Ambang basah 10-95%."],
    ["adc_dry", 0, 4095, "ADC kering 0-4095."],
    ["adc_wet", 0, 4095, "ADC basah 0-4095."],
    ["max_pump_sec", 5, 3600, "Batas aman pompa 5-3600 dtk."],
  ];
  for (const [key, lo, hi, msg] of rules) {
    const v = p[key];
    if (!Number.isFinite(v) || !Number.isInteger(v) || v < lo || v > hi) {
      return { field: key, msg };
    }
  }
  if (p.adc_dry === p.adc_wet)
    return { field: "adc_wet", msg: "ADC kering dan basah tidak boleh sama." };
  if (p.wet_threshold < p.dry_threshold + 5) {
    return {
      field: "wet_threshold",
      msg: "Ambang basah minimal 5% di atas ambang kering.",
    };
  }
  return null;
}

async function saveConfig(e) {
  e.preventDefault();
  for (const id of Object.values(CFG_FIELDS))
    els[id].removeAttribute("aria-invalid");
  els["config-error"].hidden = true;

  const payload = { ...readForm(), mode: activeCfg().mode };
  const problem = validateConfig(payload);
  if (problem) {
    const input = els[CFG_FIELDS[problem.field]];
    input.setAttribute("aria-invalid", "true");
    els["config-error-text"].textContent = problem.msg;
    els["config-error"].hidden = false;
    input.focus();
    return;
  }
  if (!state.authenticated) {
    openLoginModal();
    return;
  }
  if (!canControl()) {
    notify(
      "Peran Viewer hanya dapat memantau. Diperlukan peran Operator atau Superadmin.",
      "error",
    );
    return;
  }

  const btn = els["btn-save-config"];
  btn.disabled = true;

  try {
    const data = await api("/config", {
      method: "PUT",
      body: payload,
      admin: true,
    });
    state.config = { ...state.config, ...(data.saved || payload) };
    state.configDirty = false;
    hydrateConfigForm(state.config);
    renderOverview();
    const msg = `Kalibrasi tersimpan (${deliveryWord(data.delivery)}).`;
    notify(msg);
    announce(msg);
  } catch (err) {
    if (err.status !== 401) {
      els["config-error-text"].textContent = err.message;
      els["config-error"].hidden = false;
    }
  } finally {
    btn.disabled = false;
  }
}

/* ---------- Database ---------- */

async function fetchDatabase() {
  const seq = ++state.reqSeq.db;
  const table = state.dbTable;
  els["h-db-preview"].textContent = table;
  renderDbTiles(null);
  renderDbPreview([]);
  els["db-empty"].hidden = true;
  els["db-table-wrap"].classList.add("is-loading");
  try {
    const data = await api(
      `/database/status?table=${encodeURIComponent(table)}`,
      { admin: table === "telegram_users" },
    );
    if (seq !== state.reqSeq.db) return;
    els["db-engine-meta"].textContent =
      `${data.engine || NO_DATA} · ${data.database || NO_DATA}`;
    renderDbTiles(data.tables || {});
    renderDbPreview(data.preview_rows || []);
  } catch (err) {
    if (seq !== state.reqSeq.db) return;
    renderDbPreview([]);
    if (err.status === 401 || err.status === 403) {
      els["db-engine-meta"].textContent = "Khusus Superadmin";
      if (err.status === 403) notify(err.message, "error");
      return;
    }
    els["db-engine-meta"].textContent = "Tidak terhubung";
    showPageError(`Database: ${err.message}`);
  } finally {
    if (seq === state.reqSeq.db)
      els["db-table-wrap"].classList.remove("is-loading");
  }
}

let lastDbCounts = null;

function renderDbTiles(counts) {
  if (counts) lastDbCounts = counts;
  const c = lastDbCounts || {};
  const wrap = els["db-tiles"];
  if (wrap.childElementCount !== DB_TABLES.length) {
    wrap.textContent = "";
    for (const name of DB_TABLES) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "db-tile";
      b.dataset.table = name;
      const n = document.createElement("span");
      n.className = "db-tile-name mono";
      n.textContent = name;
      const v = document.createElement("strong");
      v.className = "db-tile-count";
      b.append(n, v);
      b.addEventListener("click", () => {
        state.dbTable = name;
        fetchDatabase();
      });
      wrap.appendChild(b);
    }
  }
  let total = 0;
  [...wrap.children].forEach((b) => {
    const name = b.dataset.table;
    const val = c[name];
    if (isNum(val)) total += Number(val);
    b.querySelector(".db-tile-count").textContent = isNum(val)
      ? Number(val).toLocaleString("id-ID")
      : NO_DATA;
    b.setAttribute("aria-pressed", String(name === state.dbTable));
    b.setAttribute(
      "aria-label",
      `${name}: ${isNum(val) ? val : "belum dimuat"} baris`,
    );
  });
  els["db-total-meta"].textContent = lastDbCounts
    ? `${DB_TABLES.length} tabel · ${total.toLocaleString("id-ID")} baris`
    : NO_DATA;
}

function renderDbPreview(rows) {
  const thead = els["db-thead"];
  const tbody = els["db-tbody"];
  thead.textContent = "";
  tbody.textContent = "";
  els["db-empty"].hidden = rows.length > 0;
  els["db-table-wrap"].hidden = rows.length === 0;
  if (!rows.length) return;

  const cols = Object.keys(rows[0]);
  const hr = document.createElement("tr");
  for (const col of cols) {
    const th = document.createElement("th");
    th.scope = "col";
    th.textContent = col;
    hr.appendChild(th);
  }
  thead.appendChild(hr);

  for (const row of rows) {
    const tr = document.createElement("tr");
    for (const col of cols) {
      const td = document.createElement("td");
      const v = row[col];
      let text;
      if (v === null || v === undefined) text = NO_DATA;
      else if (col.endsWith("_at")) text = fmtTime(v);
      else if (typeof v === "object") text = JSON.stringify(v);
      else text = String(v);
      td.textContent = text;
      td.title = text;
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
}

/* ---------- Live stream & polling ---------- */

function isLiveStreaming() {
  return Boolean(state.streamLive || state.mqttLive);
}

function applyLiveTelemetry(raw) {
  if (!raw || typeof raw !== "object") return;
  const prev = state.telemetry;
  const nowIso = new Date(Date.now() + state.clockOffset).toISOString();
  const next = {
    ...prev,
    ...raw,
    received_at: raw.received_at || nowIso,
  };
  const keyChanged =
    !prev ||
    prev.pump_on !== next.pump_on ||
    prev.safety_locked !== next.safety_locked ||
    prev.mode !== next.mode ||
    prev.soil_status !== next.soil_status ||
    prev.safety_lock_enabled !== next.safety_lock_enabled ||
    prev.max_pump_sec !== next.max_pump_sec;
  const moistureChanged =
    !prev || Number(prev.moisture_pct) !== Number(next.moisture_pct);

  state.telemetry = next;
  state.online = true;

  const nowMs = Date.now();
  if (
    isNum(next.moisture_pct) &&
    (keyChanged || moistureChanged || nowMs - state.lastChartPushAt >= 2000)
  ) {
    state.lastChartPushAt = nowMs;
    const sample = {
      recorded_at: next.received_at,
      moisture_pct: Number(next.moisture_pct),
      adc_raw: Number(next.adc_raw ?? 0),
      soil_status: next.soil_status || "OPTIMAL",
      pump_on: Boolean(next.pump_on),
    };
    const maxLen = Math.max(30, Number(state.range || 60));
    state.readings = [...state.readings, sample].slice(-maxLen);
    if (state.view === "overview") {
      drawChart();
      renderActivity();
    }
  }

  renderConnection();
  renderOverview();
  if (state.view === "calibration") renderCalibration();

  if (keyChanged && !state.statusBusy) {
    window.setTimeout(() => {
      if (!document.hidden && !state.statusBusy) {
        fetchStatus();
        if (state.view === "overview") fetchRecent();
      }
    }, 350);
  }
}

function encodeMqttLen(n) {
  const out = [];
  do {
    let d = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) d |= 128;
    out.push(d);
  } while (n > 0);
  return out;
}

function encodeMqttStr(str) {
  const bytes = new TextEncoder().encode(str);
  return [(bytes.length >> 8) & 255, bytes.length & 255, ...bytes];
}

function closeMqttLive() {
  if (state.mqttPingTimer) {
    window.clearInterval(state.mqttPingTimer);
    state.mqttPingTimer = null;
  }
  if (state.mqttRetryTimer) {
    window.clearTimeout(state.mqttRetryTimer);
    state.mqttRetryTimer = null;
  }
  if (state.mqttWs) {
    try {
      state.mqttWs.onclose = null;
      state.mqttWs.onerror = null;
      state.mqttWs.close();
    } catch {
      // Ignore close errors.
    }
    state.mqttWs = null;
  }
  if (state.mqttLive) {
    state.mqttLive = false;
    schedulePoll();
  }
}

function connectMqttLive() {
  if (!("WebSocket" in window) || document.hidden) return;
  const wsUrl = state.mqtt?.ws_url || "wss://broker.hivemq.com:8884/mqtt";
  const topic =
    state.mqtt?.topic_telemetry || "iot/smartirrigation/esp32-01/telemetry";
  closeMqttLive();

  let ws;
  try {
    ws = new WebSocket(wsUrl, ["mqtt"]);
  } catch {
    return;
  }
  ws.binaryType = "arraybuffer";
  state.mqttWs = ws;
  const decoder = new TextDecoder();

  const scheduleReconnect = () => {
    if (state.mqttPingTimer) {
      window.clearInterval(state.mqttPingTimer);
      state.mqttPingTimer = null;
    }
    state.mqttWs = null;
    if (state.mqttLive) {
      state.mqttLive = false;
      renderConnection();
      schedulePoll();
    }
    if (document.hidden || state.runtime !== "vercel") return;
    if (state.mqttRetryTimer) window.clearTimeout(state.mqttRetryTimer);
    const delay = state.mqttRetryMs;
    state.mqttRetryMs = Math.min(12000, Math.round(state.mqttRetryMs * 1.8));
    state.mqttRetryTimer = window.setTimeout(() => {
      state.mqttRetryTimer = null;
      connectMqttLive();
    }, delay);
  };

  ws.onopen = () => {
    const cid = `sarden-web-${Math.random().toString(16).slice(2, 10)}`;
    const vh = [0, 4, 77, 81, 84, 84, 4, 2, 0, 30];
    const pl = encodeMqttStr(cid);
    ws.send(
      new Uint8Array([
        0x10,
        ...encodeMqttLen(vh.length + pl.length),
        ...vh,
        ...pl,
      ]),
    );
  };

  ws.onmessage = (ev) => {
    const buf = new Uint8Array(ev.data);
    let pos = 0;
    while (pos < buf.length) {
      const header = buf[pos++];
      const type = header >> 4;
      let mul = 1;
      let rem = 0;
      let byte = 0;
      do {
        if (pos >= buf.length) return;
        byte = buf[pos++];
        rem += (byte & 127) * mul;
        mul *= 128;
      } while ((byte & 128) !== 0);
      const end = pos + rem;
      if (end > buf.length) return;

      if (type === 2) {
        const sub = [0, 1, ...encodeMqttStr(topic), 0];
        ws.send(new Uint8Array([0x82, ...encodeMqttLen(sub.length), ...sub]));
      } else if (type === 9) {
        state.mqttLive = true;
        state.mqttRetryMs = 1500;
        renderConnection();
        schedulePoll();
        if (state.mqttPingTimer) window.clearInterval(state.mqttPingTimer);
        state.mqttPingTimer = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(new Uint8Array([0xc0, 0x00]));
          }
        }, 20000);
      } else if (type === 3) {
        const tlen = (buf[pos] << 8) | buf[pos + 1];
        let pStart = pos + 2 + tlen;
        if (((header >> 1) & 3) > 0) pStart += 2;
        if (pStart <= end) {
          try {
            const payload = JSON.parse(
              decoder.decode(buf.subarray(pStart, end)),
            );
            applyLiveTelemetry(payload);
          } catch {
            // Ignore malformed JSON frames.
          }
        }
      }
      pos = end;
    }
  };

  ws.onerror = () => {
    try {
      ws.close();
    } catch {
      // Ignore close errors.
    }
  };
  ws.onclose = scheduleReconnect;
}

function connectStream() {
  if (!("EventSource" in window)) return;
  if (state.eventSource) state.eventSource.close();
  const es = new EventSource(`${API_BASE}/stream`);
  state.eventSource = es;

  es.addEventListener("open", () => {
    state.streamLive = true;
    renderConnection();
    schedulePoll();
  });
  es.addEventListener("error", () => {
    if (state.streamLive) {
      state.streamLive = false;
      renderConnection();
      schedulePoll();
    }
  });
  es.addEventListener("telemetry", (ev) => {
    try {
      applyLiveTelemetry(JSON.parse(ev.data));
    } catch {
      // Ignore malformed frames.
    }
  });
  es.addEventListener("mqtt_status", (ev) => {
    try {
      state.mqtt = JSON.parse(ev.data);
      renderConnection();
      renderOverview();
    } catch {
      // Ignore malformed frames.
    }
  });
  es.addEventListener("event", () => {
    fetchStatus();
    if (state.view === "overview") {
      fetchReadings();
      fetchRecent();
    }
    if (state.view === "history") fetchHistory();
  });
}

function schedulePoll() {
  if (state.pollTimer) window.clearInterval(state.pollTimer);
  const every = isLiveStreaming() ? 8000 : 2000;
  state.pollTimer = window.setInterval(() => {
    if (!state.statusBusy) refreshLive();
  }, every);
}

function redrawCanvases() {
  if (state.view === "overview") {
    drawChart();
    drawOled();
  } else if (state.view === "calibration") {
    drawCalCurve(readForm());
  }
}

/* ---------- Event bindings ---------- */

function bindStudio() {
  bindStation();
  els["btn-top-auth"].addEventListener("click", handleAuthButton);
  els["btn-toggle-password"].addEventListener("click", () =>
    setPasswordVisible(els["login-password"].type === "password"),
  );
  els["login-dialog"].addEventListener("close", clearPassword);
  for (const event of ["keydown", "keyup"]) {
    els["login-password"].addEventListener(event, (e) => {
      els["login-caps"].hidden = !e.getModifierState("CapsLock");
    });
  }
  for (const name of ["login-username", "login-password"]) {
    els[name].addEventListener("input", () => {
      els[name].removeAttribute("aria-invalid");
      els[name + "-error"].hidden = true;
      els["login-error"].hidden = true;
    });
  }
  els["confirm-cancel"].addEventListener("click", () =>
    els["confirm-dialog"].close("no"),
  );
  els["confirm-ok"].addEventListener("click", () =>
    els["confirm-dialog"].close("yes"),
  );
  for (const name of ["pump-lock-chip", "cal-lock-chip"])
    els[name].addEventListener("click", () => {
      if (!state.authenticated) openLoginModal();
      else notify("Peran Viewer hanya memiliki akses pantau.", "error");
    });
  els["btn-open-override"].addEventListener("click", () => {
    if (!state.authenticated) return openLoginModal();
    if (!canControl())
      return notify(
        "Peran Viewer hanya dapat memantau. Diperlukan Operator atau Superadmin.",
        "error",
      );
    els["override-adc-range"].value = state.telemetry?.adc_raw ?? 2200;
    updateOverridePreview();
    els["override-dialog"].showModal();
  });
  els["override-close"].addEventListener("click", () =>
    els["override-dialog"].close(),
  );
  els["btn-open-safety"].addEventListener("click", () => {
    if (!state.authenticated) return openLoginModal();
    if (!canControl())
      return notify(
        "Peran Viewer hanya dapat memantau. Diperlukan Operator atau Superadmin.",
        "error",
      );
    const cfg = activeCfg();
    els["safety-error"].hidden = true;
    els["safety-max-sec"].value = String(cfg.max_pump_sec || 30);
    setSafetyModalUI(cfg.safety_lock_enabled !== false);
    els["safety-dialog"].showModal();
  });
  els["safety-close"].addEventListener("click", () =>
    els["safety-dialog"].close(),
  );
  els["safety-cancel"].addEventListener("click", () =>
    els["safety-dialog"].close(),
  );
  els["safety-dialog"].addEventListener("click", (e) => {
    if (e.target === els["safety-dialog"]) els["safety-dialog"].close();
  });
  els["btn-safety-toggle"].addEventListener("click", () => {
    const next =
      els["btn-safety-toggle"].getAttribute("aria-checked") !== "true";
    setSafetyModalUI(next);
  });
  document.querySelectorAll("[data-safety-sec]").forEach((b) => {
    b.addEventListener("click", () => {
      els["safety-max-sec"].value = b.dataset.safetySec;
      els["safety-error"].hidden = true;
    });
  });
  els["safety-form"].addEventListener("submit", async (e) => {
    e.preventDefault();
    els["safety-error"].hidden = true;
    const enabled =
      els["btn-safety-toggle"].getAttribute("aria-checked") === "true";
    const maxSec = els["safety-max-sec"].valueAsNumber;
    if (
      enabled &&
      (!Number.isFinite(maxSec) ||
        !Number.isInteger(maxSec) ||
        maxSec < 5 ||
        maxSec > 3600)
    ) {
      els["safety-error-text"].textContent =
        "Batas durasi harus bilangan bulat 5 sampai 3600 detik.";
      els["safety-error"].hidden = false;
      els["safety-max-sec"].focus();
      return;
    }
    const payload = { safety_lock_enabled: enabled };
    if (Number.isInteger(maxSec) && maxSec >= 5 && maxSec <= 3600) {
      payload.max_pump_sec = maxSec;
    }
    await sendControl(
      payload,
      enabled
        ? `Kunci pengaman aktif (${payload.max_pump_sec ?? activeCfg().max_pump_sec} dtk)`
        : "Kunci pengaman dimatikan",
    );
  });
  els["btn-attention"].addEventListener("click", () => {
    if (
      state.telemetry?.safety_locked ||
      (state.telemetry && (!state.online || !isFresh()))
    ) {
      location.hash = "ringkasan";
      requestAnimationFrame(() =>
        els[
          state.telemetry.safety_locked ? "alert-safety" : "alert-stale"
        ].scrollIntoView({ block: "center" }),
      );
    } else if (canAdmin() && state.telegramSummary.pending)
      location.hash = "telegram";
    else location.hash = "riwayat";
  });
  const ranges = document.querySelectorAll("[data-range]");
  ranges.forEach((btn) =>
    btn.addEventListener("click", () => {
      ranges.forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
      state.range = Number(btn.dataset.range);
      fetchReadings();
    }),
  );
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      if (state.runtime === "vercel" && !state.mqttWs) connectMqttLive();
      refreshLive(true);
    }
  });
}
function refreshLive(full = false) {
  if (document.hidden) return;
  state.pollTick++;
  fetchStatus();
  const syncDetails = full || isLiveStreaming() || state.pollTick % 3 === 1;
  if (state.view === "overview" && syncDetails) {
    if (full || !isLiveStreaming() || state.readings.length === 0)
      fetchReadings();
    fetchRecent();
  }
  if (state.view === "telegram" && canAdmin() && syncDetails)
    fetchTelegramUsers(true);
  if (state.view === "accounts" && canAdmin() && syncDetails)
    fetchAccounts(true);
}

/* ---------- Akun & Password ---------- */

function hideCreatedCred() {
  state.lastCredText = "";
  if (els["acc-created-box"]) els["acc-created-box"].hidden = true;
  if (els["acc-created-text"]) els["acc-created-text"].textContent = "";
}

function showCreatedCred(title, username, role, password) {
  const line = `Username: ${username} | Peran: ${roleLabel(role)} | Password: ${password}`;
  state.lastCredText = line;
  els["acc-created-title"].textContent = title;
  els["acc-created-text"].textContent = line;
  els["acc-created-box"].hidden = false;
}

function renderAccountView() {
  const authed = state.authenticated;
  const isSuper = canAdmin();
  const isControl = canControl();
  const role = userRole();

  els["acc-role-meta"].textContent = authed
    ? `@${state.user?.username || ""} · ${roleLabel(role)}`
    : "Pengunjung";
  els["acc-locked-card"].hidden = authed;
  els["acc-auth-content"].hidden = !authed;
  els["btn-refresh-acc"].hidden = !isSuper;

  if (!authed) {
    els["pw-change-form"].reset();
    els["pw-change-error"].hidden = true;
    return;
  }

  els["acc-me-username"].textContent =
    state.user?.display_name && state.user.display_name !== state.user.username
      ? `${state.user.display_name} · @${state.user.username}`
      : `@${state.user?.username || ""}`;
  setChip(
    els["acc-me-role"],
    roleLabel(role).toUpperCase(),
    ROLE_TONE[role] || "muted",
  );
  setChip(els["perm-monitor"], "Aktif", "up");
  setChip(
    els["perm-control"],
    isControl ? "Aktif" : "Terkunci",
    isControl ? "up" : "muted",
  );
  setChip(
    els["perm-admin"],
    isSuper ? "Aktif" : "Terkunci",
    isSuper ? "up" : "muted",
  );

  els["acc-stats"].hidden = !isSuper;
  els["acc-add-card"].hidden = !isSuper;
  els["acc-list-card"].hidden = !isSuper;
  els["acc-member-note"].hidden = isSuper;
}

async function fetchAccounts(quiet = false) {
  if (!canAdmin()) return;
  if (quiet && els["acc-list"].classList.contains("is-loading")) return;
  const seq = ++state.reqSeq.accounts;
  if (!quiet) els["acc-list"].classList.add("is-loading");
  try {
    const data = await api("/accounts", { admin: true });
    if (seq !== state.reqSeq.accounts || !canAdmin()) return;
    state.accounts = data.accounts || [];
    const s = data.summary || {
      total: state.accounts.length,
      superadmin: 0,
      operator: 0,
      viewer: 0,
    };
    els["acc-s-total"].textContent = String(s.total);
    els["acc-s-super"].textContent = String(s.superadmin);
    els["acc-s-op"].textContent = String(s.operator);
    els["acc-s-view"].textContent = String(s.viewer);
    els["acc-list-meta"].textContent = `${s.total} akun`;
    renderAccountsList(state.accounts);
  } catch (err) {
    if (seq !== state.reqSeq.accounts) return;
    if (err.status !== 401) notify(err.message, "error");
  } finally {
    if (seq === state.reqSeq.accounts)
      els["acc-list"].classList.remove("is-loading");
  }
}

function renderAccountsList(accounts) {
  const list = els["acc-list"];
  list.replaceChildren();
  els["acc-list-empty"].hidden = accounts.length > 0;
  const selfName = state.user?.username || "";

  for (const acc of accounts) {
    const isSelf = acc.username === selfName;
    const li = document.createElement("li");
    li.className = "person";
    li.dataset.role = acc.role;

    const label = acc.display_name || acc.username;
    const av = document.createElement("span");
    av.className = "avatar";
    av.setAttribute("aria-hidden", "true");
    av.dataset.tone =
      ROLE_TONE[acc.role] === "accent" ? "" : ROLE_TONE[acc.role] || "";
    av.textContent = label.trim().slice(0, 1).toUpperCase() || "A";

    const info = document.createElement("span");
    info.className = "person-info";
    const nm = document.createElement("strong");
    nm.textContent = isSelf ? `${label} (Anda)` : label;
    const sub = document.createElement("span");
    sub.className = "mono";
    const createdStr = acc.created_at ? fmtTime(acc.created_at) : NO_DATA;
    sub.textContent = `@${acc.username} · ${createdStr}`;
    info.append(nm, sub);

    const chip = document.createElement("span");
    chip.className = "chip";
    chip.dataset.tone = ROLE_TONE[acc.role] || "muted";
    chip.textContent = String(acc.role || "").toUpperCase();

    const actions = document.createElement("span");
    actions.className = "person-actions";
    const btn = (text, cls, fn, title) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `btn ${cls}`;
      b.textContent = text;
      if (title) b.title = title;
      b.addEventListener("click", fn);
      actions.appendChild(b);
      return b;
    };

    if (!isSelf) {
      if (acc.role !== "viewer")
        btn("Viewer", "btn-outline", () =>
          patchAccountRole(acc.username, "viewer"),
        );
      if (acc.role !== "operator")
        btn("Operator", "btn-outline", () =>
          patchAccountRole(acc.username, "operator"),
        );
      if (acc.role !== "superadmin")
        btn("Superadmin", "btn-outline", () =>
          patchAccountRole(acc.username, "superadmin"),
        );
      btn("Reset Password", "btn-outline", () =>
        openResetPasswordModal(acc.username, acc.role),
      );
      btn("Hapus", "btn-danger-ghost", () => confirmDeleteAccount(acc));
    } else {
      btn("Ganti Password", "btn-outline", () => {
        els["pw-current"].focus();
        els["pw-current"].scrollIntoView({ block: "center" });
      });
    }

    li.append(av, info, chip, actions);
    list.appendChild(li);
  }
}

async function handlePasswordChange(e) {
  e.preventDefault();
  const btn = els["btn-pw-submit"];
  if (btn.disabled) return;
  els["pw-change-error"].hidden = true;

  const currentPassword = els["pw-current"].value;
  const newPassword = els["pw-new"].value;
  const confirmPassword = els["pw-confirm"].value;

  const fail = (msg, focusId) => {
    els["pw-change-error-text"].textContent = msg;
    els["pw-change-error"].hidden = false;
    if (focusId && els[focusId]) els[focusId].focus();
  };

  if (!currentPassword)
    return fail("Password saat ini wajib diisi.", "pw-current");
  if (newPassword.trim().length < 8)
    return fail("Password baru minimal 8 karakter.", "pw-new");
  if (newPassword !== confirmPassword)
    return fail("Konfirmasi password baru tidak cocok.", "pw-confirm");
  if (newPassword === currentPassword)
    return fail(
      "Password baru harus berbeda dari password saat ini.",
      "pw-new",
    );

  btn.disabled = true;
  btn.setAttribute("aria-busy", "true");
  els["pw-submit-label"].textContent = "Menyimpan…";
  try {
    await api("/auth/password", {
      method: "PUT",
      body: { current_password: currentPassword, new_password: newPassword },
      admin: true,
    });
    els["pw-change-form"].reset();
    for (const id of ["pw-current", "pw-new", "pw-confirm"])
      setPwFieldVisible(id, false);
    notify("Password berhasil diperbarui. Sesi perangkat lain dicabut.");
    announce("Password berhasil diperbarui.");
  } catch (err) {
    fail(err.message, err.status === 401 ? "pw-current" : "pw-new");
  } finally {
    btn.disabled = false;
    btn.removeAttribute("aria-busy");
    els["pw-submit-label"].textContent = "Simpan Password Baru";
  }
}

async function handleAddAccount(e) {
  e.preventDefault();
  const btn = els["btn-acc-add-submit"];
  if (btn.disabled) return;
  els["acc-add-error"].hidden = true;

  const username = els["acc-add-username"].value.trim().toLowerCase();
  const displayName = els["acc-add-name"].value.trim();
  const role = els["acc-add-role"].value;
  const password = els["acc-add-password"].value;

  const fail = (msg, focusId) => {
    els["acc-add-error-text"].textContent = msg;
    els["acc-add-error"].hidden = false;
    if (focusId && els[focusId]) els[focusId].focus();
  };

  if (!/^[a-z0-9][a-z0-9_.-]{2,63}$/.test(username))
    return fail(
      "Username 3–64 karakter: huruf kecil, angka, titik, garis bawah, atau tanda hubung.",
      "acc-add-username",
    );
  if (password.trim().length < 8)
    return fail("Password awal minimal 8 karakter.", "acc-add-password");

  btn.disabled = true;
  btn.setAttribute("aria-busy", "true");
  els["acc-add-submit-label"].textContent = "Menyimpan…";
  try {
    const data = await api("/accounts", {
      method: "POST",
      body: { username, display_name: displayName, role, password },
      admin: true,
    });
    const created = data.account || { username, role };
    els["acc-add-form"].reset();
    els["acc-add-role"].value = "operator";
    setPwFieldVisible("acc-add-password", false);
    showCreatedCred(
      `Akun @${created.username} siap digunakan`,
      created.username,
      created.role,
      password,
    );
    notify(
      `Akun @${created.username} (${roleLabel(created.role)}) ditambahkan.`,
    );
    await fetchAccounts();
  } catch (err) {
    fail(err.message, "acc-add-username");
  } finally {
    btn.disabled = false;
    btn.removeAttribute("aria-busy");
    els["acc-add-submit-label"].textContent = "Tambah Akun";
  }
}

async function patchAccountRole(username, role) {
  try {
    await api(`/accounts/${encodeURIComponent(username)}`, {
      method: "PATCH",
      body: { role },
      admin: true,
    });
    notify(
      `Peran @${username} diubah ke ${roleLabel(role)}. Sesi lamanya dicabut.`,
    );
    await fetchAccounts();
  } catch (err) {
    if (err.status !== 401) notify(err.message, "error");
  }
}

function openResetPasswordModal(username, role) {
  state.resetTarget = username;
  els["reset-pw-sub"].textContent = `@${username} · ${roleLabel(role)}`;
  els["reset-pw-error"].hidden = true;
  els["reset-pw-input"].value = "";
  setPwFieldVisible("reset-pw-input", false);
  els["reset-pw-dialog"].showModal();
  els["reset-pw-input"].focus();
}

async function handleResetPasswordSubmit(e) {
  e.preventDefault();
  const btn = els["btn-reset-pw-submit"];
  if (btn.disabled || !state.resetTarget) return;
  els["reset-pw-error"].hidden = true;

  const password = els["reset-pw-input"].value;
  if (password.trim().length < 8) {
    els["reset-pw-error-text"].textContent =
      "Password baru minimal 8 karakter.";
    els["reset-pw-error"].hidden = false;
    els["reset-pw-input"].focus();
    return;
  }

  btn.disabled = true;
  btn.setAttribute("aria-busy", "true");
  els["reset-pw-submit-label"].textContent = "Menyimpan…";
  const target = state.resetTarget;
  try {
    const data = await api(`/accounts/${encodeURIComponent(target)}`, {
      method: "PATCH",
      body: { password },
      admin: true,
    });
    els["reset-pw-dialog"].close();
    showCreatedCred(
      `Password @${target} diperbarui`,
      target,
      data.account?.role || "viewer",
      password,
    );
    notify(`Password @${target} diperbarui dan sesi lamanya dicabut.`);
  } catch (err) {
    els["reset-pw-error-text"].textContent = err.message;
    els["reset-pw-error"].hidden = false;
  } finally {
    btn.disabled = false;
    btn.removeAttribute("aria-busy");
    els["reset-pw-submit-label"].textContent = "Simpan Password";
  }
}

async function confirmDeleteAccount(acc) {
  if (
    !(await confirmAction(
      `Hapus akun @${acc.username}?`,
      `Peran ${roleLabel(acc.role)} tidak akan bisa login lagi dan semua sesinya langsung dicabut.`,
      "Hapus Akun",
      true,
    ))
  )
    return;
  try {
    await api(`/accounts/${encodeURIComponent(acc.username)}`, {
      method: "DELETE",
      admin: true,
    });
    notify(`Akun @${acc.username} dihapus.`);
    await fetchAccounts();
  } catch (err) {
    if (err.status !== 401) notify(err.message, "error");
  }
}

function bindEvents() {
  window.addEventListener("hashchange", () => {
    const fromDrawer = isDrawerOpen();
    showView(viewFromHash());
    if (fromDrawer) {
      closeDrawer(false);
      const heading = document.querySelector(`#view-${state.view} .view-title`);
      if (heading) {
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
      }
    }
    window.scrollTo({ top: 0 });
  });
  document.querySelectorAll(".nav-item").forEach((a) => {
    a.addEventListener("click", () => {
      if (a.dataset.view === state.view && isDrawerOpen()) closeDrawer(false);
    });
  });
  bindStudio();

  // Sidebar
  els["btn-sidebar-collapse"].addEventListener("click", () => {
    setCollapsed(
      document.documentElement.getAttribute("data-sidebar") !== "collapsed",
    );
  });
  els["btn-menu"].addEventListener("click", openDrawer);
  els["btn-sidebar-close"].addEventListener("click", () => closeDrawer(true));
  els["sb-backdrop"].addEventListener("click", () => closeDrawer(true));
  document.addEventListener("keydown", (e) => {
    if (!isDrawerOpen()) return;
    if (e.key === "Escape") {
      e.preventDefault();
      closeDrawer(true);
    } else if (e.key === "Tab") {
      const f = focusablesIn(els.sidebar);
      if (!f.length) return;
      const first = f[0];
      const last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });
  DESKTOP_MQ.addEventListener("change", (e) => {
    if (e.matches) closeDrawer(false);
  });

  // Theme & auth
  els["btn-theme-toggle"].addEventListener("click", () => {
    applyTheme(
      document.documentElement.getAttribute("data-theme") === "dark"
        ? "light"
        : "dark",
    );
  });
  els["btn-auth-action"].addEventListener("click", handleAuthButton);
  els["btn-tg-open-login"].addEventListener("click", openLoginModal);
  els["btn-close-login"].addEventListener("click", () =>
    els["login-dialog"].close(),
  );
  els["login-dialog"].addEventListener("click", (e) => {
    if (e.target === els["login-dialog"]) els["login-dialog"].close();
  });
  els["login-form"].addEventListener("submit", handleLogin);

  // Page-level
  els["btn-retry-all"].addEventListener("click", () => {
    fetchStatus();
    showView(state.view);
  });
  els["btn-refresh-overview"].addEventListener("click", () => {
    refreshLive(true);
  });

  // Pump controls
  els["btn-mode-auto"].addEventListener("click", () =>
    sendControl({ mode: "AUTO" }, "Mode AUTO dikirim"),
  );
  els["btn-mode-manual"].addEventListener("click", () =>
    sendControl({ mode: "MANUAL" }, "Mode MANUAL dikirim"),
  );
  els["btn-pump-toggle"].addEventListener("click", () => {
    const next = !(state.telemetry && state.telemetry.pump_on);
    sendControl(
      { mode: "MANUAL", pump_on: next },
      next
        ? "Perintah nyalakan pompa dikirim"
        : "Perintah matikan pompa dikirim",
    );
  });
  const reset = () =>
    sendControl({ reset_safety: true }, "Reset kunci dikirim");
  els["btn-reset-safety"].addEventListener("click", reset);
  els["btn-alert-reset"].addEventListener("click", reset);

  els["override-adc-range"].addEventListener("input", updateOverridePreview);
  document.querySelectorAll("[data-override-zone]").forEach((b) => {
    b.addEventListener("click", () => {
      els["override-adc-range"].value = String(
        overrideZoneAdc(b.dataset.overrideZone),
      );
      updateOverridePreview();
    });
  });
  els["btn-apply-override"].addEventListener("click", () => {
    const adc = Number(els["override-adc-range"].value);
    sendControl(
      { override_active: true, override_adc: adc },
      `Override ADC ${adc} dikirim`,
    );
  });
  els["btn-clear-override"].addEventListener("click", () =>
    sendControl({ override_active: false }, "Override dimatikan"),
  );

  // Chart scrub
  const canvas = els["moisture-chart"];
  const idxFromEvent = (e) => {
    const rect = canvas.getBoundingClientRect();
    const padL = 6;
    const padR = 40;
    const frac = clamp(
      (e.clientX - rect.left - padL) / (rect.width - padL - padR),
      0,
      1,
    );
    return Math.round(frac * (state.readings.length - 1));
  };
  canvas.addEventListener("pointermove", (e) => {
    if (!state.readings.length) return;
    const i = idxFromEvent(e);
    if (i !== state.hoverIdx) {
      state.hoverIdx = i;
      drawChart();
    }
  });
  canvas.addEventListener("pointerleave", () => {
    state.hoverIdx = -1;
    drawChart();
  });
  canvas.addEventListener("keydown", (e) => {
    const n = state.readings.length;
    if (!n) return;
    const cur = state.hoverIdx;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      scrubTo(cur < 0 ? 0 : Math.min(n - 1, cur + 1));
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      scrubTo(cur < 0 ? n - 1 : Math.max(0, cur - 1));
    } else if (e.key === "Home") {
      e.preventDefault();
      scrubTo(0);
    } else if (e.key === "End") {
      e.preventDefault();
      scrubTo(n - 1);
    } else if (e.key === "Escape") {
      if (cur >= 0) e.preventDefault();
      scrubTo(-1);
    }
  });
  canvas.addEventListener("blur", () => scrubTo(-1));

  // History
  document.querySelectorAll("[data-export-format]").forEach((b) => {
    b.addEventListener("click", () => {
      state.exportFormat = b.dataset.exportFormat === "csv" ? "csv" : "xlsx";
      document
        .querySelectorAll("[data-export-format]")
        .forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
      syncExportLinks();
    });
  });
  syncExportLinks();
  document.querySelectorAll("[data-event-filter]").forEach((b) => {
    b.addEventListener("click", () => {
      state.eventFilter = b.dataset.eventFilter;
      document
        .querySelectorAll("[data-event-filter]")
        .forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
      fetchEvents();
    });
  });
  els["btn-refresh-history"].addEventListener("click", fetchHistory);

  // Telegram
  els["btn-auto-approve"].addEventListener("click", toggleAutoApprove);
  els["tg-add-form"].addEventListener("submit", addTelegramUser);
  els["btn-tg-broadcast"].addEventListener("click", broadcastTest);
  els["btn-tg-webhook"].addEventListener("click", setWebhook);
  els["btn-refresh-tg"].addEventListener("click", () => fetchTelegramUsers());

  // Calibration
  els["btn-cfg-safety-toggle"].addEventListener("click", () => {
    const next =
      els["btn-cfg-safety-toggle"].getAttribute("aria-checked") !== "true";
    setCfgSafetyUI(next);
    state.configDirty = true;
  });
  for (const id of Object.values(CFG_FIELDS)) {
    els[id].addEventListener("input", () => {
      state.configDirty = true;
      els[id].removeAttribute("aria-invalid");
      renderCalibration();
    });
  }
  document.querySelectorAll("[data-preset]").forEach((b) => {
    b.addEventListener("click", () => {
      const p = PRESETS[b.dataset.preset];
      for (const [k, v] of Object.entries(p)) els[CFG_FIELDS[k]].value = v;
      state.configDirty = true;
      renderCalibration();
    });
  });
  els["btn-reset-form"].addEventListener("click", () => {
    state.configDirty = false;
    hydrateConfigForm(state.config);
  });
  els["config-form"].addEventListener("submit", saveConfig);

  // Database
  els["btn-refresh-db"].addEventListener("click", fetchDatabase);

  // Accounts & Password
  els["btn-acc-open-login"].addEventListener("click", openLoginModal);
  els["btn-refresh-acc"].addEventListener("click", () => fetchAccounts());
  els["pw-change-form"].addEventListener("submit", handlePasswordChange);
  els["acc-add-form"].addEventListener("submit", handleAddAccount);
  els["btn-acc-gen-pw"].addEventListener("click", () => {
    els["acc-add-password"].value = generateRandomPassword(16);
    setPwFieldVisible("acc-add-password", true);
    els["acc-add-password"].focus();
  });
  els["btn-acc-created-close"].addEventListener("click", hideCreatedCred);
  els["btn-acc-copy"].addEventListener("click", async () => {
    if (!state.lastCredText) return;
    try {
      await navigator.clipboard.writeText(state.lastCredText);
      notify("Kredensial disalin ke clipboard.");
    } catch {
      notify("Gagal menyalin otomatis. Pilih teks lalu salin manual.", "error");
    }
  });
  els["reset-pw-form"].addEventListener("submit", handleResetPasswordSubmit);
  els["reset-pw-close"].addEventListener("click", () =>
    els["reset-pw-dialog"].close(),
  );
  els["reset-pw-cancel"].addEventListener("click", () =>
    els["reset-pw-dialog"].close(),
  );
  els["reset-pw-dialog"].addEventListener("click", (e) => {
    if (e.target === els["reset-pw-dialog"]) els["reset-pw-dialog"].close();
  });
  els["btn-reset-gen-pw"].addEventListener("click", () => {
    els["reset-pw-input"].value = generateRandomPassword(16);
    setPwFieldVisible("reset-pw-input", true);
    els["reset-pw-input"].focus();
  });
  document.querySelectorAll(".pw-toggle[data-pw-target]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.pwTarget;
      const input = els[targetId];
      if (!input) return;
      setPwFieldVisible(targetId, input.type === "password");
      input.focus();
    });
  });

  // Resize-aware canvases
  if ("ResizeObserver" in window) {
    let raf = 0;
    const ro = new ResizeObserver(() => {
      window.cancelAnimationFrame(raf);
      raf = window.requestAnimationFrame(redrawCanvases);
    });
    ro.observe(els["chart-wrap"]);
    ro.observe(stage());
    ro.observe(els["cal-canvas"]);
  }

  // Keep the stale banner honest between polls.
  window.setInterval(() => {
    if (!document.hidden) {
      renderConnection();
      renderOverview();
    }
  }, 2000);
}

document.addEventListener("DOMContentLoaded", () => {
  cacheEls();
  setCollapsed(
    document.documentElement.getAttribute("data-sidebar") === "collapsed",
  );
  applyTheme(
    document.documentElement.getAttribute("data-theme") === "dark"
      ? "dark"
      : "light",
  );
  bindEvents();
  updateAuthUI();
  hydrateConfigForm(state.config);
  showView(viewFromHash());
  renderDbTiles(null);
  fetchStatus();
  schedulePoll();
});
