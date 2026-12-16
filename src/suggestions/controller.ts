import * as vscode from "vscode";
import { SignInRequired } from "../codex/client";
import { EditorContext } from "../context/editorContext";
import { patchRange, Preview, type Proposal } from "../edits/preview";
import { normalizeEol, type Patch, type Revision, type Snapshot } from "./patch";

export type State = "idle" | "generating" | "proposal" | "draft" | "signIn" | "error";

interface Options {
  enabled: () => boolean;
  delay: () => number;
  generate: (snapshot: Snapshot, signal: AbortSignal, revision?: Revision) => Promise<Patch | undefined>;
  state: (state: State, detail?: string) => void;
}

interface Work {
  editor: vscode.TextEditor;
  snapshot: Snapshot;
  interactive: boolean;
  revision?: Revision;
}

interface CurrentProposal extends Proposal {
  editor: vscode.TextEditor;
  draft?: vscode.TextDocument;
}

export class Suggestions implements vscode.Disposable {
  private readonly context = new EditorContext();
  private readonly drafts = new WeakSet<vscode.TextDocument>();
  private readonly subscriptions: vscode.Disposable[];
  private proposal: CurrentProposal | undefined;
  private pending: Work | undefined;
  private running: AbortController | undefined;
  private timer: NodeJS.Timeout | undefined;
  private applying: { uri: string; patch: Patch } | undefined;
  private disposed = false;

  constructor(private readonly preview: Preview, private readonly options: Options) {
    this.subscriptions = [
      vscode.workspace.onDidChangeTextDocument(event => this.documentChanged(event)),
      vscode.window.onDidChangeActiveTextEditor(editor => this.editorChanged(editor)),
      vscode.workspace.onDidCloseTextDocument(document => this.documentClosed(document)),
    ];
    const active = vscode.window.activeTextEditor;
    this.context.reset(active && canSuggest(active) ? active : undefined);
  }

  hasProposal(): boolean {
    return this.proposal !== undefined;
  }

  suggest(): void {
    const editor = vscode.window.activeTextEditor;
    if (!editor || !canSuggest(editor) || this.drafts.has(editor.document)) {
      void vscode.window.showInformationMessage("Откройте редактируемый локальный файл, чтобы запросить предложение.");
      return;
    }
    this.cancelWork();
    this.clearProposal();
    this.enqueue({ editor, snapshot: this.context.capture(editor, false), interactive: true });
  }

  async accept(): Promise<void> {
    const proposal = this.activeProposal();
    if (!proposal || this.applying) return;
    const after = this.replacement(proposal);
    this.cancelWork();
    this.applying = { uri: proposal.snapshot.uri, patch: { ...proposal.patch, after } };
    try {
      const editor = await this.showSource(proposal);
      if (!editor || this.proposal !== proposal) return;
      const range = patchRange(editor.document, proposal.patch);
      const applied = await editor.edit(builder => builder.replace(range, after), {
        undoStopBefore: true, undoStopAfter: true,
      });
      if (this.proposal === proposal) this.clearProposal();
      if (!applied) void vscode.window.showInformationMessage("Исходный текст изменился. Запросите новое предложение Pairline.");
    } finally {
      this.applying = undefined;
    }
  }

  dismiss(): void {
    this.cancelWork();
    this.clearProposal();
  }

  async showDiff(): Promise<void> {
    const proposal = this.activeProposal();
    if (proposal) await this.preview.showDiff(proposal.editor.document, proposal, this.replacement(proposal));
  }

  async editDraft(): Promise<void> {
    const proposal = this.activeProposal();
    if (!proposal) return;
    if (!proposal.draft || proposal.draft.isClosed) {
      const draft = await vscode.workspace.openTextDocument({ content: proposal.patch.after, language: proposal.snapshot.language });
      this.drafts.add(draft);
      if (this.proposal !== proposal || !this.isCurrent(proposal.snapshot, proposal.editor.document)) return;
      proposal.draft = draft;
    }
    await vscode.window.showTextDocument(proposal.draft, { viewColumn: vscode.ViewColumn.Beside, preview: false });
    this.options.state("draft");
  }

  async revise(): Promise<void> {
    const proposal = this.activeProposal();
    if (!proposal) return;
    const instruction = await vscode.window.showInputBox({
      title: "Попросить Codex переделать предложение",
      placeHolder: "Например: сохрани существующую проверку и убери дублирование",
      validateInput: value => value.trim() ? undefined : "Опишите, что нужно изменить.",
    });
    if (!instruction?.trim() || this.proposal !== proposal) return;
    const editor = await this.showSource(proposal);
    if (!editor || this.proposal !== proposal) return;

    this.cancelWork();
    this.enqueue({
      editor,
      snapshot: proposal.snapshot,
      interactive: true,
      revision: { ...proposal.patch, after: this.replacement(proposal), instruction: instruction.trim().slice(0, 1000) },
    });
  }

  dispose(): void {
    this.disposed = true;
    this.cancelWork();
    for (const subscription of this.subscriptions) subscription.dispose();
  }

  private documentChanged(event: vscode.TextDocumentChangeEvent): void {
    const { document, contentChanges } = event;
    if (!contentChanges.length) return;
    if (document === this.proposal?.draft) {
      this.cancelWork();
      this.preview.updateDiff(this.proposal, this.replacement(this.proposal));
      this.options.state("draft");
      return;
    }

    const uri = document.uri.toString();
    if (uri === this.proposal?.snapshot.uri) this.dismiss();
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document !== document || !canSuggest(editor) || this.drafts.has(document)) return;

