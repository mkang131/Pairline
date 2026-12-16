import * as vscode from "vscode";
import type { RecentChange, Snapshot } from "../suggestions/patch";

const contextRadius = 2100;

interface Excerpt {
  offset: number;
  text: string;
}

export class EditorContext {
  private previous: (Excerpt & { uri: string; version: number }) | undefined;
  private recent: RecentChange[] = [];
  private lastChange: { uri: string; version: number; offset: number; time: number } | undefined;

  reset(editor?: vscode.TextEditor): void {
    this.recent = [];
    this.lastChange = undefined;
    this.previous = undefined;
    if (editor) this.remember(editor.document, editor.document.offsetAt(editor.selection.active));
  }

  record(event: vscode.TextDocumentChangeEvent): void {
    const change = event.contentChanges[0];
    if (!change) return;
    const document = event.document;
    const uri = document.uri.toString();
    const now = Date.now();
    if (this.lastChange?.uri !== uri || now - this.lastChange.time > 4000) this.recent = [];

    const old = this.previous;
    const start = change.rangeOffset - (old?.offset ?? 0);
    const end = start + change.rangeLength;
    const removed = old?.uri === uri && old.version === document.version - 1 && start >= 0 && end <= old.text.length
      ? old.text.slice(start, end)
      : null;
    this.recent = [...this.recent.slice(-5), {
      fileLine: change.range.start.line + 1,
      removed: removed?.slice(0, 360) ?? null,
      inserted: change.text.slice(0, 360),
    }];

    let offset = change.rangeOffset + change.text.length;
    for (const other of event.contentChanges.slice(1)) {
      if (other.rangeOffset < change.rangeOffset) offset += other.text.length - other.rangeLength;
    }
    this.lastChange = { uri, version: document.version, offset, time: now };
    this.remember(document, offset);
  }

  capture(editor: vscode.TextEditor, followChange: boolean): Snapshot {
    const document = editor.document;
    const uri = document.uri.toString();
    const cursor = document.offsetAt(editor.selection.active);
    const change = this.lastChange;
    const center = followChange && change?.uri === uri && change.version === document.version ? change.offset : cursor;
    const excerpt = readExcerpt(document, center);
    const localCursor = cursor - excerpt.offset;
    return {
      ...excerpt,
      uri,
      version: document.version,
      language: document.languageId,
      eol: document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n",
      cursor: localCursor >= 0 && localCursor <= excerpt.text.length ? localCursor : null,
      recentChanges: change?.uri === uri && Date.now() - change.time <= 4000 ? [...this.recent] : [],
    };
  }

  private remember(document: vscode.TextDocument, center: number): void {
    this.previous = { ...readExcerpt(document, center), uri: document.uri.toString(), version: document.version };
  }
}

function readExcerpt(document: vscode.TextDocument, center: number): Excerpt {
  const middle = document.positionAt(center);
  const left = document.positionAt(Math.max(0, center - contextRadius));
  const right = document.positionAt(center + contextRadius);
  const start = left.character && left.line < middle.line ? new vscode.Position(left.line + 1, 0) : left;
  const end = right.character && right.line > middle.line && right.line < document.lineCount - 1
    ? new vscode.Position(right.line, 0)
    : right;
  return { offset: document.offsetAt(start), text: document.getText(new vscode.Range(start, end)) };
}
