const { randomBytes } = require("node:crypto");
const path = require("node:path");
require("dotenv").config({ path: path.resolve(__dirname, "../backend/.env") });
require("dotenv").config();

function selectDatabase() {
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!url) {
    if (!process.env.DB_NAME) {
      throw new RangeError(
        "Atur DATABASE_URL untuk Neon atau DB_NAME untuk MySQL.",
      );
    }
    return;
  }
  if (!/^postgres(ql)?:\/\//.test(url)) {
    throw new RangeError("DATABASE_URL harus berupa URL PostgreSQL.");
  }
  process.env.DATABASE_URL = url;
  // Use the direct Neon endpoint for schema setup, only when it matches the app database.
  if (process.env.DATABASE_URL_UNPOOLED) {
    const pooled = new URL(url);
    const direct = new URL(process.env.DATABASE_URL_UNPOOLED);
    if (
      !["postgresql:", "postgres:"].includes(direct.protocol) ||
      direct.hostname !== pooled.hostname.replace("-pooler.", ".") ||
      direct.pathname !== pooled.pathname
    ) {
      throw new RangeError(
        "Pastikan kedua URL Neon menunjuk ke database yang sama.",
      );
    }
    process.env.DATABASE_URL = direct.href;
  }
}

async function main() {
  const [action, username = "superadmin", option, ...extra] =
    process.argv.slice(2);
  if (
    !["create", "reset"].includes(action) ||
    extra.length ||
    (option && option !== "--password-stdin")
  ) {
    throw new RangeError(
      "Gunakan node scripts/admin.js create|reset [username] [--password-stdin]",
    );
  }
  selectDatabase();
  const fromStdin = option === "--password-stdin";
  let password;
  if (fromStdin) {
    if (process.stdin.isTTY) {
      throw new RangeError(
        "Salurkan password dari input terlindungi melalui stdin.",
      );
    }
    process.stdin.setEncoding("utf8");
    password = "";
    for await (const chunk of process.stdin) {
      password += chunk;
      if (password.length > 258) {
        throw new RangeError("Password terlalu panjang.");
      }
    }
    password = password.replace(/\r?\n$/, "");
    if (/[\r\n]/.test(password)) {
      throw new RangeError("Masukkan satu password.");
    }
  } else {
    if (!process.stdout.isTTY) {
      throw new RangeError(
        "Buka terminal interaktif atau gunakan --password-stdin.",
      );
    }
    password = randomBytes(24).toString("base64url");
  }
  const db = require("../backend/config/database");
  const { provisionAdmin } = require("../backend/services/authService");
  try {
    const name = await provisionAdmin(action, username, password);
    console.log(
      `Akun ${name} ${action === "create" ? "dibuat" : "diperbarui"} di ${db.engineName}.`,
    );
    if (!fromStdin) console.log("Simpan password ini sekarang:", password);
  } finally {
    await db.close();
  }
}

main().catch((error) => {
  console.error(
    error instanceof RangeError
      ? error.message
      : "Gagal memproses akun. Periksa koneksi dan izin database.",
  );
  process.exitCode = 1;
});
