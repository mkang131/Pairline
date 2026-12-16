import { isRecord, outputSchema } from "../suggestions/patch";
import type { RpcConnection } from "./rpc";

export type TurnTransport = Pick<RpcConnection, "request" | "subscribe" | "close">;

export function runTurn(
  rpc: TurnTransport,
  threadId: string,
  input: string,
  effort: string | undefined,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);

  return new Promise((resolve, reject) => {
    let activeTurn: string | undefined;
    let finalText: string | undefined;
    let interruptTimer: NodeJS.Timeout | undefined;
    let finished = false;
    let timedOut = false;

    const finish = (error?: Error, text?: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(turnTimer);
      clearTimeout(interruptTimer);
      unsubscribe();
      signal.removeEventListener("abort", cancel);
      if (signal.aborted) resolve(undefined);
      else if (error) reject(error);
      else resolve(text);
    };

    const interrupt = () => {
      if (!activeTurn || finished) return;
      void rpc.request("turn/interrupt", { threadId, turnId: activeTurn }, 2000).catch(() => {
        if (!finished) rpc.close(new Error("Codex не подтвердил отмену запроса."));
      });
    };

    const cancel = () => {
      if (finished || interruptTimer) return;
      interruptTimer = setTimeout(() => rpc.close(new Error("Codex не завершил отменённый запрос.")), 2500);
      interrupt();
    };

    const turnTimer = setTimeout(() => {
      timedOut = true;
      cancel();
    }, 24000);

    const unsubscribe = rpc.subscribe(event => {
      if (event.params.threadId !== threadId) return;
      if (event.method === "item/completed") {
        const item = event.params.item;
        if (isRecord(item) && item.type === "agentMessage" && item.phase !== "commentary"
          && typeof item.text === "string") finalText = item.text;
      }
      if (event.method !== "turn/completed" || !isRecord(event.params.turn)) return;
      const { status, items } = event.params.turn;
      if (timedOut) finish(new Error("Codex не успел подготовить предложение."));
      else if (status === "completed") finish(undefined, finalText ?? findFinalText(items));
      else if (status === "interrupted") finish();
      else finish(new Error("Codex не смог подготовить предложение. Проверьте подключение и доступ к модели."));
    }, error => finish(error));

    signal.addEventListener("abort", cancel, { once: true });
    void rpc.request<{ turn?: { id?: string } }>("turn/start", {
      threadId,
      input: [{ type: "text", text: input }],
      effort,
      outputSchema,
    }).then(started => {
      if (finished) return;
      activeTurn = started?.turn?.id;
      if (!activeTurn) finish(new Error("Codex не вернул идентификатор запроса."));
      else if (interruptTimer) interrupt();
    }, finish);
  });
}

function findFinalText(items: unknown): string | undefined {
  if (!Array.isArray(items)) return undefined;
  for (let index = items.length - 1; index >= 0; index--) {
    const item: unknown = items[index];
    if (isRecord(item) && item.type === "agentMessage" && item.phase !== "commentary" && typeof item.text === "string") {
      return item.text;
    }
  }
  return undefined;
}
