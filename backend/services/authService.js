const crypto = require("node:crypto");
const { promisify } = require("node:util");
const db = require("../config/database");

const COOKIE_NAME = "sarden_admin";
const SESSION_TTL_SECONDS = 24 * 60 * 60;
const deriveKey = promisify(crypto.scrypt);
const passwordParams = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const hashVersion = "scrypt-32768-8-3";
const usernamePattern = /^[a-z0-9][a-z0-9_.-]{2,63}$/;

function normalizeUsername(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

async function passwordHash(password) {
  const salt = crypto.randomBytes(16);
  const key = await deriveKey(password, salt, 64, passwordParams);
  return [hashVersion, salt.toString("hex"), key.toString("hex")].join("$");
}

async function matchesPassword(password, encoded) {
  // Perform the same derivation for unknown users.
  const [version, saltHex, keyHex] = (encoded || "").split("$");
  const valid =
    version === hashVersion &&
    /^[0-9a-f]{32}$/.test(saltHex) &&
    /^[0-9a-f]{128}$/.test(keyHex);
  const salt = valid ? Buffer.from(saltHex, "hex") : Buffer.alloc(16);
  const key = await deriveKey(password, salt, 64, passwordParams);
  return valid && crypto.timingSafeEqual(key, Buffer.from(keyHex, "hex"));
}

// Provisioning is available only to local scripts with database access.
async function provisionAdmin(action, name, password) {
  const username = normalizeUsername(name);
  if (!usernamePattern.test(username)) {
    throw new RangeError(
      "Gunakan username 3–64 karakter berupa huruf, angka, titik, garis bawah atau tanda hubung.",
    );
  }
  if (
    typeof password !== "string" ||
    password.trim().length < 15 ||
    password.length > 256
  ) {
    throw new RangeError("Password harus berisi 15–256 karakter.");
  }
  if (!["create", "reset"].includes(action)) {
    throw new RangeError("Gunakan create atau reset.");
  }
  const hash = await passwordHash(password);
  if (action === "create") {
    try {
      await db.query(
        "INSERT INTO dashboard_admins (username, password_hash) VALUES (?, ?)",
        [username, hash],
      );
    } catch (err) {
      if (["23505", "ER_DUP_ENTRY"].includes(err.code)) {
        throw new RangeError("Akun sudah ada. Password tidak diubah.");
      }
      throw err;
    }
  } else {
    // Invalidate every existing session in the same write as the password reset.
    const [result, meta] = await db.query(
      "UPDATE dashboard_admins SET password_hash = ?, session_version = session_version + 1 WHERE username = ?",
      [hash, username],
    );
    if ((db.isPostgres ? meta.rowCount : result.affectedRows) === 0) {
      throw new RangeError("Akun tidak ditemukan.");
    }
  }
  return username;
}

function tokenHash(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function readToken(req) {
  const cookie = (req.headers.cookie || "")
    .split(";")
    .find((part) => part.trim().startsWith(COOKIE_NAME + "="));
  const value = cookie?.trim().slice(COOKIE_NAME.length + 1);
  return value && /^[a-f0-9]{64}$/.test(value) ? value : null;
}

function setCookie(req, res, token) {
  const parts = [
    COOKIE_NAME + "=" + token,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=" + (token ? SESSION_TTL_SECONDS : 0),
  ];
  if (process.env.VERCEL || req.secure) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

async function login(req, res) {
  const { username: name, password } = req.body || {};
  const username = normalizeUsername(name);
  if (
    !usernamePattern.test(username) ||
    typeof password !== "string" ||
    !password ||
    password.length > 256
  ) {
    return null;
  }
  const [rows] = await db.query(
    "SELECT password_hash, session_version FROM dashboard_admins WHERE username = ?",
    [username],
  );
  const account = rows[0];
  if (!(await matchesPassword(password, account?.password_hash))) return null;
  const now = Date.now();
  const token = crypto.randomBytes(32).toString("hex");
  await db.query(
    "DELETE FROM dashboard_sessions WHERE expires_at_ms <= ? OR token_hash = ?",
    [now, tokenHash(readToken(req) || "")],
  );
  await db.query(
    "INSERT INTO dashboard_sessions (token_hash, username, session_version, expires_at_ms) VALUES (?, ?, ?, ?)",
    [
      tokenHash(token),
      username,
      account.session_version,
      now + SESSION_TTL_SECONDS * 1000,
    ],
  );
  setCookie(req, res, token);
  return { username, role: "superadmin" };
}

async function logout(req, res) {
  const token = readToken(req);
  if (token) {
    await db.query("DELETE FROM dashboard_sessions WHERE token_hash = ?", [
      tokenHash(token),
    ]);
  }
  setCookie(req, res, "");
}

async function getSession(req) {
  const token = readToken(req);
  if (!token) return null;
  const [rows] = await db.query(
    `SELECT a.username FROM dashboard_sessions s
      JOIN dashboard_admins a ON a.username = s.username AND a.session_version = s.session_version
      WHERE s.token_hash = ? AND s.expires_at_ms > ?`,
    [tokenHash(token), Date.now()],
  );
  return rows.length
    ? { username: rows[0].username, role: "superadmin" }
    : null;
}

function sessionMiddleware(required) {
  return async function loadAdmin(req, res, next) {
    try {
      req.adminSession = await getSession(req);
    } catch (err) {
      console.error("[AUTH] Session check failed:", err.message);
      return res.status(503).json({
        error: "Sesi tidak dapat diperiksa. Periksa koneksi database.",
      });
    }
    if (required && !req.adminSession) {
      return res.status(401).json({
        error: "Akses ditolak. Masuk sebagai Superadmin terlebih dahulu.",
      });
    }
    next();
  };
}

module.exports = {
  provisionAdmin,
  login,
  logout,
  readSession: sessionMiddleware(false),
  requireSuperadmin: sessionMiddleware(true),
};
