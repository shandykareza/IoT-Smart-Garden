// Exercise the Express routes without reading local credentials, opening a real
// database connection, contacting Telegram, or publishing to an MQTT broker.
const { test } = require("node:test");
const { once } = require("node:events");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const mem = new DatabaseSync(":memory:");
mem.function("NOW", () => new Date().toISOString());
// Keep the UTC offset on timestamps, as PostgreSQL TIMESTAMPTZ does.
const schema = readFileSync(
  path.join(__dirname, "../backend/database/schema.postgres.sql"),
  "utf8",
)
  .replaceAll("BIGSERIAL PRIMARY KEY", "INTEGER PRIMARY KEY")
  .replaceAll("DEFAULT NOW()", "DEFAULT (NOW())");
mem.exec(schema);
const db = {
  engineName: "In-memory",
  isPostgres: true,
  async query(sql, p = []) {
    const statement = mem.prepare(sql.replace(/(\w+)::date/g, "DATE($1)"));
    const rows = statement.all(...p);
    const { n } = mem.prepare("SELECT changes() AS n").get();
    return [rows, { rowCount: n }];
  },
};
function override(path, value) {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports: value };
}
override("../backend/config/database", db);
override(
  require.resolve("dotenv", { paths: [path.join(__dirname, "../backend")] }),
  { config() {} },
);
Object.assign(process.env, {
  VERCEL: "1",
  TELEGRAM_WEBHOOK_SECRET: randomUUID(),
  TELEGRAM_BOT_TOKEN: "example",
  TELEGRAM_SUPERADMIN_CHAT_ID: "100001",
  DEVICE_ID: "esp32-irrigation-01",
  DEVICE_API_KEY: randomUUID(),
});
const tg = require("../backend/services/telegramService");
const sent = [];
tg.callApi = async (method, data) => {
  sent.push([method, data]);
  return {};
};
const { provisionAdmin } = require("../backend/services/authService");
const app = require("../api/index.js");
test("Vercel dashboard, Telegram registration, permissions and device delivery", async (t) => {
  const server = app.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
    mem.close();
  });
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port + "/api";
  let cookie = "";
  const req = async (
    path,
    status = 200,
    body,
    extra = {},
    method = body ? "POST" : "GET",
  ) => {
    const res = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json", Cookie: cookie, ...extra },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    assert.equal(res.status, status, path + " " + (data.error || res.status));
    if (res.headers.has("set-cookie"))
      cookie = res.headers.get("set-cookie").split(";")[0];
    return data;
  };
  const secret = {
    "X-Telegram-Bot-Api-Secret-Token": process.env.TELEGRAM_WEBHOOK_SECRET,
  };
  const device = { "x-device-key": process.env.DEVICE_API_KEY };
  const bot = (id, text, group = false) =>
    req(
      "/telegram/webhook",
      200,
      {
        message: {
          chat: { id: group ? -9988 : id, type: group ? "group" : "private" },
          from: { id, first_name: "Fixture" },
          text,
        },
      },
      secret,
    );
  await req("/telegram/users", 401);
  await req("/database/status?table=telegram_users", 401);
  await req("/control", 401, { pump_on: true });
  await req("/ingest", 401, {});
  await req("/telegram/webhook", 401, {});
  const password = randomUUID();
  const credentials = { username: "example", password };
  await req("/auth/login", 401, credentials);
  await assert.rejects(
    provisionAdmin("create", "example", "short"),
    RangeError,
  );
  await provisionAdmin("create", "example", password);
  await assert.rejects(
    provisionAdmin("create", "example", randomUUID()),
    /UNIQUE|sudah ada/,
  );
  const { password_hash: hash } = mem
    .prepare("SELECT password_hash FROM dashboard_admins")
    .get();
  assert(hash.startsWith("scrypt-") && !hash.includes(password));
  await req("/auth/login", 401, { username: "example", password: "wrong" });
  const loggedIn = await req("/auth/login", 200, credentials);
  assert.deepEqual(loggedIn.user, {
    username: "example",
    display_name: null,
    role: "superadmin",
  });
  const issued = cookie;
  assert.equal(issued.split("=")[1].length, 64);
  const stored = mem.prepare("SELECT token_hash FROM dashboard_sessions").get();
  assert(stored.token_hash !== issued.split("=")[1]);
  const preview = await req("/database/status?table=dashboard_admins");
  assert(!Object.hasOwn(preview.tables, "dashboard_admins"));
  assert(!JSON.stringify(preview).includes(hash));
  assert(!Object.hasOwn(preview.tables, "dashboard_sessions"));
  assert.equal((await req("/status")).authenticated, true);
  assert((await req("/auth/me")).authenticated);
  await req("/control", 400, { pump_on: "false" });
  await req("/telegram/users", 400, { chat_id: "-99999", role: "operator" });
  await req(
    "/telegram/set-webhook",
    200,
    {},
    { "x-forwarded-host": "dashboard.test", "x-forwarded-proto": "https" },
  );
  assert(
    sent.some(
      ([method, body]) =>
        method === "setWebhook" &&
        body.url === "https://dashboard.test/api/telegram/webhook" &&
        body.secret_token === process.env.TELEGRAM_WEBHOOK_SECRET,
    ),
  );
  console.log("auth & endpoint gates OK");
  await Promise.all([bot(123456, "/start"), bot(123456, "/start")]);
  assert(
    sent.some(
      ([method, body]) =>
        method === "sendMessage" &&
        body.chat_id === "123456" &&
        body.text.includes("123456"),
    ),
  );
  await bot(789012, null);
  const list = async () => (await req("/telegram/users?brief=1")).users;
  const role = async (id) =>
    (await list()).find((u) => u.chat_id === String(id))?.role;
  assert.equal((await list()).length, 3);
  assert.equal(await role(123456), "pending");
  assert.equal(await role(789012), "pending");
  await req(
    "/telegram/settings",
    200,
    { auto_approve_viewer: true },
    {},
    "PUT",
  );
  await bot(400001, "/start");
  assert.equal(await role(400001), "viewer");
  assert.equal((await req("/status")).telegram.pending, 2);
  await bot(400001, "/pompa_on");
  await bot(123456, "/pompa_on");
  const pending = () =>
    mem.prepare("SELECT * FROM device_commands WHERE status='pending'").all()
      .length;
  assert.equal(pending(), 0);
  await req("/telegram/users/123456", 200, { role: "operator" }, {}, "PATCH");
  await bot(123456, "/pompa_on", true);
  assert.equal(pending(), 0);
  await bot(123456, "/pompa_on");
  assert.equal(pending(), 1);
  await req("/telegram/users/123456", 200, { role: "blocked" }, {}, "PATCH");
  await bot(123456, "/start");
  assert.equal(await role(123456), "blocked");
  await req("/telegram/users", 201, {
    chat_id: "123123",
    role: "operator",
    first_name: "Test",
  });
  await req(
    "/telegram/users/123123",
    200,
    { notify_enabled: false },
    {},
    "PATCH",
  );
  await req("/telegram/users/123123", 200, undefined, {}, "DELETE");
  assert.equal(await role(123123), undefined);
  console.log(
    "Telegram registration, permissions, repeat update, approval, block, manual CRUD OK",
  );
  const sample = {
    device_id: process.env.DEVICE_ID,
    moisture_pct: 35,
    pump_on: true,
    pump_run_sec: 8,
    uptime_sec: 1234,
    adc_raw: 2555,
    soil_status: "KERING",
  };
  const result = await req("/ingest", 200, sample, device);
  assert.equal(result.command.pump_on, true);
  await req("/control", 200, { pump_on: true });
  mem.exec(
    "UPDATE device_commands SET created_at='2000-01-01T00:00:00Z' WHERE status='pending'",
  );
  assert.equal((await req("/ingest", 200, sample, device)).command, null);
  assert.equal(
    mem
      .prepare(
        "SELECT COUNT(*) AS n FROM device_commands WHERE status='expired'",
      )
      .get().n,
    1,
  );
  await req("/control", 200, { pump_on: false });
  const service = require("../backend/services/irrigationService");
  const claims = await Promise.all([
    service.popPendingCommands(),
    service.popPendingCommands(),
  ]);
  assert.equal(claims.filter((item) => item.pump_on === false).length, 1);
  const status = await req("/status");
  assert(status.database_connected, status.database_error);
  assert.equal(status.stats.avg_moisture_today, 35);
  assert.equal(status.telemetry.pump_run_sec, 8);
  assert.equal(status.telemetry.uptime_sec, 1234);
  assert.equal((await req("/readings")).length, 2);
  const csvRes = await fetch(base + "/readings/export?format=csv&limit=10");
  assert.equal(csvRes.status, 200);
  const csvText = await csvRes.text();
  assert(csvText.includes("kelembapan_tanah_pct"));
  assert(csvText.includes("adc_raw"));
  const xlsxRes = await fetch(base + "/readings/export?format=xlsx&limit=10");
  assert.equal(xlsxRes.status, 200);
  const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());
  assert.equal(xlsxBuf.subarray(0, 2).toString("utf8"), "PK");
  const evXlsxRes = await fetch(
    base + "/events/export?category=all&format=xlsx",
  );
  assert.equal(evXlsxRes.status, 200);
  assert.equal(
    Buffer.from(await evXlsxRes.arrayBuffer())
      .subarray(0, 2)
      .toString("utf8"),
    "PK",
  );
  assert.equal((await req("/events")).rows.length, 1);
  assert.equal((await req("/sessions")).length, 1);
  await req("/auth/logout", 200, {});
  assert.equal((await req("/auth/me")).authenticated, false);
  cookie = issued;
  await req("/telegram/users", 401);
  await req("/auth/login", 200, credentials);
  mem.exec("UPDATE dashboard_sessions SET expires_at_ms=0");
  assert.equal((await req("/auth/me")).authenticated, false);
  await req("/auth/login", 200, credentials);
  const changed = randomUUID();
  await provisionAdmin("reset", "example", changed);
  await req("/control", 401, { pump_on: true });
  assert.equal((await req("/auth/me")).authenticated, false);
  await req("/auth/login", 401, credentials);
  await req("/auth/login", 200, { username: "example", password: changed });

  // Own password change (Superadmin): wrong current rejected, valid change rotates session & revokes old token
  const superOldCookie = cookie;
  await req(
    "/auth/password",
    401,
    {
      current_password: "wrong-password",
      new_password: "new-super-password-1",
    },
    {},
    "PUT",
  );
  await req(
    "/auth/password",
    400,
    { current_password: changed, new_password: "1234567" },
    {},
    "PUT",
  );
  const superNewPass = "SuperBaru2026!";
  await req(
    "/auth/password",
    200,
    { current_password: changed, new_password: superNewPass },
    {},
    "PUT",
  );
  assert.notEqual(cookie, superOldCookie);
  assert.equal((await req("/auth/me")).authenticated, true);
  const superCurrentCookie = cookie;
  cookie = superOldCookie;
  assert.equal((await req("/auth/me")).authenticated, false);
  cookie = superCurrentCookie;

  // Superadmin creates Operator & Viewer dashboard accounts
  await req("/accounts", 201, {
    username: "op_kebun",
    display_name: "Operator Kebun",
    role: "operator",
    password: "OperatorPass2026",
  });
  await req("/accounts", 201, {
    username: "tamu_view",
    display_name: "Tamu Pantau",
    role: "viewer",
    password: "ViewerPass2026",
  });
  await req("/accounts", 409, {
    username: "op_kebun",
    role: "viewer",
    password: "AnotherPass2026",
  });
  const accList = await req("/accounts");
  assert.equal(accList.summary.total, 3);
  assert.equal(accList.summary.superadmin, 1);
  assert.equal(accList.summary.operator, 1);
  assert.equal(accList.summary.viewer, 1);
  assert(!JSON.stringify(accList).includes("scrypt-"));

  // Self-demote & self-delete protections
  await req("/accounts/example", 400, { role: "operator" }, {}, "PATCH");
  await req("/accounts/example", 400, undefined, {}, "DELETE");

  // Viewer permissions: monitoring + own password change OK; control/config/telegram/accounts -> 403
  await req("/auth/logout", 200, {});
  const viewerLogin = await req("/auth/login", 200, {
    username: "tamu_view",
    password: "ViewerPass2026",
  });
  assert.equal(viewerLogin.user.role, "viewer");
  assert.equal((await req("/status")).user.role, "viewer");
  await req("/control", 403, { pump_on: true });
  await req(
    "/config",
    403,
    {
      dry_threshold: 40,
      wet_threshold: 55,
      adc_dry: 3318,
      adc_wet: 1149,
      max_pump_sec: 30,
      mode: "AUTO",
    },
    {},
    "PUT",
  );
  await req("/telegram/users", 403);
  await req("/accounts", 403);
  await req("/database/status?table=telegram_users", 403);
  await req(
    "/auth/password",
    200,
    { current_password: "ViewerPass2026", new_password: "ViewerBaru2026" },
    {},
    "PUT",
  );
  const viewerCookie = cookie;

  // Operator permissions: control & config OK; telegram & accounts -> 403
  await req("/auth/logout", 200, {});
  const opLogin = await req("/auth/login", 200, {
    username: "op_kebun",
    password: "OperatorPass2026",
  });
  assert.equal(opLogin.user.role, "operator");
  await req("/control", 200, { mode: "AUTO" });
  const safetyOff = await req("/control", 200, {
    safety_lock_enabled: false,
    max_pump_sec: 120,
  });
  assert.equal(safetyOff.command.safety_lock_enabled, false);
  assert.equal(safetyOff.command.reset_safety, true);
  assert.equal(safetyOff.command.max_pump_sec, 120);
  assert.equal(safetyOff.config.safety_lock_enabled, false);
  assert.equal(safetyOff.config.max_pump_sec, 120);
  const ingestSafety = await req("/ingest", 200, sample, device);
  assert.equal(ingestSafety.command.safety_lock_enabled, false);
  assert.equal(ingestSafety.command.max_pump_sec, 120);
  assert.equal(ingestSafety.config.safety_lock_enabled, false);
  await req("/control", 400, { safety_lock_enabled: "false" });
  await req("/control", 400, { max_pump_sec: 9999 });
  const cfgOn = await req(
    "/config",
    200,
    {
      dry_threshold: 40,
      wet_threshold: 55,
      adc_dry: 3318,
      adc_wet: 1149,
      max_pump_sec: 600,
      safety_lock_enabled: true,
      mode: "AUTO",
    },
    {},
    "PUT",
  );
  assert.equal(cfgOn.saved.safety_lock_enabled, true);
  assert.equal(cfgOn.saved.max_pump_sec, 600);
  await req("/telegram/users", 403);
  await req("/accounts", 403);
  await req("/database/status?table=telegram_users", 403);
  const opCookie = cookie;

  // Superadmin promotes Viewer -> Operator (revoking old Viewer session), resets Operator password, deletes accounts
  await req("/auth/logout", 200, {});
  await req("/auth/login", 200, {
    username: "example",
    password: superNewPass,
  });
  await req("/accounts/tamu_view", 200, { role: "operator" }, {}, "PATCH");
  await req(
    "/accounts/op_kebun",
    200,
    { password: "OpResetPass2026" },
    {},
    "PATCH",
  );
  const superCookieAfter = cookie;
  cookie = viewerCookie;
  assert.equal((await req("/auth/me")).authenticated, false);
  cookie = opCookie;
  assert.equal((await req("/auth/me")).authenticated, false);
  cookie = superCookieAfter;
  await req("/accounts/tamu_view", 200, undefined, {}, "DELETE");
  await req("/accounts/op_kebun", 200, undefined, {}, "DELETE");
  assert.equal((await req("/accounts")).summary.total, 1);

  await req("/auth/logout", 200, {});
  await assert.rejects(provisionAdmin("reset", "absent", changed), RangeError);
  process.env.TELEGRAM_WEBHOOK_SECRET = "";
  await req("/telegram/webhook", 401, {});
  process.env.DEVICE_API_KEY = "";
  await req("/ingest", 503, sample);
  console.log(
    "Vercel mode, RBAC accounts, password change, delivery, telemetry, history and logout OK",
  );
});
