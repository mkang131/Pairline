const assert = require("node:assert/strict");
const test = require("node:test");
const { findCodex } = require("../dist/codex/executable");

test("uses the available bundled executable when there is no configured path", async () => {
  assert.equal(await findCodex("", process.execPath), process.execPath);
});

test("keeps an explicit executable selection ahead of the bundled fallback", async () => {
  await assert.rejects(findCodex("relative-codex.exe", process.execPath), /абсолютный путь/);
});
