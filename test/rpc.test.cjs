const assert = require("node:assert/strict");
const { join } = require("node:path");
const test = require("node:test");
const { RpcConnection } = require("../dist/codex/rpc");

function connection(t) {
  const rpc = new RpcConnection(process.execPath, [join(__dirname, "fixtures", "rpc-peer.cjs")], __dirname);
  t.after(() => rpc.close());
  return rpc;
}

test("stdio preserves split UTF-8 frames and matches responses by request ID", async t => {
  const rpc = connection(t);
  rpc.notify("initialized");
  assert.equal(await rpc.request("split", {}), "Привет");
  const arrival = [];
  const slow = rpc.request("echo", { value: "slow", delay: 150 }).then(reply => {
    arrival.push(reply.value);
    return reply;
  });
  const fast = rpc.request("echo", { value: "fast" }).then(reply => {
    arrival.push(reply.value);
    return reply;
  });
  assert.deepEqual(await Promise.all([slow, fast]), [
    { value: "slow", initialized: true }, { value: "fast", initialized: true },
  ]);
  assert.deepEqual(arrival, ["fast", "slow"]);
});

test("passes notifications to subscribers and declines server-initiated tools", async t => {
  const rpc = connection(t);
  const events = [];
  const unsubscribe = rpc.subscribe(event => events.push(event), () => {});
  assert.equal(await rpc.request("event", {}), true);
  unsubscribe();
  assert.equal(await rpc.request("ask-for-tool", {}), -32601);
  assert.equal(await rpc.request("event", {}), true);
  assert.deepEqual(events, [{ method: "item/completed", params: { threadId: "thread-a" } }]);
});

test("reports the failing RPC method and error code without forwarding the backend payload", async t => {
  const rpc = connection(t);
  await assert.rejects(rpc.request("failure", {}), error => {
    assert.match(error.message, /failure.*-32001/);
    assert.doesNotMatch(error.message, /Internal payload/);
    return true;
  });
});

test("timeouts are per request and a transport failure rejects all pending requests", async t => {
  const rpc = connection(t);
  await assert.rejects(rpc.request("silent", {}, 40), /silent/);
  assert.equal(await rpc.request("event", {}), true);
  const pending = rpc.request("silent", {});
  const malformed = rpc.request("malformed", {});
  await Promise.all([
    assert.rejects(pending, /JSON-RPC/),
    assert.rejects(malformed, /JSON-RPC/),
  ]);
  await assert.rejects(rpc.request("echo", {}), /JSON-RPC/);
});
