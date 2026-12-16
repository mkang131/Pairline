import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, isAbsolute, join } from "node:path";

export async function findCodex(configuredPath: string, preferredPath?: string): Promise<string> {
  if (configuredPath) {
    if (isAbsolute(configuredPath) && await isExecutable(configuredPath)) return configuredPath;
    throw new Error("Укажите абсолютный путь к исполняемому файлу Codex в настройке pairline.codexPath.");
  }
  if (preferredPath && isAbsolute(preferredPath) && await isExecutable(preferredPath)) return preferredPath;

  const windows = process.platform === "win32";
  const npmDirectory = windows && process.env.APPDATA ? join(process.env.APPDATA, "npm") : undefined;
  const path = (process.env.PATH ?? "").split(delimiter).map(directory => directory.replace(/^"|"$/g, ""));
  const directories = new Set(npmDirectory ? [npmDirectory, ...path] : path);
  for (const directory of directories) {
    if (!isAbsolute(directory)) continue;
    const direct = join(directory, windows ? "codex.exe" : "codex");
    if (await isExecutable(direct)) return direct;
    if (windows) {
      const npmBinary = findNpmBinary(directory);
      if (npmBinary && await isExecutable(npmBinary)) return npmBinary;
    }
  }
  throw new Error("Codex CLI не найден. Установите его или задайте путь к codex.exe в pairline.codexPath.");
}

function findNpmBinary(directory: string): string | undefined {
  if (process.arch !== "x64" && process.arch !== "arm64") return undefined;
  const triple = process.arch === "x64" ? "x86_64-pc-windows-msvc" : "aarch64-pc-windows-msvc";
  try {
    const resolve = createRequire(join(directory, "node_modules", "@openai", "codex", "package.json"));
    const nativePackage = resolve.resolve(`@openai/codex-win32-${process.arch}/package.json`);
    return join(dirname(nativePackage), "vendor", triple, "bin", "codex.exe");
  } catch {
    return undefined;
  }
}

async function isExecutable(path: string): Promise<boolean> {
  if (process.platform === "win32" && !path.toLowerCase().endsWith(".exe")) return false;
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
