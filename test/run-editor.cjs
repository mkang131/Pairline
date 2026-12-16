const { spawn } = require("node:child_process");
const { existsSync, mkdirSync, mkdtempSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const local = process.env.LOCALAPPDATA ?? "";
const executable = process.argv[2] ?? join(local, "Programs", "Microsoft VS Code", "Code.exe");
if (!existsSync(executable)) throw new Error("Укажите путь к Code.exe аргументом команды npm run test:editor --.");

const build = resolve(".pairline-build");
mkdirSync(build, { recursive: true });
const run = mkdtempSync(join(build, "editor-test-"));
const extension = join(run, "test-extension");
const data = join(run, "data");
mkdirSync(extension);
mkdirSync(join(data, "User"), { recursive: true });
writeFileSync(join(extension, "package.json"), JSON.stringify({
  name: "pairline-test", publisher: "pairline-local", version: "0.0.1", engines: { vscode: "^1.100.0" },
}));
writeFileSync(join(data, "User", "settings.json"), JSON.stringify({
  "telemetry.telemetryLevel": "off",
  "update.mode": "none",
  "workbench.startupEditor": "none",
  "security.workspace.trust.enabled": false,
  "files.hotExit": "onExitAndWindowClose",
}));

const environment = { ...process.env };
delete environment.ELECTRON_RUN_AS_NODE;
const child = spawn(executable, [
  "--disable-extensions", "--new-window", "--skip-welcome", "--skip-release-notes", "--disable-gpu",
  "--user-data-dir", data, "--extensions-dir", join(run, "extensions"),
  `--extensionDevelopmentPath=${extension}`, `--extensionTestsPath=${resolve("test/editor-smoke.cjs")}`,
], { cwd: run, stdio: "inherit", windowsHide: true, env: environment });

const timeout = setTimeout(() => {
  console.error("Extension Development Host не завершил проверку вовремя.");
  process.exitCode = 1;
  child.kill();
}, 55000);
child.on("error", error => { clearTimeout(timeout); console.error(error.message); process.exitCode = 1; });
child.on("exit", code => { clearTimeout(timeout); process.exitCode ??= code ?? 1; });
