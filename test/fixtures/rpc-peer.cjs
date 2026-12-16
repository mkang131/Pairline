const { createInterface } = require("node:readline");

const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = message => process.stdout.write(`${JSON.stringify(message)}\r\n`);
let initialized = false;
let serverRequestId;

reader.on("line", line => {
  const { id, method, params, error } = JSON.parse(line);
  switch (method) {
    case "initialized":
      initialized = true;
      break;
    case "split": {
      const result = Buffer.from(`${JSON.stringify({ id, result: "Привет" })}\r\n`);
      const boundary = result.indexOf(Buffer.from("П")) + 1;
      process.stdout.write(result.subarray(0, boundary));
      setTimeout(() => process.stdout.write(result.subarray(boundary)), 15);
      break;
    }
    case "echo":
      setTimeout(() => send({ id, result: { value: params.value, initialized } }), params.delay ?? 0);
      break;
    case "failure":
      send({ id, error: { code: -32001, message: "Internal payload" } });
      break;
    case "ask-for-tool":
      serverRequestId = id;
      send({ method: "item/commandExecution/requestApproval", id: "approval", params: {} });
      break;
    case "event":
      send({ method: "item/completed", params: { threadId: "thread-a" } });
      send({ id, result: true });
      break;
    case "malformed":
      process.stdout.write("not-json\n");
      break;
    case undefined:
      if (id === "approval") send({ id: serverRequestId, result: error?.code });
      break;
  }
});
