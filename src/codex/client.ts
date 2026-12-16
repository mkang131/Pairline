import { mkdir } from "node:fs/promises";
import { findCodex } from "./executable";
import { RpcConnection } from "./rpc";
import { runTurn } from "./turn";
import { makeInput, parsePatch, suggestionInstructions } from "../suggestions/patch";
import type { Patch, Revision, Snapshot } from "../suggestions/patch";

interface Account {
  account: { type: string } | null;
}

export interface Model {
  model: string;
  displayName: string;
  hidden: boolean;
  isDefault: boolean;
  supportedReasoningEfforts: { reasoningEffort: string }[];
}

interface ModelPage {
  data: Model[];
  nextCursor: string | null;
}

interface Session {
  rpc: RpcConnection;
  models?: Promise<Model[]>;
  mcpOverrides?: Record<string, { enabled: false }>;
}

interface Options {
  cwd: string;
  version: string;
  executablePath: () => string;
  model: () => string;
}

export class SignInRequired extends Error {
  constructor() {
    super("Для предложений Pairline войдите в Codex через ChatGPT.");
  }
}

const codexArgs = [
  "app-server", "--listen", "stdio://",
  "-c", 'model_provider="openai"',
  "-c", 'forced_login_method="chatgpt"',
  "-c", "features.shell_tool=false",
  "-c", "features.shell_snapshot=false",
  "-c", "features.hooks=false",
  "-c", "features.codex_hooks=false",
  "-c", "features.apps=false",
  "-c", "features.plugins=false",
  "-c", "features.view_image=false",
  "-c", "features.multi_agent=false",
  "-c", 'web_search="disabled"',
  "-c", "project_doc_max_bytes=0",
  "-c", "thread_unload_delay_secs=0",
  "-c", "analytics.enabled=false",
];

export class CodexClient {
  private connection: Promise<Session> | undefined;
  private login: Promise<void> | undefined;

  constructor(private readonly options: Options) {}

  async isSignedIn(): Promise<boolean> {
    const session = await this.connect();
    const account = await session.rpc.request<Account>("account/read", { refreshToken: false });
    return account.account?.type === "chatgpt";
  }

  async models(): Promise<Model[]> {
    const session = await this.connect();
    if (!await this.isSignedIn()) throw new SignInRequired();
    return this.getModels(session);
  }

  signIn(openUrl: (url: string) => PromiseLike<boolean>): Promise<void> {
    if (this.login) return this.login;
    this.login = this.openLogin(openUrl).finally(() => { this.login = undefined; });
    return this.login;
  }

  async suggest(snapshot: Snapshot, signal: AbortSignal, revision?: Revision): Promise<Patch | undefined> {
    const session = await this.connect();
    if (signal.aborted) return undefined;
    if (!await this.isSignedIn()) throw new SignInRequired();

    const [models, mcpOverrides] = await Promise.all([this.getModels(session), this.getMcpOverrides(session)]);
    if (signal.aborted) return undefined;
    const configuredModel = this.options.model();
    const model = configuredModel ? models.find(entry => entry.model === configuredModel) : models.find(entry => entry.isDefault);
    if (configuredModel && !model) throw new Error("Выбранная модель недоступна. Выберите другую модель Codex в Pairline.");
    const effort = ["none", "minimal", "low"].find(value => model?.supportedReasoningEfforts.some(entry => entry.reasoningEffort === value));

    const { thread } = await session.rpc.request<{ thread: { id: string } }>("thread/start", {
      cwd: this.options.cwd,
      model: model?.model,
      modelProvider: "openai",
      approvalPolicy: "never",
      sandbox: "read-only",
      ephemeral: true,
      developerInstructions: suggestionInstructions,
      config: { mcp_servers: mcpOverrides },
    });
    try {
      if (signal.aborted) return undefined;
      const text = await runTurn(session.rpc, thread.id, makeInput(snapshot, revision), effort, signal);
      return text === undefined || signal.aborted ? undefined : parsePatch(text, snapshot);
    } finally {
      void session.rpc.request("thread/unsubscribe", { threadId: thread.id }, 2000).catch(() => {});
    }
  }

  dispose(): void {
    const connection = this.connection;
    this.connection = undefined;
    void connection?.then(session => session.rpc.close(), () => {});
  }

  private connect(): Promise<Session> {
    if (this.connection) return this.connection;
    const connection = this.openConnection();
    this.connection = connection;
    const invalidate = () => {
      if (this.connection === connection) this.connection = undefined;
    };
    void connection.then(session => {
      session.rpc.subscribe(() => {}, invalidate);
    }, invalidate);
    return connection;
  }

  private async openConnection(): Promise<Session> {
    const executable = await findCodex(this.options.executablePath());
    await mkdir(this.options.cwd, { recursive: true });
    const rpc = new RpcConnection(executable, codexArgs, this.options.cwd);
    try {
      await rpc.request("initialize", {
        clientInfo: { name: "pairline", title: "Pairline", version: this.options.version },
      });
      rpc.notify("initialized");
      return { rpc };
    } catch (error) {
      rpc.close();
      throw error;
    }
  }

  private getModels(session: Session): Promise<Model[]> {
    session.models ??= this.fetchModels(session.rpc).catch(error => {
      session.models = undefined;
      throw error;
    });
    return session.models;
  }

  private async fetchModels(rpc: RpcConnection): Promise<Model[]> {
    const models: Model[] = [];
    let cursor: string | null = null;
    do {
      const page: ModelPage = await rpc.request("model/list", { includeHidden: false, cursor, limit: 50 });
      models.push(...page.data.filter(model => !model.hidden));
      cursor = page.nextCursor;
    } while (cursor);
    return models;
  }

  private async getMcpOverrides(session: Session): Promise<Record<string, { enabled: false }>> {
    if (session.mcpOverrides) return session.mcpOverrides;
    const { config } = await session.rpc.request<{ config: { mcp_servers?: Record<string, unknown> } }>(
      "config/read", { includeLayers: false, cwd: this.options.cwd },
    );
    session.mcpOverrides = Object.fromEntries(Object.keys(config.mcp_servers ?? {}).map(name => [name, { enabled: false }]));
    return session.mcpOverrides;
  }

  private async openLogin(openUrl: (url: string) => PromiseLike<boolean>): Promise<void> {
    const { rpc } = await this.connect();
    if (await this.isSignedIn()) return;
    const login = await rpc.request<{ type: string; loginId: string; authUrl: string }>(
      "account/login/start", { type: "chatgpt" },
    );
    if (login.type !== "chatgpt" || !login.loginId || !login.authUrl) throw new Error("Codex не начал вход через ChatGPT.");

    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        unsubscribe();
        if (!error) {
          resolve();
          return;
        }
        void rpc.request("account/login/cancel", { loginId: login.loginId }, 2000).catch(() => {});
        reject(error);
      };
      const timer = setTimeout(() => finish(new Error("Вход в ChatGPT не завершён. Запустите вход повторно.")), 180000);
      const unsubscribe = rpc.subscribe(event => {
        if (event.method === "account/login/completed" && event.params.loginId === login.loginId) {
          finish(event.params.success === true ? undefined : new Error("Codex не завершил вход через ChatGPT."));
        }
      }, finish);
      void Promise.resolve().then(() => openUrl(login.authUrl)).then(opened => {
        if (!opened) throw new Error("Не удалось открыть браузер. Можно войти командой codex login.");
      }).catch(finish);
    });
  }
}
