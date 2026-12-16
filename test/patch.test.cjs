const assert = require("node:assert/strict");
const test = require("node:test");
const { makeInput, parsePatch } = require("../dist/suggestions/patch");

const excerpt = (text, eol = "\n") => ({
  text, eol, uri: "file:///private/project.ts", version: 3, offset: 100,
  language: "typescript", cursor: 9, recentChanges: [],
});
const edit = (startLine, endLine, replacement) => JSON.stringify({ edit: { startLine, endLine, replacement } });

test("converts a line rewrite into an insertion at the exact position", () => {
  const patch = parsePatch(edit(2, 2, "return wait(timeoutMs);"), excerpt("// test\nreturn wait();\n"));
  assert.deepEqual(patch, { start: 120, end: 120, before: "", after: "timeoutMs" });
});

test("preserves CRLF and applies exactly the proposed multiline replacement", () => {
  const source = "const b = 1;\r\nif (b) {\r\n  ping();\r\n}\r\n";
  const replacement = "if (b > 0) {\r\n  log(b);\r\n  ping();";
  const patch = parsePatch(edit(2, 3, replacement.replaceAll("\r\n", "\n")), excerpt(source, "\r\n"));
  assert.ok(patch);
  assert.equal(patch.before, source.slice(patch.start - 100, patch.end - 100));
  assert.equal(source.slice(0, patch.start - 100) + patch.after + source.slice(patch.end - 100),
    `const b = 1;\r\n${replacement}\r\n}\r\n`);
});

test("does not split a surrogate pair when trimming unchanged text", () => {
  assert.deepEqual(parsePatch(edit(1, 1, "😀"), excerpt("🙂")),
    { start: 100, end: 102, before: "🙂", after: "😀" });
});

test("ignores out-of-window, fractional, malformed and empty edits", () => {
  const snapshot = excerpt("first\nsecond");
  for (const value of ["text", "{\"edit\":null}", edit(2, 3, "new"), edit(1.5, 2, "new"), edit(1, 1, "first")]) {
    assert.equal(parsePatch(value, snapshot), undefined);
  }
});

test("sends the excerpt and does not send its absolute URI", () => {
  const input = JSON.parse(makeInput(excerpt("first\nsecond")));
  assert.deepEqual(input.excerpt, ["1 | first", "2 | second"]);
  assert.deepEqual(input.cursor, { line: 2, column: 4 });
  assert.equal(input.uri, undefined);
});
