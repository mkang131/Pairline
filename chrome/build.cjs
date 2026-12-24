const { build } = require("esbuild");
const { copyFileSync, mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { createHash } = require("node:crypto");
const manifest = require("./manifest.json");

async function main() {
  const target = resolve(".pairline-build/chrome");
  const extension = join(target, "extension");
  const host = join(target, "host");
  mkdirSync(extension, { recursive: true });
  mkdirSync(host, { recursive: true });
  await build({
    entryPoints: ["worker", "editor", "content", "options"].map(name => join(__dirname, name + ".ts")),
    outdir: extension, bundle: true, target: "chrome120", format: "iife",
  });
  await build({
    entryPoints: [join(__dirname, "host.ts")], outfile: join(host, "host.cjs"),
    bundle: true, platform: "node", target: "node22",
    define: { PAIRLINE_VERSION: JSON.stringify(manifest.version) },
  });
  copyFileSync(join(__dirname, "manifest.json"), join(extension, "manifest.json"));
  copyFileSync(join(__dirname, "options.html"), join(extension, "options.html"));
  copyFileSync(join(__dirname, "launcher.cs"), join(host, "launcher.cs"));
  copyFileSync(join(__dirname, "install.ps1"), join(target, "install.ps1"));
  const id = createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex")
    .slice(0, 32).replace(/./g, digit => String.fromCharCode(97 + parseInt(digit, 16)));
  writeFileSync(join(host, "manifest.json"), JSON.stringify({
    name: "com.pairline.codex", description: "Pairline for Chrome",
    path: "pairline.exe", type: "stdio", allowed_origins: ["chrome-extension://" + id + "/"],
  }, null, 2));
  console.log("Pairline Chrome " + manifest.version + " · " + id + " · " + target);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
