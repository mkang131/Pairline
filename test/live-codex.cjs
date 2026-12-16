const { resolve } = require("node:path");
const { CodexClient } = require("../dist/codex/client");

async function main() {
  const args = process.argv.slice(2);
  const client = new CodexClient({
    cwd: resolve(".pairline-build/live-codex"),
    version: require("../package.json").version,
    executablePath: () => args.find(value => !value.startsWith("--")) ?? "",
    model: () => "",
  });
  try {
    if (!await client.isSignedIn()) {
      if (args.includes("--require-account")) throw new Error("Для живой проверки войдите в Codex через ChatGPT.");
      console.log("Соединение с локальным Codex App Server проверено. Для запроса к модели нужен вход через ChatGPT.");
      return;
    }
    const text = "function load(url, timeoutMs) {\n  return fetch(url, { signal: AbortSignal.timeout(1000) });\n}";
    const start = Date.now();
    const patch = await client.suggest({
      text, uri: "untitled:sample.js", version: 1, language: "javascript", eol: "\n", offset: 0, firstLine: 1, cursor: 28,
      recentChanges: [{ fileLine: 1, removedLength: 0, insertedLength: 11 }],
    }, new AbortController().signal);
    if (!patch) throw new Error("На проверочном примере Codex не вернул подходящую правку.");
    console.log(`Получена структурированная правка Codex за ${Date.now() - start} мс.`);
    console.log(`Codex вернул окна лимитов: ${(await client.rateLimits()).length}.`);
  } finally {
    client.dispose();
  }
}

void main().catch(error => { console.error(error.message); process.exitCode = 1; });