    this.cancelWork();
    if (event.reason || this.isApplying(uri, contentChanges)) {
      this.context.reset(editor);
      return;
    }
    this.context.record(event);
    if (!this.options.enabled()) return;

    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (vscode.window.activeTextEditor !== editor || !this.options.enabled()) return;
      this.enqueue({ editor, snapshot: this.context.capture(editor, true), interactive: false });
    }, this.options.delay());
  }

  private editorChanged(editor?: vscode.TextEditor): void {
    const proposal = this.proposal;
    if (!editor) {
      this.preview.hide();
      return;
    }
    if (proposal && this.isCurrent(proposal.snapshot, editor.document)) {
      this.preview.render(editor, proposal);
      this.options.state("proposal");
      return;
    }
    if (proposal && (editor.document === proposal.draft || this.preview.ownsDiff(editor.document))) {
      this.preview.hide();
      this.options.state(editor.document === proposal.draft ? "draft" : "proposal");
      return;
    }

    this.dismiss();
    this.context.reset(canSuggest(editor) ? editor : undefined);
  }

  private documentClosed(document: vscode.TextDocument): void {
    if (document === this.proposal?.editor.document) this.dismiss();
    if (this.proposal && document === this.proposal.draft) this.proposal.draft = undefined;
  }

  private activeProposal(): CurrentProposal | undefined {
    const proposal = this.proposal;
    if (proposal && this.isCurrent(proposal.snapshot, proposal.editor.document)) return proposal;
    this.dismiss();
    void vscode.window.showInformationMessage("Готового предложения Pairline нет. Запросите новую правку.");
    return undefined;
  }

  private async showSource(proposal: CurrentProposal): Promise<vscode.TextEditor | undefined> {
    const editor = await vscode.window.showTextDocument(proposal.editor.document, {
      viewColumn: proposal.editor.viewColumn, preview: false,
    });
    return this.isCurrent(proposal.snapshot, editor.document)
      && editor.document.getText(patchRange(editor.document, proposal.patch)) === proposal.patch.before ? editor : undefined;
  }

  private replacement(proposal: CurrentProposal): string {
    return normalizeEol(proposal.draft?.getText() ?? proposal.patch.after, proposal.snapshot.eol);
  }

  private isCurrent(snapshot: Snapshot, document: vscode.TextDocument): boolean {
    return !document.isClosed && snapshot.uri === document.uri.toString() && snapshot.version === document.version;
  }

  private isApplying(uri: string, changes: readonly vscode.TextDocumentContentChangeEvent[]): boolean {
    const applying = this.applying;
    if (!applying || applying.uri !== uri || changes.length !== 1) return false;
    const [change] = changes;
    return change.rangeOffset === applying.patch.start && change.rangeLength === applying.patch.before.length
      && change.text === applying.patch.after;
  }

  private enqueue(work: Work): void {
    this.pending = work;
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.disposed || this.running || !this.pending) return;
    const work = this.pending;
    this.pending = undefined;
    if (!this.workIsCurrent(work)) return;
    const run = new AbortController();
    this.running = run;
    this.options.state("generating");

    try {
      const patch = await this.options.generate(work.snapshot, run.signal, work.revision);
      if (run.signal.aborted || !this.workIsCurrent(work)) return;
      if (patch) {
        this.preview.clearDiff();
        this.proposal = { editor: work.editor, snapshot: work.snapshot, patch };
        this.preview.render(work.editor, this.proposal);
        this.options.state("proposal");
      } else {
        this.options.state(this.proposal ? "proposal" : "idle");
        if (work.interactive) void vscode.window.setStatusBarMessage("Pairline · Подходящей правки нет", 3000);
      }
    } catch (error) {
      if (!run.signal.aborted && this.workIsCurrent(work)) {
        const detail = error instanceof Error ? error.message : "Не удалось получить предложение Codex.";
        this.options.state(error instanceof SignInRequired ? "signIn" : "error", detail);
        if (work.interactive) {
          const action = error instanceof SignInRequired ? "Войти через ChatGPT" : "Проверить подключение";
          void vscode.window.showWarningMessage(detail, action).then(chosen => {
            if (chosen) void vscode.commands.executeCommand(error instanceof SignInRequired ? "pairline.signIn" : "pairline.checkConnection");
          });
        }
      }
    } finally {
      this.running = undefined;
      void this.drain();
    }
  }

  private workIsCurrent(work: Work): boolean {
    return !this.disposed && work.editor === vscode.window.activeTextEditor
      && this.isCurrent(work.snapshot, work.editor.document);
  }

  private cancelWork(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = undefined;
    this.running?.abort();
  }

  private clearProposal(): void {
    this.proposal = undefined;
    this.preview.hide();
    this.preview.clearDiff();
    this.options.state("idle");
  }
}

function canSuggest(editor: vscode.TextEditor): boolean {
  const { uri, fileName } = editor.document;
  const name = fileName.split(/[\\/]/).at(-1) ?? "";
  const sensitive = /^\.env(?:\.|$)|\.(?:pem|pfx|p12|key)$/i.test(name);
  return vscode.workspace.isTrusted && editor.selections.length === 1 && !sensitive
    && (uri.scheme === "file" || uri.scheme === "untitled");
}
