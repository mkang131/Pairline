import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { isRecord } from "../suggestions/patch";

type Process = ChildProcessByStdio<Writable, Readable, null>;

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export interface Notification {
  method: string;
  params: Record<string, unknown>;
}

export class RpcConnection {
  private readonly child: Process;
  private readonly reader: Interface;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly listeners = new Set<(event: Notification) => void>();
  private readonly onClose = new Set<(error: Error) => void>();
  private id = 0;
  private failure: Error | undefined;

  constructor(executable: string, args: string[], cwd: string) {
    this.child = spawn(executable, args, { cwd, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    this.reader = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.reader.on("line", line => this.receive(line));
    this.child.stdin.on("error", () => this.close(new Error("Потеряно соединение с Codex App Server.")));
    this.child.on("error", error => this.close(new Error(`Не удалось запустить Codex App Server (${error.name}).`)));
    this.child.on("close", code => this.close(new Error(`Codex App Server завершился (код ${code ?? "—"}).`)));
  }

  request<T>(method: string, params?: object, timeout = 10000): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.id;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex не ответил на ${method} вовремя.`));
      }, timeout);
      this.pending.set(id, { method, resolve: value => resolve(value as T), reject, timer });
      this.send({ id, method, params });
    });
  }

  notify(method: string): void {
    this.send({ method });
  }

  subscribe(listener: (event: Notification) => void, closed: (error: Error) => void): () => void {
    if (this.failure) {
      queueMicrotask(() => closed(this.failure!));
      return () => {};
    }
    this.listeners.add(listener);
    this.onClose.add(closed);
    return () => {
      this.listeners.delete(listener);
      this.onClose.delete(closed);
    };
  }

  close(error = new Error("Соединение с Codex закрыто.")): void {
    if (this.failure) return;
    this.failure = error;
    this.reader.close();
    this.child.stdin.end();
    this.child.kill();
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    for (const listener of this.onClose) listener(error);
    this.onClose.clear();
    this.listeners.clear();
  }

  private send(message: object): void {
    if (this.failure) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private receive(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.close(new Error("Codex App Server вернул сообщение вне протокола JSON-RPC."));
      return;
    }
    if (!isRecord(message)) return;

    if (typeof message.method === "string") {
      if (typeof message.id === "number" || typeof message.id === "string") {
        this.send({ id: message.id, error: { code: -32601, message: "Pairline does not provide agent tools." } });
      } else if (isRecord(message.params)) {
        const event = { method: message.method, params: message.params };
        for (const listener of this.listeners) listener(event);
      }
      return;
    }

    if (typeof message.id !== "number") return;
    const request = this.pending.get(message.id);
    if (!request) return;
    this.pending.delete(message.id);
    clearTimeout(request.timer);
    if (isRecord(message.error)) {
      const code = typeof message.error.code === "number" ? `, код ${message.error.code}` : "";
      request.reject(new Error(`Ошибка ответа Codex (${request.method}${code}).`));
    } else {
      request.resolve(message.result);
    }
  }
}
