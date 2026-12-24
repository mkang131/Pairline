const { appendFileSync } = require("node:fs");
const { createInterface } = require("node:readline");

const turns = new Map();
const unresponsiveTurns = new Set();
let threads = 0;
let rateReads = 0;
const send = value => process.stdout.write(`${JSON.stringify(value)}\n`);
const log = (method, details) => appendFileSync(process.env.PAIRLINE_TEST_EVENTS, `${JSON.stringify({ method, ...details })}\n`);
const notify = (method, params) => send({ method, params });

createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => send({ id, result });
  switch (method) {
    case "initialize": return reply({ userAgent: "pairline-test" });
    case "account/read": return reply({ account: { type: "chatgpt" } });
    case "account/rateLimits/read": {
      log(method, { count: ++rateReads });
      return reply({ rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 84, windowDurationMins: 300, resetsAt: 1781654400 },
        secondary: { usedPercent: 49, windowDurationMins: 10080, resetsAt: 1782086400 },
      } });
    }
    case "model/list": return reply({ data: [
      { model: "test-light", displayName: "Test Light", hidden: false, isDefault: true, supportedReasoningEfforts: [] },
      { model: "test-power", displayName: "Test Power", hidden: false, isDefault: false, supportedReasoningEfforts: [] },
      { model: "hidden-test", displayName: "Hidden", hidden: true, isDefault: false, supportedReasoningEfforts: [] },
    ], nextCursor: null });
    case "config/read": return reply({ config: { mcp_servers: {} } });
    case "thread/start": {
      const threadId = `thread-${++threads}`;
      log(method, { threadId, model: params.model, instructions: params.developerInstructions });
      // The first allocation outlives its caller, exercising late unsubscribe.
      if (threads === 1) return setTimeout(() => reply({ thread: { id: threadId } }), 1100);
      return reply({ thread: { id: threadId } });
    }
    case "thread/unsubscribe":
      log(method, { threadId: params.threadId });
      return reply({ status: "unsubscribed" });
    case "turn/start": {
      const { threadId } = params;
      const turnId = `${threadId}-turn`;
      const input = JSON.parse(params.input[0].text);
      log(method, { threadId, input });
      reply({ turn: { id: turnId } });
      const short = input.excerpt.some(line => line.includes("// short"));
      const hung = input.excerpt.some(line => line.includes("slow-cancel"));
      if (hung) unresponsiveTurns.add(threadId);
      const delay = hung ? 60000 : input.excerpt.some(line => line.includes("slow-new")) ? 1800
        : input.excerpt.some(line => /, lim\)/.test(line)) ? 1200 : 35;
      const timer = setTimeout(() => {
        turns.delete(threadId);
        const index = input.excerpt.findIndex(line => line.includes("return value;")) + 1;
        const edit = index > 0 ? { startLine: index, endLine: index,
          replacement: short ? "  return Math.min(value, limit);" : "  return Math.min(\n    value, limit);" } : null;
        notify("item/completed", { threadId, turnId, item: { type: "agentMessage", text: JSON.stringify({ edit }) } });
        notify("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
        log("turn/completed", { threadId });
      }, delay);
      turns.set(threadId, timer);
      return;
    }
    case "turn/interrupt":
      clearTimeout(turns.get(params.threadId));
      turns.delete(params.threadId);
      log(method, { threadId: params.threadId });
      reply({});
      if (unresponsiveTurns.delete(params.threadId)) return;
      notify("turn/completed", { threadId: params.threadId, turn: { id: params.turnId, status: "interrupted" } });
      return;
  }
});
