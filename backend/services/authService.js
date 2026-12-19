const crypto = require("crypto");

const COOKIE_NAME = "sarden_admin";
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

function getAdminUsername() {
  return process.env.ADMIN_USERNAME || "superadmin";
}

function getAdminPassword() {
  return process.env.ADMIN_PASSWORD || "";
}

function getSessionSecret() {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16) {
    return process.env.SESSION_SECRET;
  }
  return crypto
    .createHash("sha256")
    .update(`${getAdminUsername()}:${getAdminPassword()}:sarden-session-v1`)
    .digest("hex");
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function signToken(username) {
  const payload = Buffer.from(
    JSON.stringify({
      u: username,
      r: "superadmin",
      exp: Date.now() + SESSION_TTL_MS,
    }),
  ).toString("base64url");

  const sig = crypto
    .createHmac("sha256", getSessionSecret())
    .update(payload)
    .digest("base64url");

  return `${payload}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return null;

  const expected = crypto
    .createHmac("sha256", getSessionSecret())
    .update(payload)
    .digest("base64url");

  if (!safeEqual(sig, expected)) return null;

  try {
    const parsed = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    );
    if (!parsed.exp || Date.now() > parsed.exp) return null;
    return { username: parsed.u, role: parsed.r };
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || "";
  const map = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === COOKIE_NAME) map[key] = part.slice(idx + 1).trim();
  }
  return map;
}

function isConfigured() {
  return (
    Boolean(getAdminPassword().trim()) &&
    (!process.env.VERCEL || process.env.SESSION_SECRET?.length >= 32)
  );
}
function getSession(req) {
  if (!isConfigured()) return null;
  const cookies = parseCookies(req);
  return verifyToken(cookies[COOKIE_NAME]);
}

function setSessionCookie(req, res, username) {
  const token = signToken(username);
  const isSecure =
    Boolean(process.env.VERCEL) ||
    req.secure ||
    req.headers["x-forwarded-proto"] === "https";
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (isSecure) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

function clearSessionCookie(res) {
  res.setHeader(
    "Set-Cookie",
    `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
  );
}

function validateCredentials(username, password) {
  return (
    isConfigured() &&
    typeof username === "string" &&
    typeof password === "string" &&
    safeEqual(username, getAdminUsername()) &&
    safeEqual(password || "", getAdminPassword())
  );
}

function requireSuperadmin(req, res, next) {
  const session = getSession(req);
  if (!session) {
    res.status(401).json({
      error: "Akses ditolak. Masuk sebagai Superadmin terlebih dahulu.",
    });
    return;
  }
  req.adminSession = session;
  next();
}

module.exports = {
  isConfigured,
  getSession,
  setSessionCookie,
  clearSessionCookie,
  validateCredentials,
  requireSuperadmin,
};
