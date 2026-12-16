const assert = require("node:assert/strict");
const test = require("node:test");
const { makeInput, parsePatch } = require("../dist/suggestions/patch");

const excerpt = (text, eol = "\n") => ({
  text, eol, uri: "file:///private/project.ts", version: 3, offset: 100, firstLine: 30,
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

test("rejects replacements that are too large or have invalid field types", () => {
  const snapshot = excerpt(Array.from({ length: 14 }, (_, line) => `line ${line}`).join("\n"));
  for (const value of ["null", edit("1", 1, "new"), edit(1, 1, null), edit(1, 13, "new"), edit(1, 1, "x".repeat(3001))]) {
    assert.equal(parsePatch(value, snapshot), undefined);
  }
});

test("can delete a line including its newline without removing the following line", () => {
  const snapshot = excerpt("remove\r\nkeep\r\n", "\r\n");
  assert.deepEqual(parsePatch(edit(1, 2, "keep"), snapshot), {
    start: 100, end: 108, before: "remove\r\n", after: "",
  });
});

test("sends the excerpt and does not send its absolute URI", () => {
  const input = JSON.parse(makeInput(excerpt("first\nsecond")));
  assert.deepEqual(input.excerpt, ["1 | first", "2 | second"]);
  assert.deepEqual(input.cursor, { line: 2, column: 4 });
  assert.equal(input.uri, undefined);
});

test("a revision sends the visible draft and the new instruction within the same excerpt", () => {
  const input = JSON.parse(makeInput({ ...excerpt("first"), cursor: null }, {
    start: 100, end: 105, before: "first", after: "second", instruction: "keep the casing",
  }));
  assert.equal(input.cursor, undefined);
  assert.deepEqual(input.revision, { before: "first", proposedText: "second", instruction: "keep the casing" });
});

test("recent edits transmit only coordinates and lengths in excerpt coordinates", () => {
  const input = JSON.parse(makeInput({
    ...excerpt("first\nsecond"),
    recentChanges: [
      { fileLine: 29, removedLength: 4, insertedLength: 0 },
      { fileLine: 31, removedLength: 0, insertedLength: 2, removed: "discarded text", inserted: "old paste" },
    ],
  }));
  assert.deepEqual(input.recentChanges, [{ line: 2, removedLength: 0, insertedLength: 2 }]);
});

test("rejects an oversized draft before building the Codex request", () => {
  assert.throws(() => makeInput(excerpt("first"), {
    start: 100, end: 105, before: "first", after: "я".repeat(13000), instruction: "shorten",
  }), /слишком большой/);
});
