import type { editor } from "monaco-editor";
import type { Edit } from "./protocol";

declare global {
  interface Window {
    monaco?: typeof import("monaco-editor");
    pairlineEditorAttached?: boolean;
  }
}

interface Query {
  edit?: Edit;
  expected?: string;
  cursor?: number;
  language?: string;
  modelId?: string;
  modelVersion?: number;
}

// Only the page world can access a Monaco instance. This bridge has no extension privileges.
if (!window.pairlineEditorAttached) {
  window.pairlineEditorAttached = true;
  document.addEventListener("pairline:editor", queryEditor, true);
}

function queryEditor(event: Event): void {
  const root = event.target;
  const query = (event as CustomEvent<Query>).detail;
  if (!(root instanceof HTMLElement) || !root.matches(".monaco-editor") || !query) return;
  const respond = (detail: object | boolean) => root.dispatchEvent(new CustomEvent("pairline:result", { detail }));
  const instance = window.monaco?.editor.getEditors?.().find(item => item.getDomNode() === root);
  if (!instance) return;
  const model = instance.getModel();
  const selection = instance.getSelection();
  if (!model || model.isDisposed() || !selection?.isEmpty() || instance.getSelections()?.length !== 1) return;
  const cursor = model.getOffsetAt(selection.getPosition());
  const text = model.getValue();
  if (query.edit) {
    respond(text === query.expected && cursor === query.cursor
      && model.getLanguageId() === query.language && model.id === query.modelId
      && model.getVersionId() === query.modelVersion && apply(instance, model, query.edit));
    return;
  }
  const position = instance.getScrolledVisiblePosition(selection.getPosition());
  if (!position) return;
  const bounds = root.getBoundingClientRect();
  respond({
    text, cursor, language: model.getLanguageId(), modelId: model.id, modelVersion: model.getVersionId(),
    x: bounds.left + position.left, y: bounds.top + position.top + position.height,
  });
}

function apply(instance: editor.ICodeEditor, model: editor.ITextModel, edit: Edit): boolean {
  const { start, end, before, after } = edit;
  if (model.getValue().slice(start, end) !== before || start < 0 || end < start || end > model.getValueLength()) return false;
  const from = model.getPositionAt(start);
  const to = model.getPositionAt(end);
  instance.pushUndoStop();
  const applied = instance.executeEdits("pairline", [{
    range: { startLineNumber: from.lineNumber, startColumn: from.column, endLineNumber: to.lineNumber, endColumn: to.column },
    text: after, forceMoveMarkers: true,
  }]);
  instance.pushUndoStop();
  return applied;
}
