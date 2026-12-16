import * as vscode from "vscode";
import type { RecentChange, Snapshot } from "../suggestions/patch";

const contextRadius = 2100;

interface Excerpt {
  offset: number;
  firstLine: number;
  text: string;
}

export class EditorContext {
  private recent: RecentChange[] = [];
  private lastChange: { uri: string; version: number; offset: number; time: number } | undefined;

  reset(): void {
    this.recent = [];
    this.lastChange = undefined;
  }

  record(event: vscode.TextDocumentChangeEvent): void {
    const change = event.contentChanges[0];
    if (!change) return;
    const document = event.document;
    const uri = document.uri.toString();
    const now = Date.now();
    if (this.lastChange?.uri !== uri || now - this.lastChange.time > 4000) this.recent = [];

    this.recent = [...this.recent.slice(-5), {
      fileLine: change.range.start.line + 1,
      removedLength: change.rangeLength,
      insertedLength: change.text.length,
    }];

    let offset = change.rangeOffset + change.text.length;
    for (const other of event.contentChanges.slice(1)) {
      if (other.rangeOffset < change.rangeOffset) offset += other.text.length - other.rangeLength;
    }
    this.lastChange = { uri, version: document.version, offset, time: now };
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
}

function readExcerpt(document: vscode.TextDocument, center: number): Excerpt {
  const middle = document.positionAt(center);
  const left = document.positionAt(Math.max(0, center - contextRadius));
  const right = document.positionAt(center + contextRadius);
  const start = left.character && left.line < middle.line ? new vscode.Position(left.line + 1, 0) : left;
  const end = right.character && right.line > middle.line && right.line < document.lineCount - 1
    ? new vscode.Position(right.line, 0)
    : right;
  return { offset: document.offsetAt(start), firstLine: start.line + 1, text: document.getText(new vscode.Range(start, end)) };
}
