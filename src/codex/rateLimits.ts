import { isRecord } from "../suggestions/patch";

export interface RateLimitWindow {
  kind: "primary" | "secondary";
  label: string;
  shortLabel: string;
  remaining: number;
  resetsAt?: number;
}

export function readRateLimits(value: unknown, previous: readonly RateLimitWindow[] = []): RateLimitWindow[] | undefined {
  if (!isRecord(value)) return undefined;
  const codex = isRecord(value.rateLimitsByLimitId) ? value.rateLimitsByLimitId.codex : undefined;
  const limits = isRecord(codex) ? codex : value.rateLimits;
  if (!isRecord(limits) || (typeof limits.limitId === "string" && limits.limitId !== "codex")) return undefined;
  const primary = Object.hasOwn(limits, "primary") ? readWindow(limits.primary, "primary") : previous.find(window => window.kind === "primary");
  const secondary = Object.hasOwn(limits, "secondary") ? readWindow(limits.secondary, "secondary") : previous.find(window => window.kind === "secondary");
  return [primary, secondary].filter((window): window is RateLimitWindow => window !== undefined);
}

function readWindow(value: unknown, kind: RateLimitWindow["kind"]): RateLimitWindow | undefined {
  if (!isRecord(value)) return undefined;
  const { usedPercent, windowDurationMins, resetsAt } = value;
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent) || usedPercent < 0) return undefined;
  let label = kind === "primary" ? "Основной лимит" : "Дополнительный лимит";
  let shortLabel = "";
  if (windowDurationMins === 300) {
    label = "5-часовой лимит";
    shortLabel = "5ч";
  } else if (windowDurationMins === 10080) {
    label = "Недельный лимит";
    shortLabel = "7д";
  } else if (typeof windowDurationMins === "number" && Number.isSafeInteger(windowDurationMins) && windowDurationMins > 0) {
    shortLabel = windowDurationMins % 60 === 0 ? `${windowDurationMins / 60}ч` : `${windowDurationMins}м`;
    label = `Лимит на ${windowDurationMins % 60 === 0 ? `${windowDurationMins / 60} ч` : `${windowDurationMins} мин`}`;
  }
  return {
    kind, label, shortLabel,
    remaining: Math.floor(Math.max(0, 100 - usedPercent)),
    resetsAt: typeof resetsAt === "number" && Number.isFinite(resetsAt) && resetsAt > 0 && resetsAt <= 8.64e12
      ? resetsAt * 1000 : undefined,
  };
}
