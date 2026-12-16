import * as vscode from "vscode";
import { join } from "node:path";
import { CodexClient, SignInRequired } from "./codex/client";
import { Preview, registerPreview } from "./edits/preview";
import { Suggestions, type State } from "./suggestions/controller";

const labels: Record<State, { text: string; detail: string }> = {
  idle: { text: "$(sparkle) Pairline", detail: "Действия Pairline" },
  generating: { text: "$(sync~spin) Pairline", detail: "Codex готовит правку" },
  proposal: { text: "$(sparkle) Pairline · Tab", detail: "Tab принимает правку. Нажмите для просмотра и редактирования." },
  draft: { text: "$(edit) Pairline · Черновик", detail: "Нажмите, чтобы применить черновик к исходному файлу." },
  signIn: { text: "$(sign-in) Pairline · Войти", detail: "Войдите через ChatGPT, чтобы получать предложения Codex." },
  error: { text: "$(warning) Pairline", detail: "Не удалось получить предложение Codex." },
};

export function activate(context: vscode.ExtensionContext): void {
  const configuration = () => vscode.workspace.getConfiguration("pairline");
  const enabled = () => configuration().get("enabled", true);
  const status = vscode.window.createStatusBarItem("pairline", vscode.StatusBarAlignment.Right, 90);
  const log = vscode.window.createOutputChannel("Pairline", { log: true });
  const preview = new Preview();
  const client = new CodexClient({
    cwd: join(context.globalStorageUri.fsPath, "codex"),
    version: String(context.extension.packageJSON.version),
    executablePath: () => configuration().get("codexPath", "").trim(),
    model: () => configuration().get("model", "").trim(),
  });

  let connection: "unknown" | "signedIn" | "signIn" = "unknown";
  let currentState: State = "idle";
  const showState = (state: State, detail?: string) => {
    if (state === "signIn") connection = "signIn";
    currentState = state;
    const label = labels[state === "idle" && connection === "signIn" ? "signIn" : state];
    status.text = state === "idle" && !enabled() ? "$(debug-pause) Pairline" : label.text;
    status.tooltip = detail ?? label.detail;
    if (state === "error" && detail) log.warn(detail);
  };

  const suggestions = new Suggestions(preview, {
    enabled,
    delay: () => Math.min(3000, Math.max(150, configuration().get("debounceMs", 450))),
    generate: (snapshot, signal, revision) => client.suggest(snapshot, signal, revision),
    state: showState,
  });

  const signIn = async () => {
    suggestions.dismiss();
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Pairline · Вход в ChatGPT" },
      () => client.signIn(url => {
        const uri = vscode.Uri.parse(url, true);
        return uri.scheme === "https" ? vscode.env.openExternal(uri) : Promise.resolve(false);
      }));
    connection = "signedIn";
    if (currentState === "idle" || currentState === "signIn") showState("idle");
    void vscode.window.setStatusBarMessage("Pairline · Codex подключён", 4000);
  };

  const checkConnection = async (interactive: boolean) => {
    if (interactive) {
      suggestions.dismiss();
      client.dispose();
    }
    connection = await client.isSignedIn() ? "signedIn" : "signIn";
    if (currentState === "idle" || currentState === "signIn") showState("idle");
    if (interactive && connection === "signIn") {
      const action = await vscode.window.showInformationMessage(labels.signIn.detail, "Войти через ChatGPT");
      if (action) await signIn();
    } else if (interactive) {
      void vscode.window.setStatusBarMessage("Pairline · Codex подключён", 4000);
    }
  };

  const command = (suffix: string, handler: () => unknown) => vscode.commands.registerCommand(`pairline.${suffix}`, async () => {
    try {
      await handler();
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Сбой Pairline.";
      showState(error instanceof SignInRequired ? "signIn" : "error", detail);
      if (error instanceof SignInRequired) {
        const action = await vscode.window.showInformationMessage(detail, "Войти через ChatGPT");
        if (action) void vscode.commands.executeCommand("pairline.signIn");
      } else {
        void vscode.window.showWarningMessage(detail);
      }
    }
  });

  context.subscriptions.push(
    status, log, preview, registerPreview(preview), suggestions, client,
    command("suggest", () => suggestions.suggest()),
    command("accept", () => suggestions.accept()),
    command("dismiss", () => suggestions.dismiss()),
    command("diff", () => suggestions.showDiff()),
    command("edit", () => suggestions.editDraft()),
    command("revise", () => suggestions.revise()),
    command("signIn", signIn),
    command("checkConnection", () => checkConnection(true)),
    command("toggle", () => configuration().update("enabled", !enabled(), vscode.ConfigurationTarget.Global)),
    command("selectModel", async () => {
      const models = await client.models();
      const selected = await vscode.window.showQuickPick([
        { label: "Модель Codex по умолчанию", model: "" },
        ...models.map(entry => ({ label: entry.displayName, description: entry.model, model: entry.model })),
      ], { placeHolder: "Модель для предложений Pairline" });
      if (selected) await configuration().update("model", selected.model, vscode.ConfigurationTarget.Global);
    }),
    command("actions", async () => {
      const actions = [
        { label: "Предложить правку", command: "suggest" },
        { label: "Войти через ChatGPT", command: "signIn" },
        { label: "Проверить подключение", command: "checkConnection" },
        { label: "Выбрать модель Codex", command: "selectModel" },
        { label: enabled() ? "Приостановить автоматические подсказки" : "Включить автоматические подсказки", command: "toggle" },
      ];
      if (suggestions.hasProposal()) {
        actions.unshift(
          { label: "Применить предложение", command: "accept" },
          { label: "Показать diff", command: "diff" },
          { label: "Изменить предложение", command: "edit" },
          { label: "Попросить Codex переделать", command: "revise" },
          { label: "Отклонить предложение", command: "dismiss" },
        );
      }
      const choice = await vscode.window.showQuickPick(actions, { placeHolder: "Действия Pairline" });
      if (choice) await vscode.commands.executeCommand(`pairline.${choice.command}`);
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (!event.affectsConfiguration("pairline")) return;
      if (event.affectsConfiguration("pairline.codexPath")) {
        client.dispose();
        connection = "unknown";
      }
      suggestions.dismiss();
    }),
  );

  showState("idle");
  status.command = "pairline.actions";
  status.show();
  if (enabled()) void checkConnection(false).catch(error => {
    if (currentState === "idle") showState("error", error instanceof Error ? error.message : "Codex недоступен.");
  });
}
