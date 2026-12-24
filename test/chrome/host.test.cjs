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
  const message = frame(request);
  child.stdin.write(message.subarray(0, 3));
  child.stdin.write(Buffer.concat([message.subarray(3), frame({ cancel: 1 }),
    frame({ ...request, id: 2, cursor: -1 }), frame({ ...request, id: 3, url: "private" })]));
  const [reply] = await once(child.stdout, "data");
  const result = JSON.parse(reply.subarray(4).toString());
  assert.equal(reply.readUInt32LE(), reply.length - 4);
  assert.equal(result.id, 3);
  assert.equal(result.edit.after, "Math.min(\n    value, limit)");
  child.stdin.write(frame({ ...request, id: 4, problem: undefined }));
  const [plainReply] = await once(child.stdout, "data");
  assert.equal(JSON.parse(plainReply.subarray(4).toString()).id, 4);
  child.stdin.end();
  assert.equal((await once(child, "exit"))[0], 0);
  const turns = readFileSync(events, "utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(event => event.method === "turn/start");
  assert.equal(turns.length, 2);
  assert.equal(turns[1].input.problem, undefined);
  assert.equal(turns[0].input.problem, request.problem);
  assert.equal(turns[0].input.url, undefined);
  assert.equal(turns[0].input.cursor.column, 16);
});
