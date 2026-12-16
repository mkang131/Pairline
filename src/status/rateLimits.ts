import * as vscode from "vscode";
import { SignInRequired, type CodexClient } from "../codex/client";
import { readRateLimits, type RateLimitWindow } from "../codex/rateLimits";

const refreshInterval = 60000;
const localDate = new Intl.DateTimeFormat("ru-RU", { dateStyle: "short", timeStyle: "short" });

export class LimitsIndicator implements vscode.Disposable {
  private readonly bar = vscode.window.createStatusBarItem("pairline.limits", vscode.StatusBarAlignment.Right, 89);
  private readonly focus = vscode.window.onDidChangeWindowState(state => { if (state.focused) void this.refresh(); });
  private readonly timer = setInterval(() => { if (vscode.window.state.focused) void this.refresh(); }, refreshInterval);
  private windows: RateLimitWindow[] | undefined;
  private message = "Ожидаем данные от Codex.";
  private updatedAt: number | undefined;
  private lastRequest = 0;
  private revision = 0;
  private refreshing: number | undefined;
  private disposed = false;

  constructor(private readonly client: Pick<CodexClient, "rateLimits">) {
    this.bar.name = "Лимиты Codex";
    this.bar.command = "pairline.refreshLimits";
    this.render();
    this.bar.show();
  }

  updateFromServer(event: unknown): void {
    if (event === undefined) {
      this.update(undefined);
      return;
    }
    const windows = readRateLimits(event, this.windows);
    if (windows) this.update(windows);
  }

  private update(windows: RateLimitWindow[] | undefined): void {
    if (this.disposed) return;
    this.revision++;
    this.windows = windows;
    this.updatedAt = windows ? Date.now() : undefined;
    this.message = "Пока нет данных о лимитах.";
    this.render();
  }

  async refresh(force = false): Promise<void> {
    const revision = this.revision;
    if (this.disposed || this.refreshing === revision || (!force && Date.now() - this.lastRequest < refreshInterval)) return;
    this.refreshing = revision;
    this.lastRequest = Date.now();
    try {
      const windows = await this.client.rateLimits();
      if (this.revision === revision) this.update(windows);
    } catch (error) {
      if (this.disposed || this.revision !== revision) return;
      if (error instanceof SignInRequired) {
        this.windows = undefined;
        this.updatedAt = undefined;
        this.message = "Войдите через ChatGPT, чтобы видеть лимиты.";
      } else {
        this.message = "Codex не обновил лимиты. Нажмите, чтобы повторить.";
      }
      this.render();
    } finally {
      if (this.refreshing === revision) this.refreshing = undefined;
    }
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.timer);
    this.focus.dispose();
    this.bar.dispose();
  }

  private render(): void {
    const windows = this.windows ?? [];
    const short = windows.map(window => `${window.shortLabel ? `${window.shortLabel} ` : ""}${window.remaining}%`);
    this.bar.text = `$(dashboard) ${short.length ? short.join(" · ") : "—"}`;
    const details = windows.map(window => {
      const reset = window.resetsAt ? ` · обновится ${localDate.format(window.resetsAt)}` : "";
      return `${window.label} · осталось ${window.remaining} %${reset}`;
    });
    const description = new vscode.MarkdownString("**Лимиты Codex**\n\n");
    description.appendText(details.length ? details.join("\n") : this.message);
    if (details.length && this.updatedAt !== undefined) {
      description.appendMarkdown("\n\n");
      description.appendText(`Данные на ${localDate.format(this.updatedAt)}. Нажмите для обновления.`);
      if (this.message.startsWith("Codex")) {
        description.appendMarkdown("\n\n");
        description.appendText(this.message);
      }
    }
    this.bar.tooltip = description;
    this.bar.accessibilityInformation = { label: `Лимиты Codex. ${details.length ? details.join(". ") : this.message}` };
  }
}
