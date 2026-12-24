const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vscode = require("vscode");

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const command = name => vscode.commands.executeCommand(`pairline.${name}`);

function calls(method) {
  return readFileSync(process.env.PAIRLINE_TEST_EVENTS, "utf8").trim().split("\n")
    .filter(Boolean).map(line => JSON.parse(line)).filter(entry => entry.method === method);
}

async function eventually(predicate, description) {
  const until = Date.now() + 7000;
  while (Date.now() < until) {
    if (predicate()) return;
    await pause(25);
  }
  assert.fail(description);
}

function insertInSignature(editor, fragment) {
  const before = editor.document.lineAt(0).text.indexOf(")");
  return editor.edit(builder => builder.insert(new vscode.Position(0, before), fragment));
}

async function suggestedAfter(action) {
  const count = calls("turn/completed").length;
  await action();
  await eventually(() => calls("turn/completed").length > count, "Ответ Codex должен быть получен");
  const { threadId } = calls("turn/completed").at(-1);
  await eventually(() => calls("thread/unsubscribe").some(call => call.threadId === threadId), "Запрос должен завершиться в расширении");
}

async function diffDocument() {
  await eventually(() => vscode.window.activeTextEditor?.document.uri.scheme === "pairline-preview", "Должен быть открыт diff Pairline");
  const active = vscode.window.activeTextEditor.document;
  return vscode.workspace.textDocuments.find(document => document.uri.path === active.uri.path && document.uri.query === "after");
}

exports.run = async () => {
  const extension = vscode.extensions.getExtension("pairline-local.pairline");
  assert.ok(extension, "Загружено настоящее расширение Pairline");
  await extension.activate();
  const folder = vscode.workspace.workspaceFolders[0];
  const source = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder.uri, "sample.js"));
  const editor = await vscode.window.showTextDocument(source);
  const initial = source.getText();

  await eventually(() => calls("account/rateLimits/read").length >= 1, "Индикатор должен запрашивать лимиты при запуске");
  await pause(120);
  await command("refreshLimits");
  await eventually(() => calls("account/rateLimits/read").length >= 2, "Ручное обновление лимитов должно вызывать App Server");

  await insertInSignature(editor, ", privateNote");
  await pause(400);
  assert.equal(calls("thread/start").length, 0, "Папка без согласия не отправляет фоновые запросы");
  await vscode.commands.executeCommand("undo");
  assert.equal(source.getText(), initial);
  await command("toggleFolder");

  await insertInSignature(editor, ", li");
  await eventually(() => calls("thread/start").length === 1, "Должна начаться подготовка первого запроса");
  await insertInSignature(editor, "m");
  await eventually(() => calls("turn/start").some(call => call.threadId === "thread-2"), "Второй запрос запускается сразу после отмены подготовки");
  await suggestedAfter(() => insertInSignature(editor, "it"));
  await eventually(() => calls("thread/unsubscribe").some(call => call.threadId === "thread-1"), "Поздно созданная сессия освобождается");
  assert.ok(calls("turn/interrupt").some(call => call.threadId === "thread-2"));
  assert.ok(!calls("turn/start").some(call => call.threadId === "thread-1"));
  const last = calls("turn/start").at(-1);
  assert.match(last.input.excerpt.join("\n"), /clamp\(value, limit\)/);
  assert.deepEqual(Object.keys(last.input.recentChanges.at(-1)).sort(), ["insertedLength", "line", "removedLength"]);
  const before = source.getText();

  await command("acceptInline");
  const diff = await diffDocument();
  assert.ok(diff?.getText().includes("Math.min"));
  assert.equal(source.getText(), before, "Tab открывает полный diff многострочной правки");
  await command("edit");
  const draft = vscode.window.activeTextEditor;
  assert.equal(draft.document.uri.scheme, "untitled");
  const text = draft.document.getText();
  const edited = text.replace("Math.min", "Math.max");
  assert.notEqual(edited, text);
  await draft.edit(builder => builder.replace(new vscode.Range(new vscode.Position(0, 0), draft.document.positionAt(text.length)), edited));
  await vscode.window.showTextDocument(source);
  await command("acceptInline");
  const changedDiff = await diffDocument();
  assert.ok(changedDiff?.getText().includes("Math.max"));
  assert.ok(!changedDiff.getText().includes("Math.min"));
  await command("accept");
  assert.match(source.getText(), /Math\.max\(\s*value, limit\)/);
  await vscode.commands.executeCommand("undo");
  assert.equal(source.getText(), before);

  await suggestedAfter(() => command("suggest"));
  await command("edit");
  const externalEdit = new vscode.WorkspaceEdit();
  externalEdit.insert(source.uri, new vscode.Position(0, 0), "// independent edit\n");
  assert.equal(await vscode.workspace.applyEdit(externalEdit), true);
  await command("accept");
  assert.equal(source.getText(), "// independent edit\n" + before, "Изменившийся исходник защищён от устаревшего черновика");

  const shortEditor = await vscode.window.showTextDocument(source);
  shortEditor.selection = new vscode.Selection(new vscode.Position(0, 0), new vscode.Position(0, 0));
  await suggestedAfter(() => shortEditor.edit(builder => builder.insert(new vscode.Position(0, 0), "// short\n")));
  const unrelated = source.lineAt(source.lineCount - 1).range.end;
  shortEditor.selection = new vscode.Selection(unrelated, unrelated);
  await command("acceptInline");
  assert.doesNotMatch(source.getText(), /Math\.min/, "Ушедший от подсказки курсор не применяет старую правку по Tab");

  // A nonempty selection hides the inline preview. Acceptance must open a diff first,
  // even when the underlying edit is short.
  shortEditor.selection = new vscode.Selection(new vscode.Position(0, 0), new vscode.Position(0, 3));
  const beforeHidden = source.getText();
  await suggestedAfter(() => command("suggest"));
  await command("accept");
  const hiddenDiff = await diffDocument();
  assert.ok(hiddenDiff?.getText().includes("Math.min"));
  assert.equal(source.getText(), beforeHidden, "Скрытая короткая правка требует предварительного просмотра");
  await command("accept");
  assert.match(source.getText(), /return Math\.min\(value, limit\);/);
  await vscode.commands.executeCommand("undo");
  assert.equal(source.getText(), beforeHidden);

  shortEditor.selection = new vscode.Selection(new vscode.Position(0, 0), new vscode.Position(0, 0));
  await suggestedAfter(() => command("suggest"));
  await command("acceptInline");
  assert.match(source.getText(), /return Math\.min\(value, limit\);/, "Tab применяет полностью показанную короткую правку");

  const excluded = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder.uri, "excluded.local.json"));
  const excludedEditor = await vscode.window.showTextDocument(excluded);
  const beforeExcluded = calls("thread/start").length;
  await excludedEditor.edit(builder => builder.insert(new vscode.Position(0, 0), " "));
  await command("suggest");
  await pause(400);
  assert.equal(calls("thread/start").length, beforeExcluded, "Исключённый файл недоступен даже для ручного запроса");
  console.log("Pairline editor smoke: реальные команды, Codex RPC, лимиты, отмена, diff, черновик и изоляция папок проверены.");
};
