const fs = require("fs");
const path = require("path");

const srcDir = path.join(__dirname, "..", "web_dashboard");
const outDir = path.join(__dirname, "..", "public");

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
  const from = path.join(srcDir, entry.name);
  const to = path.join(outDir, entry.name);
  if (entry.isFile()) {
    fs.copyFileSync(from, to);
  }
}

console.log(`Built static assets into ${outDir}`);
