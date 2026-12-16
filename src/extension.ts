import * as vscode from "vscode";
import { join } from "node:path";
import { CodexClient, SignInRequired } from "./codex/client";
import { hasConsent, localFolder, setConsent } from "./context/scope";
import { Preview, registerPreview } from "./edits/preview";
import { LimitsIndicator } from "./status/rateLimits";
import { Suggestions, type State } from "./suggestions/controller";

const labels: Record<State, { text: string; detail: string }> = {
  idle: { text: "$(sparkle) Pairline", detail: "Действия Pairline" },
  generating: { text: "$(sync~spin) Pairline", detail: "Codex готовит правку" },
  proposal: { text: "$(sparkle) Pairline · Правка", detail: "Нажмите для просмотра или редактирования предложения." },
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
  let limits: LimitsIndicator;
  const client = new CodexClient({
    cwd: join(context.globalStorageUri.fsPath, "codex"),
    version: String(context.extension.packageJSON.version),
    executablePath: () => configuration().get("codexPath", "").trim(),
    preferredExecutable: bundledCodex,
    model: () => configuration().get("model", "").trim(),
    trace: message => log.debug(message),
    onRateLimits: event => limits.updateFromServer(event),
    onAccountChanged: () => { void limits.refresh(true); },
  });
  limits = new LimitsIndicator(client);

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
    automatic: document => enabled() && hasConsent(context.workspaceState, localFolder(document)),
    delay: () => Math.min(3000, Math.max(150, configuration().get("debounceMs", 450))),
    generate: (snapshot, signal, revision, interactive) => client.suggest(snapshot, signal, revision, interactive),
    state: showState,
    trace: message => log.debug(message),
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
    void limits.refresh(true);
    void vscode.window.setStatusBarMessage("Pairline · Codex подключён", 4000);
  };

  const checkConnection = async (interactive: boolean) => {
    if (interactive) {
      suggestions.dismiss();
      client.dispose();
    }
    connection = await client.isSignedIn() ? "signedIn" : "signIn";
    if (currentState === "idle" || currentState === "signIn") showState("idle");
    void limits.refresh(true);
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

  const activeFolder = () => localFolder(vscode.window.activeTextEditor?.document);
  const toggleFolder = async () => {
    const folder = activeFolder();
    if (!folder || !vscode.workspace.isTrusted) {
      void vscode.window.showInformationMessage("Откройте файл в доверенной локальной папке проекта.");
      return;
    }
    const allow = !hasConsent(context.workspaceState, folder);
    await setConsent(context.workspaceState, folder, allow);
    suggestions.dismiss();
    void vscode.window.setStatusBarMessage(`Pairline · Автоподсказки для «${folder.name}» ${allow ? "разрешены" : "отключены"}`, 4000);
  };

  context.subscriptions.push(
    status, log, preview, registerPreview(preview), suggestions, limits, client,
    command("suggest", () => suggestions.suggest()),
    command("accept", () => suggestions.accept()),
    command("acceptInline", () => suggestions.acceptInline()),
    command("dismiss", () => suggestions.dismiss()),
    command("diff", () => suggestions.showDiff()),
    command("edit", () => suggestions.editDraft()),
    command("revise", () => suggestions.revise()),
    command("signIn", signIn),
    command("checkConnection", () => checkConnection(true)),
    command("toggle", () => configuration().update("enabled", !enabled(), vscode.ConfigurationTarget.Global)),
    command("toggleFolder", toggleFolder),
    command("refreshLimits", () => limits.refresh(true)),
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
        { label: "Обновить лимиты Codex", command: "refreshLimits" },
        {
          label: hasConsent(context.workspaceState, activeFolder()) ? "Отключить автоподсказки для этой папки" : "Разрешить автоподсказки для этой папки",
          description: !hasConsent(context.workspaceState, activeFolder()) ? "Фрагменты буфера будут отправляться в Codex" : undefined,
          command: "toggleFolder",
        },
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
        void checkConnection(false).catch(error => showState("error", error instanceof Error ? error.message : "Codex недоступен."));
      }
      suggestions.dismiss();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => suggestions.dismiss()),
  );

  showState("idle");
  status.command = "pairline.actions";
  status.show();
  void checkConnection(false).catch(error => {
    if (currentState === "idle") showState("error", error instanceof Error ? error.message : "Codex недоступен.");
    void limits.refresh();
  });
}

function bundledCodex(): string | undefined {
  if (process.platform !== "win32" || process.arch !== "x64") return undefined;
  const extension = vscode.extensions.getExtension("openai.chatgpt");
  return extension && join(extension.extensionPath, "bin", "windows-x86_64", "codex.exe");
}
