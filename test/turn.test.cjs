const assert = require("node:assert/strict");
const test = require("node:test");
const { runTurn } = require("../dist/codex/turn");

class Transport {
  requests = [];
  constructor() {
    this.start = new Promise(resolve => { this.replyToStart = resolve; });
  }
  request(method, params) {
    this.requests.push({ method, params });
    return method === "turn/start" ? this.start : Promise.resolve({});
  }
  subscribe(listener, onClose) {
    this.listener = listener;
    this.onClose = onClose;
    return () => { this.listener = undefined; };
  }
  emit(method, params) {
    this.listener?.({ method, params });
  }
  close(error) { this.onClose(error); }
}

test("waits for completed turn and takes only the agent text from its thread", async () => {
  const rpc = new Transport();
  const result = runTurn(rpc, "thread", "example", "low", new AbortController().signal);
  rpc.replyToStart({ turn: { id: "turn" } });
  rpc.emit("item/completed", { threadId: "thread", item: { type: "agentMessage", text: '{"edit":null}' } });
  rpc.emit("item/completed", { threadId: "other", item: { type: "agentMessage", text: "noise" } });
  rpc.emit("item/completed", { threadId: "thread", item: { type: "agentMessage", phase: "commentary", text: "noise" } });
  rpc.emit("turn/completed", { threadId: "thread", turn: { status: "completed" } });
  assert.equal(await result, '{"edit":null}');
  assert.equal(rpc.listener, undefined);
});

test("interrupts even if the user types again before turn/start replies", async () => {
  const rpc = new Transport();
  const abort = new AbortController();
  const result = runTurn(rpc, "thread", "example", undefined, abort.signal);
  abort.abort();
  rpc.replyToStart({ turn: { id: "cancelled-turn" } });
  await Promise.resolve();
  assert.deepEqual(rpc.requests.at(-1), {
    method: "turn/interrupt", params: { threadId: "thread", turnId: "cancelled-turn" },
  });
  rpc.emit("turn/completed", { threadId: "thread", turn: { status: "interrupted" } });
  assert.equal(await result, undefined);
});

test("accepts the final structured reply in the completed turn when no item event was sent", async () => {
  const rpc = new Transport();
  const result = runTurn(rpc, "thread", "example", undefined, new AbortController().signal);
  rpc.replyToStart({ turn: { id: "turn" } });
  rpc.emit("turn/completed", {
    threadId: "thread",
    turn: {
      status: "completed",
      items: [
        { type: "agentMessage", text: '{"edit":null}', phase: "final_answer" },
        { type: "agentMessage", text: "commentary", phase: "commentary" },
      ],
    },
  });
  assert.equal(await result, '{"edit":null}');
});

test("a failed turn rejects and releases its subscription", async () => {
  const rpc = new Transport();
  const result = runTurn(rpc, "thread", "example", undefined, new AbortController().signal);
  rpc.replyToStart({ turn: { id: "turn" } });
  rpc.emit("turn/completed", { threadId: "thread", turn: { status: "failed" } });
  await assert.rejects(result, /Codex/);
  assert.equal(rpc.listener, undefined);
});

test("does not start an already cancelled turn", async () => {
  const rpc = new Transport();
  const abort = new AbortController();
  abort.abort();
  assert.equal(await runTurn(rpc, "thread", "example", undefined, abort.signal), undefined);
  assert.deepEqual(rpc.requests, []);
});
