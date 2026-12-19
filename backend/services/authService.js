const crypto = require("node:crypto");
const { promisify } = require("node:util");
const db = require("../config/database");

const COOKIE_NAME = "sarden_admin";
const SESSION_TTL_SECONDS = 24 * 60 * 60;
const deriveKey = promisify(crypto.scrypt);
const passwordParams = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const hashVersion = "scrypt-32768-8-3";
const usernamePattern = /^[a-z0-9][a-z0-9_.-]{2,63}$/;
const MIN_PASSWORD_LEN = 8;
const MAX_PASSWORD_LEN = 256;
const VALID_ROLES = new Set(["superadmin", "operator", "viewer"]);
const ROLE_LEVEL = { viewer: 1, operator: 2, superadmin: 3 };

class AuthError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function normalizeUsername(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function normalizeRole(value, fallback = null) {
  if (value === undefined || value === null || value === "") return fallback;
  const clean = String(value).trim().toLowerCase();
  if (!VALID_ROLES.has(clean)) {
    throw new RangeError(
      "Peran harus salah satu dari viewer, operator, atau superadmin.",
    );
  }
  return clean;
}

function normalizeDisplayName(value) {
  if (value === undefined || value === null) return null;
  const clean = String(value).trim().slice(0, 120);
  return clean || null;
}

function validatePassword(password) {
  if (
    typeof password !== "string" ||
    password.trim().length < MIN_PASSWORD_LEN ||
    password.length > MAX_PASSWORD_LEN
  ) {
    throw new RangeError(
      `Password harus berisi ${MIN_PASSWORD_LEN}–${MAX_PASSWORD_LEN} karakter.`,
    );
  }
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

async function countSuperadmins() {
  const [rows] = await db.query(
    "SELECT COUNT(*) AS cnt FROM dashboard_admins WHERE role = ?",
    ["superadmin"],
  );
  return Number(rows[0]?.cnt || 0);
}

// Local CLI provisioning (create/reset accounts directly against the database).
async function provisionAdmin(action, name, password, options = {}) {
  const username = normalizeUsername(name);
  if (!usernamePattern.test(username)) {
    throw new RangeError(
      "Gunakan username 3–64 karakter berupa huruf, angka, titik, garis bawah atau tanda hubung.",
    );
  }
  validatePassword(password);
  if (!["create", "reset"].includes(action)) {
    throw new RangeError("Gunakan create atau reset.");
  }
  const role = normalizeRole(
    options.role,
    action === "create" ? "superadmin" : null,
  );
  const displayName =
    options.displayName !== undefined
      ? normalizeDisplayName(options.displayName)
      : undefined;
  const hash = await passwordHash(password);

  if (action === "create") {
    try {
      await db.query(
        "INSERT INTO dashboard_admins (username, password_hash, role, display_name) VALUES (?, ?, ?, ?)",
        [username, hash, role || "superadmin", displayName ?? null],
      );
    } catch (err) {
      if (["23505", "ER_DUP_ENTRY"].includes(err.code)) {
        throw new RangeError("Akun sudah ada. Password tidak diubah.");
      }
      throw err;
    }
  } else {
    // Invalidate every existing session in the same write as the password reset.
    const [result, meta] = role
      ? await db.query(
          "UPDATE dashboard_admins SET password_hash = ?, role = ?, session_version = session_version + 1 WHERE username = ?",
          [hash, role, username],
        )
      : await db.query(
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

async function issueSession(req, res, username, sessionVersion) {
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
      sessionVersion,
      now + SESSION_TTL_SECONDS * 1000,
    ],
  );
  setCookie(req, res, token);
}

async function login(req, res) {
  const { username: name, password } = req.body || {};
  const username = normalizeUsername(name);
  if (
    !usernamePattern.test(username) ||
    typeof password !== "string" ||
    !password ||
    password.length > MAX_PASSWORD_LEN
  ) {
    return null;
  }
  const [rows] = await db.query(
    "SELECT password_hash, role, display_name, session_version FROM dashboard_admins WHERE username = ?",
    [username],
  );
  const account = rows[0];
  if (!(await matchesPassword(password, account?.password_hash))) return null;
  await issueSession(req, res, username, account.session_version);
  return {
    username,
    display_name: account.display_name || null,
    role: VALID_ROLES.has(account.role) ? account.role : "superadmin",
  };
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
    `SELECT a.username, a.role, a.display_name FROM dashboard_sessions s
      JOIN dashboard_admins a ON a.username = s.username AND a.session_version = s.session_version
      WHERE s.token_hash = ? AND s.expires_at_ms > ?`,
    [tokenHash(token), Date.now()],
  );
  if (!rows.length) return null;
  return {
    username: rows[0].username,
    display_name: rows[0].display_name || null,
    role: VALID_ROLES.has(rows[0].role) ? rows[0].role : "superadmin",
  };
}

async function changeOwnPassword(req, res, currentPassword, newPassword) {
  const session = req.adminSession;
  if (!session?.username) {
    throw new AuthError("Masuk terlebih dahulu untuk mengganti password.", 401);
  }
  if (
    typeof currentPassword !== "string" ||
    !currentPassword ||
    currentPassword.length > MAX_PASSWORD_LEN
  ) {
    throw new AuthError("Password saat ini wajib diisi.", 400);
  }
  validatePassword(newPassword);
  if (currentPassword === newPassword) {
    throw new AuthError(
      "Password baru harus berbeda dari password saat ini.",
      400,
    );
  }

  const [rows] = await db.query(
    "SELECT password_hash, role, display_name, session_version FROM dashboard_admins WHERE username = ?",
    [session.username],
  );
  const account = rows[0];
  if (
    !account ||
    !(await matchesPassword(currentPassword, account.password_hash))
  ) {
    throw new AuthError("Password saat ini salah.", 401);
  }

  const hash = await passwordHash(newPassword);
  const nextVersion = Number(account.session_version || 1) + 1;
  await db.query(
    "UPDATE dashboard_admins SET password_hash = ?, session_version = ? WHERE username = ?",
    [hash, nextVersion, session.username],
  );
  await db.query("DELETE FROM dashboard_sessions WHERE username = ?", [
    session.username,
  ]);
  await issueSession(req, res, session.username, nextVersion);
  return {
    username: session.username,
    display_name: account.display_name || null,
    role: VALID_ROLES.has(account.role) ? account.role : "superadmin",
  };
}

async function listAccounts() {
  const [rows] = await db.query(
    `SELECT username, display_name, role, created_at
     FROM dashboard_admins
     ORDER BY CASE role
       WHEN 'superadmin' THEN 1
       WHEN 'operator' THEN 2
       ELSE 3
     END, username ASC`,
  );
  const accounts = rows.map((row) => ({
    username: row.username,
    display_name: row.display_name || null,
    role: VALID_ROLES.has(row.role) ? row.role : "superadmin",
    created_at: row.created_at,
  }));
  const summary = {
    total: accounts.length,
    superadmin: 0,
    operator: 0,
    viewer: 0,
  };
  for (const item of accounts) {
    if (Object.hasOwn(summary, item.role)) summary[item.role]++;
  }
  return { accounts, summary };
}

async function createAccount({
  username: rawName,
  display_name,
  role: rawRole,
  password,
}) {
  const username = normalizeUsername(rawName);
  if (!usernamePattern.test(username)) {
    throw new AuthError(
      "Username 3–64 karakter: huruf kecil, angka, titik, garis bawah, atau tanda hubung.",
      400,
    );
  }
  const role = normalizeRole(rawRole, "viewer");
  const displayName = normalizeDisplayName(display_name);
  validatePassword(password);
  const hash = await passwordHash(password);

  try {
    await db.query(
      "INSERT INTO dashboard_admins (username, password_hash, role, display_name) VALUES (?, ?, ?, ?)",
      [username, hash, role, displayName],
    );
  } catch (err) {
    if (
      ["23505", "ER_DUP_ENTRY"].includes(err.code) ||
      /UNIQUE constraint failed/i.test(String(err.message))
    ) {
      throw new AuthError(`Username "${username}" sudah digunakan.`, 409);
    }
    throw err;
  }

  return { username, display_name: displayName, role };
}

async function updateAccount(targetName, updates, actorUsername) {
  const username = normalizeUsername(targetName);
  if (!usernamePattern.test(username)) {
    throw new AuthError("Username tidak valid.", 400);
  }

  const [rows] = await db.query(
    "SELECT username, role, display_name, session_version FROM dashboard_admins WHERE username = ?",
    [username],
  );
  const existing = rows[0];
  if (!existing) throw new AuthError("Akun tidak ditemukan.", 404);

  const currentRole = VALID_ROLES.has(existing.role)
    ? existing.role
    : "superadmin";
  const nextRole =
    updates.role !== undefined ? normalizeRole(updates.role) : currentRole;
  const nextDisplayName =
    updates.display_name !== undefined
      ? normalizeDisplayName(updates.display_name)
      : existing.display_name || null;

  if (nextRole !== currentRole) {
    if (
      username === normalizeUsername(actorUsername) &&
      nextRole !== "superadmin"
    ) {
      throw new AuthError("Tidak dapat menurunkan peran akun sendiri.", 400);
    }
    if (currentRole === "superadmin" && nextRole !== "superadmin") {
      const totalSuper = await countSuperadmins();
      if (totalSuper <= 1) {
        throw new AuthError("Minimal satu akun Superadmin harus tersisa.", 400);
      }
    }
  }

  let nextHash = null;
  if (updates.password !== undefined && updates.password !== "") {
    validatePassword(updates.password);
    nextHash = await passwordHash(updates.password);
  }

  const revokeSessions = Boolean(nextHash) || nextRole !== currentRole;
  if (nextHash) {
    await db.query(
      `UPDATE dashboard_admins
       SET role = ?, display_name = ?, password_hash = ?, session_version = session_version + 1
       WHERE username = ?`,
      [nextRole, nextDisplayName, nextHash, username],
    );
  } else if (revokeSessions) {
    await db.query(
      `UPDATE dashboard_admins
       SET role = ?, display_name = ?, session_version = session_version + 1
       WHERE username = ?`,
      [nextRole, nextDisplayName, username],
    );
  } else {
    await db.query(
      "UPDATE dashboard_admins SET display_name = ? WHERE username = ?",
      [nextDisplayName, username],
    );
  }

  if (revokeSessions) {
    await db.query("DELETE FROM dashboard_sessions WHERE username = ?", [
      username,
    ]);
  }

  return {
    username,
    display_name: nextDisplayName,
    role: nextRole,
    session_revoked: revokeSessions,
  };
}

async function deleteAccount(targetName, actorUsername) {
  const username = normalizeUsername(targetName);
  if (!usernamePattern.test(username)) {
    throw new AuthError("Username tidak valid.", 400);
  }
  if (username === normalizeUsername(actorUsername)) {
    throw new AuthError(
      "Tidak dapat menghapus akun yang sedang digunakan.",
      400,
    );
  }

  const [rows] = await db.query(
    "SELECT username, role FROM dashboard_admins WHERE username = ?",
    [username],
  );
  const existing = rows[0];
  if (!existing) throw new AuthError("Akun tidak ditemukan.", 404);

  if (existing.role === "superadmin") {
    const totalSuper = await countSuperadmins();
    if (totalSuper <= 1) {
      throw new AuthError("Minimal satu akun Superadmin harus tersisa.", 400);
    }
  }

  await db.query("DELETE FROM dashboard_sessions WHERE username = ?", [
    username,
  ]);
  await db.query("DELETE FROM dashboard_admins WHERE username = ?", [username]);
  return { deleted: username };
}

function sessionMiddleware(minRole) {
  return async function loadAdmin(req, res, next) {
    try {
      req.adminSession = await getSession(req);
    } catch (err) {
      console.error("[AUTH] Session check failed:", err.message);
      return res.status(503).json({
        error: "Sesi tidak dapat diperiksa. Periksa koneksi database.",
      });
    }
    if (!minRole) return next();
    if (!req.adminSession) {
      return res.status(401).json({
        error: "Akses ditolak. Masuk terlebih dahulu.",
      });
    }
    const userLevel = ROLE_LEVEL[req.adminSession.role] || 0;
    const neededLevel = ROLE_LEVEL[minRole] || 0;
    if (userLevel < neededLevel) {
      const msg =
        minRole === "superadmin"
          ? "Akses ditolak. Fitur ini khusus Superadmin."
          : "Akses ditolak. Diperlukan peran Operator atau Superadmin.";
      return res.status(403).json({ error: msg });
    }
    next();
  };
}

module.exports = {
  AuthError,
  VALID_ROLES,
  provisionAdmin,
  login,
  logout,
  changeOwnPassword,
  listAccounts,
  createAccount,
  updateAccount,
  deleteAccount,
  readSession: sessionMiddleware(null),
  requireAuth: sessionMiddleware("viewer"),
  requireOperator: sessionMiddleware("operator"),
  requireSuperadmin: sessionMiddleware("superadmin"),
};
