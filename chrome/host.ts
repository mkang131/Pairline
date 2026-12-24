import { readdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { CodexClient, SignInRequired } from "../src/codex/client";
import { isRecord } from "../src/suggestions/patch";
import { browserSnapshot } from "./context";
import { validRequest, type ModelListResponse, type Request, type Response } from "./protocol";

declare const PAIRLINE_VERSION: string;

async function bundledCodex(): Promise<string | undefined> {
  if (process.platform !== "win32" || process.arch !== "x64") return;
  const root = join(homedir(), ".vscode", "extensions");
  const names = await readdir(root).catch(() => []);
  const extension = names.filter(name => /^openai\.chatgpt-\d[\d.]*-win32-x64$/.test(name))
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))[0];
  return extension && join(root, extension, "bin", "windows-x86_64", "codex.exe");
}

function send(reply: Response | ModelListResponse): void {
  const data = Buffer.from(JSON.stringify(reply));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(data.length);
  process.stdout.write(Buffer.concat([header, data]));
}

async function main(): Promise<void> {
  const bundled = await bundledCodex();
  let selectedModel = "";
  const client = new CodexClient({
    cwd: join(process.env.LOCALAPPDATA || tmpdir(), "Pairline", "chrome"),
    executablePath: () => process.env.PAIRLINE_CODEX_PATH ?? "",
    preferredExecutable: () => bundled,
    model: () => selectedModel,
    version: PAIRLINE_VERSION,
  });
  let active: { id: number; controller: AbortController } | undefined;
  let queued: Request | undefined;
  let stopping = false;

  // A cancelled turn may close its RPC connection while waiting for Codex to stop.
  // Never start the replacement on that connection until cancellation settles.
  async function drain(): Promise<void> {
    if (stopping || active || !queued) return;
    const request = queued;
    queued = undefined;
    const controller = new AbortController();
    active = { id: request.id, controller };
    selectedModel = request.model ?? "";
    try {
      await suggest(request, controller.signal);
    } finally {
      active = undefined;
      void drain();
    }
  }

  async function suggest(request: Request, signal: AbortSignal): Promise<void> {
    const { id } = request;
    try {
      const edit = await client.suggest(browserSnapshot(request), signal);
      if (!signal.aborted) send({ id, edit });
    } catch (error) {
      if (signal.aborted) return;
      send({ id, error: error instanceof SignInRequired ? "Войдите в Codex через ChatGPT."
        : error instanceof Error && (error.message.startsWith("Codex не успел") || error.message.startsWith("Выбранная модель")) ? error.message
        : "Проверьте подключение к Codex и повторите ввод." });
    }
  }

  async function listModels(): Promise<void> {
    try {
      const models = await client.models();
      if (!stopping) send({ type: "listModels", models: models.map(({ model, displayName }) => ({ model, displayName })) });
    } catch (error) {
      if (!stopping) send({ type: "listModels", error: error instanceof SignInRequired
        ? "Войдите в Codex через ChatGPT." : "Не удалось получить список моделей Codex." });
    }
  }

  let pending: Buffer = Buffer.alloc(0);
  try {
    for await (const chunk of process.stdin) {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4) {
        const size = pending.readUInt32LE();
        if (size === 0 || size > 65536) return;
        if (pending.length < size + 4) break;
        const message: unknown = JSON.parse(pending.toString("utf8", 4, size + 4));
        pending = pending.subarray(size + 4);
        if (isRecord(message) && message.type === "listModels") {
          void listModels();
        } else if (isRecord(message) && typeof message.cancel === "number") {
          if (active && message.cancel === active.id) active.controller.abort();
          if (queued && message.cancel === queued.id) queued = undefined;
        } else if (validRequest(message)) {
          active?.controller.abort();
          queued = message;
          void drain();
        } else if (isRecord(message) && typeof message.id === "number" && Number.isSafeInteger(message.id)) {
          send({ id: message.id, error: "Pairline не смог обработать параметры редактора." });
        }
      }
    }
  } finally {
    stopping = true;
    queued = undefined;
    active?.controller.abort();
    client.dispose();
  }
}

process.stdout.on("error", () => process.stdin.destroy());
void main().catch(() => { process.exitCode = 1; });
