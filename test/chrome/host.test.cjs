const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn, execFileSync } = require("node:child_process");
const { join, resolve } = require("node:path");
const { mkdtempSync, writeFileSync, readFileSync, copyFileSync } = require("node:fs");
const { once } = require("node:events");

const build = resolve(".pairline-build/chrome/host");
const request = {
  id: 1, code: "  return value;", cursor: 15, language: "python",
  problem: "Формат ввода\nОдно число\nФормат вывода\nОтвет",
};

function frame(message) {
  const data = Buffer.from(JSON.stringify(message));
  const size = Buffer.alloc(4);
  size.writeUInt32LE(data.length);
  return Buffer.concat([size, data]);
}

test("native host validates, cancels and forwards the task to Codex", { timeout: 20000 }, async t => {
  const folder = mkdtempSync(resolve(".pairline-build/native-"));
  const events = join(folder, "events.jsonl");
  const compiler = join(process.env.WINDIR, "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
  const codex = join(folder, "codex.exe");
  const launcher = join(folder, "pairline.exe");
  for (const [source, target] of [
    [resolve("test/fixtures/codex-proxy.cs"), codex], [join(build, "launcher.cs"), launcher],
  ]) execFileSync(compiler, ["/nologo", "/target:exe", "/out:" + target, source]);
  writeFileSync(join(folder, "node-path.txt"), process.execPath);
  copyFileSync(join(build, "host.cjs"), join(folder, "host.cjs"));
  const child = spawn(launcher, [], {
    windowsHide: true,
    env: { ...process.env, LOCALAPPDATA: folder, PAIRLINE_CODEX_PATH: codex,
      PAIRLINE_TEST_NODE: process.execPath, PAIRLINE_TEST_SERVER: resolve("test/fixtures/app-server.cjs"),
      PAIRLINE_TEST_EVENTS: events },
  });
  t.after(() => child.kill());
  const stream = child.stdout[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0);
  async function nextReply() {
    while (buffer.length < 4 || buffer.length < buffer.readUInt32LE() + 4) {
      const { value, done } = await stream.next();
      assert.equal(done, false);
      buffer = Buffer.concat([buffer, value]);
    }
    const end = buffer.readUInt32LE() + 4;
    const reply = JSON.parse(buffer.subarray(4, end).toString());
    buffer = buffer.subarray(end);
    return reply;
  }
  child.stdin.write(frame({ type: "listModels" }));
  const catalog = await nextReply();
  assert.equal(catalog.type, "listModels");
  assert.deepEqual(catalog.models, [
    { model: "test-light", displayName: "Test Light" }, { model: "test-power", displayName: "Test Power" },
  ]);
  const message = frame(request);
  child.stdin.write(message.subarray(0, 3));
  child.stdin.write(Buffer.concat([message.subarray(3), frame({ cancel: 1 }),
    frame({ ...request, id: 2, cursor: -1 }), frame({ ...request, id: 3, url: "private" })]));
  const invalid = await nextReply();
  assert.equal(invalid.id, 2);
  assert.match(invalid.error, /параметры редактора/);
  const result = await nextReply();
  assert.equal(result.id, 3);
  assert.equal(result.edit.after, "Math.min(\n    value, limit)");
  child.stdin.write(frame({ ...request, id: 4, problem: undefined }));
  assert.equal((await nextReply()).id, 4);
  const problem = "Начало" + "я".repeat(7989) + "Конец";
  const code = "ю".repeat(3985) + "\n  return value;";
  child.stdin.write(frame({ ...request, id: 5, code, cursor: code.length, problem, insertOnly: true }));
  const longReply = await nextReply();
  assert.equal(longReply.id, 5);
  assert.equal(longReply.edit.start, code.lastIndexOf("value"));
  const manyLines = "x\n".repeat(2000) + "  return value;";
  child.stdin.write(frame({ ...request, id: 6, code: manyLines, cursor: manyLines.length, problem }));
  const lineReply = await nextReply();
  assert.equal(lineReply.edit.start, manyLines.lastIndexOf("value"));
  // A cancelled, unresponsive Codex turn closes its connection after 1.5s.
  // The replacement must wait and run on a new connection, not be killed by the old one.
  const hungCode = "// slow-cancel\n  return value;";
  child.stdin.write(frame({ ...request, id: 7, code: hungCode, cursor: hungCode.length }));
  const deadline = Date.now() + 5000;
  while (!readFileSync(events, "utf8").includes("slow-cancel")) {
    assert.ok(Date.now() < deadline, "Expected unresponsive turn to start");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const freshCode = "// slow-new\n  return value;";
  child.stdin.write(Buffer.concat([frame({ cancel: 7 }),
    frame({ ...request, id: 8, code: freshCode, cursor: freshCode.length })]));
  const recovered = await nextReply();
  assert.equal(recovered.id, 8);
  assert.equal(recovered.edit?.after, "Math.min(\n    value, limit)");
  child.stdin.write(frame({ ...request, id: 9, model: "test-power" }));
  assert.equal((await nextReply()).id, 9);
  child.stdin.write(frame({ ...request, id: 10, model: "unavailable-model" }));
  const unavailable = await nextReply();
  assert.equal(unavailable.id, 10);
  assert.match(unavailable.error, /Выбранная модель недоступна/);
  child.stdin.end();
  assert.equal((await once(child, "exit"))[0], 0);
  const eventsLog = readFileSync(events, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const turns = eventsLog.filter(event => event.method === "turn/start");
  assert.equal(turns.length, 7);
  assert.ok(eventsLog.some(event => event.method === "thread/start" && event.model === "test-power"));
  assert.match(turns[4].input.excerpt.join("\n"), /slow-cancel/);
  assert.match(turns[5].input.excerpt.join("\n"), /slow-new/);
  assert.match(turns[2].input.problem, /^Начало.*Конец$/s);
  assert.equal(turns[2].input.cursor.column, 16);
  assert.ok(Buffer.byteLength(JSON.stringify(turns[2].input)) <= 24000);
  assert.ok(Buffer.byteLength(JSON.stringify(turns[3].input)) <= 24000);
  assert.match(eventsLog.find(event => event.method === "thread/start" && event.threadId === turns[2].threadId).instructions, /only insertion at the cursor/);
  assert.equal(turns[1].input.problem, undefined);
  assert.equal(turns[0].input.problem, request.problem);
  assert.equal(turns[0].input.url, undefined);
  assert.equal(turns[0].input.cursor.column, 16);
});
