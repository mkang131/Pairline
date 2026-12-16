import * as vscode from "vscode";
import type { Patch, Snapshot } from "../suggestions/patch";

export interface Proposal {
  snapshot: Snapshot;
  patch: Patch;
}

const diffScheme = "pairline-preview";

export class Preview implements vscode.Disposable, vscode.TextDocumentContentProvider {
  private readonly changes = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changes.event;
  private readonly target = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor("diffEditor.removedTextBackground"),
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
  });
  private readonly ghost = vscode.window.createTextEditorDecorationType({
    after: {
      color: new vscode.ThemeColor("editorGhostText.foreground"),
      margin: "0 0 0 0.6em",
    },
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
  });
  private editor: vscode.TextEditor | undefined;
  private diff: { before: vscode.Uri; after: vscode.Uri; original: string; updated: string } | undefined;
  private sequence = 0;

  render(editor: vscode.TextEditor, proposal: Proposal): void {
    if (this.editor !== editor) this.hide();
    this.editor = editor;
    const range = patchRange(editor.document, proposal.patch);
    const hover = new vscode.MarkdownString();
    hover.appendMarkdown("**Pairline** · `Tab` применить · `Esc` скрыть\n\n");
    if (proposal.patch.after) hover.appendCodeblock(proposal.patch.after, proposal.snapshot.language);
    else hover.appendText("Удалить выделенный фрагмент.");
    if (proposal.patch.before) {
      hover.appendMarkdown("\n\nТекущий текст\n\n");
      hover.appendCodeblock(proposal.patch.before, proposal.snapshot.language);
    }
    editor.setDecorations(this.target, range.isEmpty ? [] : [{ range, hoverMessage: hover }]);
    const position = range.isEmpty ? range.start : editor.document.lineAt(range.start).range.end;
    editor.setDecorations(this.ghost, [{
      range: new vscode.Range(position, position),
      hoverMessage: hover,
      renderOptions: { after: { contentText: previewText(proposal.patch) } },
    }]);
    void vscode.commands.executeCommand("setContext", "pairline.suggestionVisible", true);
  }

  hide(): void {
    this.editor?.setDecorations(this.target, []);
    this.editor?.setDecorations(this.ghost, []);
    this.editor = undefined;
    void vscode.commands.executeCommand("setContext", "pairline.suggestionVisible", false);
  }

  ownsDiff(document: vscode.TextDocument): boolean {
    const uri = document.uri.toString();
    return uri === this.diff?.after.toString() || uri === this.diff?.before.toString();
  }

  async showDiff(document: vscode.TextDocument, proposal: Proposal, replacement: string): Promise<void> {
    const extension = /\.[a-z0-9]+$/i.exec(document.fileName)?.[0] ?? ".txt";
    const path = `/pairline-${++this.sequence}${extension}`;
    this.diff = {
      before: vscode.Uri.from({ scheme: diffScheme, path, query: "before" }),
      after: vscode.Uri.from({ scheme: diffScheme, path, query: "after" }),
      original: proposal.snapshot.text,
      updated: updatedExcerpt(proposal, replacement),
    };
    await vscode.commands.executeCommand("vscode.diff", this.diff.before, this.diff.after,
      "Pairline · Предложение", { viewColumn: vscode.ViewColumn.Beside, preview: true });
  }

  updateDiff(proposal: Proposal, replacement: string): void {
    if (!this.diff) return;
    this.diff.updated = updatedExcerpt(proposal, replacement);
    this.changes.fire(this.diff.after);
  }

  clearDiff(): void {
    this.diff = undefined;
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    if (this.diff?.before.toString() === uri.toString()) return this.diff.original;
    return this.diff?.after.toString() === uri.toString() ? this.diff.updated : "";
  }

  dispose(): void {
    this.hide();
    this.target.dispose();
    this.ghost.dispose();
    this.changes.dispose();
  }
}

export function registerPreview(preview: Preview): vscode.Disposable {
  return vscode.workspace.registerTextDocumentContentProvider(diffScheme, preview);
}

export function patchRange(document: vscode.TextDocument, patch: Patch): vscode.Range {
  return new vscode.Range(document.positionAt(patch.start), document.positionAt(patch.end));
}

function previewText(patch: Patch): string {
  if (!patch.after) return "− удалить · Tab";
  const lines = patch.after.split(/\r\n|\n|\r/);
  const firstLine = lines[0].length > 104 ? `${lines[0].slice(0, 104)}…` : lines[0];
  const rest = lines.length > 1 ? ` · +${lines.length - 1} строк` : "";
  return `${firstLine || "↵"}${rest}`;
}

function updatedExcerpt({ snapshot, patch }: Proposal, replacement: string): string {
  return snapshot.text.slice(0, patch.start - snapshot.offset) + replacement
    + snapshot.text.slice(patch.end - snapshot.offset);
}
