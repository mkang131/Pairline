const { spawn, spawnSync } = require("node:child_process");
const { existsSync, mkdirSync, mkdtempSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const local = process.env.LOCALAPPDATA ?? "";
const executable = process.argv[2] ?? join(local, "Programs", "Microsoft VS Code", "Code.exe");
if (!existsSync(executable)) throw new Error("Укажите путь к Code.exe аргументом команды npm run test:editor --.");

const build = resolve(".pairline-build");
mkdirSync(build, { recursive: true });
const run = mkdtempSync(join(build, "editor-test-"));
const data = join(run, "data");
const workspace = join(run, "workspace");
const codex = join(run, "codex.exe");
const events = join(run, "events.jsonl");
mkdirSync(workspace);
mkdirSync(join(data, "User"), { recursive: true });
writeFileSync(join(workspace, "sample.js"), "function clamp(value) {\n  return value;\n}\n");
writeFileSync(join(workspace, "excluded.local.json"), "{}\n");
writeFileSync(events, "");
const compiler = join(process.env.WINDIR ?? "C:/Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
const compile = spawnSync(compiler, ["/nologo", "/target:exe", `/out:${codex}`, resolve("test/fixtures/codex-proxy.cs")], {
  stdio: "inherit", windowsHide: true,
});
if (compile.error || compile.status !== 0) throw compile.error ?? new Error("Не собран тестовый процесс Codex.");

writeFileSync(join(data, "User", "settings.json"), JSON.stringify({
  "telemetry.telemetryLevel": "off",
  "update.mode": "none",
  "workbench.startupEditor": "none",
  "security.workspace.trust.enabled": false,
  "files.hotExit": "onExitAndWindowClose",
  "pairline.codexPath": codex,
  "pairline.debounceMs": 150,
  "pairline.excludedPaths": ["**/*.local.json"],
}));

const environment = {
  ...process.env,
  PAIRLINE_TEST_NODE: process.execPath,
  PAIRLINE_TEST_SERVER: resolve("test/fixtures/app-server.cjs"),
  PAIRLINE_TEST_EVENTS: events,
};
delete environment.ELECTRON_RUN_AS_NODE;
const child = spawn(executable, [
  "--disable-extensions", "--new-window", "--skip-welcome", "--skip-release-notes", "--disable-gpu",
  "--user-data-dir", data, "--extensions-dir", join(run, "extensions"),
  `--extensionDevelopmentPath=${resolve(".")}`, `--extensionTestsPath=${resolve("test/editor-smoke.cjs")}`, workspace,
], { cwd: run, stdio: "inherit", windowsHide: true, env: environment });

const timeout = setTimeout(() => {
  console.error("Extension Development Host не завершил проверку вовремя.");
  process.exitCode = 1;
  child.kill();
}, 55000);
child.on("error", error => { clearTimeout(timeout); console.error(error.message); process.exitCode = 1; });
child.on("exit", code => { clearTimeout(timeout); process.exitCode ??= code ?? 1; });
