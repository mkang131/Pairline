const assert = require("node:assert/strict");
const test = require("node:test");
const { readRateLimits } = require("../dist/codex/rateLimits");

test("reads remaining 5-hour and weekly limits from the Codex bucket", () => {
  const codex = {
    limitId: "codex",
    primary: { usedPercent: 84, windowDurationMins: 300, resetsAt: 1781654400 },
    secondary: { usedPercent: 49, windowDurationMins: 10080, resetsAt: 1782086400 },
  };
  assert.deepEqual(readRateLimits({ rateLimitsByLimitId: { codex }, rateLimits: { limitId: "other" } }), [
    { kind: "primary", label: "5-часовой лимит", shortLabel: "5ч", remaining: 16, resetsAt: 1781654400000 },
    { kind: "secondary", label: "Недельный лимит", shortLabel: "7д", remaining: 51, resetsAt: 1782086400000 },
  ]);
});

test("ignores unrelated notifications and leaves missing windows empty", () => {
  assert.equal(readRateLimits(null), undefined);
  assert.equal(readRateLimits({ rateLimits: { limitId: "codex_other", primary: { usedPercent: 53 } } }), undefined);
  assert.deepEqual(readRateLimits({ rateLimits: { primary: null, secondary: null } }), []);
  assert.deepEqual(readRateLimits({ rateLimits: { primary: { usedPercent: -10 } } }), []);
});

test("labels arbitrary windows and clamps exhausted limits without fabricating a reset time", () => {
  assert.deepEqual(readRateLimits({ rateLimits: {
    primary: { usedPercent: 112, windowDurationMins: 30, resetsAt: null },
    secondary: { usedPercent: 4.1, windowDurationMins: 120, resetsAt: 9e12 },
  } }), [
    { kind: "primary", label: "Лимит на 30 мин", shortLabel: "30м", remaining: 0, resetsAt: undefined },
    { kind: "secondary", label: "Лимит на 2 ч", shortLabel: "2ч", remaining: 95, resetsAt: undefined },
  ]);
  assert.equal(readRateLimits({ rateLimits: { primary: { usedPercent: 20 } } })[0].label, "Основной лимит");
});

test("a partial event preserves the other window until the server explicitly clears it", () => {
  const previous = readRateLimits({ rateLimits: { secondary: { usedPercent: 49, windowDurationMins: 10080 } } });
  const update = readRateLimits({ rateLimits: { primary: { usedPercent: 84, windowDurationMins: 300 } } }, previous);
  assert.deepEqual(update.map(({ kind, remaining }) => [kind, remaining]), [["primary", 16], ["secondary", 51]]);
  assert.deepEqual(readRateLimits({ rateLimits: { secondary: null } }, update), [update[0]]);
});
