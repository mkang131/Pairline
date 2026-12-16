const assert = require("node:assert/strict");
const vscode = require("vscode");
const { Preview, registerPreview } = require("../dist/edits/preview");
const { Suggestions } = require("../dist/suggestions/controller");
const { parsePatch } = require("../dist/suggestions/patch");

async function eventually(predicate, description) {
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(description);
}

exports.run = async () => {
  const preview = new Preview();
  const provider = registerPreview(preview);
  const requests = [];
  const suggestions = new Suggestions(preview, {
    enabled: () => true,
    delay: () => 40,
    state: () => {},
    generate: (snapshot, signal) => new Promise(resolve => requests.push({ snapshot, signal, resolve })),
  });
  try {
    const document = await vscode.workspace.openTextDocument({
      language: "javascript", content: "function clamp(value) {\n  return value;\n}\n",
    });
    const editor = await vscode.window.showTextDocument(document);
    await editor.edit(builder => builder.insert(new vscode.Position(0, 20), ", lim"));
    await eventually(() => requests.length === 1, "Ручная правка должна запустить первый запрос");
    await editor.edit(builder => builder.insert(new vscode.Position(0, 25), "it"));
    await eventually(() => requests[0].signal.aborted, "Новая правка должна отменить предыдущий запрос");
    const stale = JSON.stringify({ edit: { startLine: 2, endLine: 2, replacement: "  return stale;" } });
    requests[0].resolve(parsePatch(stale, requests[0].snapshot));
    await eventually(() => requests.length === 2, "Должен остаться только самый свежий запрос");
    assert.equal(suggestions.hasProposal(), false);

    const proposal = JSON.stringify({ edit: { startLine: 2, endLine: 2, replacement: "  return Math.min(\n    value, limit);" } });
    const before = document.getText();
    assert.match(requests[1].snapshot.text, /limit/);
    const patch = parsePatch(proposal, requests[1].snapshot);
    assert.ok(patch);
    requests[1].resolve(patch);
    await eventually(() => suggestions.hasProposal(), "Актуальное многострочное предложение должно появиться");
    assert.equal(document.getText(), before);

    await suggestions.showDiff();
    assert.ok(suggestions.hasProposal(), "Просмотр diff сохраняет предложение");
    await suggestions.editDraft();
    const draft = vscode.window.activeTextEditor;
    assert.ok(draft && draft.document !== document);
    assert.equal(draft.document.getText(), patch.after);
    const customized = patch.after.replace("Math.min", "Math.max");
    assert.notEqual(customized, patch.after);
    await draft.edit(builder => builder.replace(new vscode.Range(new vscode.Position(0, 0), draft.document.positionAt(draft.document.getText().length)), customized));
    await suggestions.accept();
    assert.equal(document.getText(), before.slice(0, patch.start) + customized + before.slice(patch.end));
    await vscode.commands.executeCommand("undo");
    assert.equal(document.getText(), before);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(requests.length, 2, "Применение и undo не запускают новые запросы");

    suggestions.suggest();
    await eventually(() => requests.length === 3, "Ручной повтор должен запускать новый запрос");
    requests[2].resolve(parsePatch(proposal, requests[2].snapshot));
    await eventually(() => suggestions.hasProposal(), "Должна появиться новая правка");
    suggestions.dismiss();
    assert.equal(suggestions.hasProposal(), false);
    assert.equal(document.getText(), before);

    suggestions.suggest();
    await eventually(() => requests.length === 4, "Новый запрос должен запуститься после отклонения");
    requests[3].resolve(parsePatch(proposal, requests[3].snapshot));
    await eventually(() => suggestions.hasProposal(), "Должно быть предложение для проверки устаревшего черновика");
    await suggestions.editDraft();
    const externalEdit = new vscode.WorkspaceEdit();
    externalEdit.insert(document.uri, new vscode.Position(0, 0), "// independent edit\n");
    assert.equal(await vscode.workspace.applyEdit(externalEdit), true);
    await eventually(() => !suggestions.hasProposal(), "Изменение исходника при открытом черновике отменяет предложение");
    await suggestions.accept();
    assert.equal(document.getText(), "// independent edit\n" + before);
    assert.equal(requests.length, 4, "Изменение неактивного документа не запрашивает предложение");
    console.log("Pairline editor smoke: отмена, diff, черновик, применение, undo и защита от устаревших правок проверены.");
  } finally {
    suggestions.dispose();
    provider.dispose();
    preview.dispose();
  }
};
