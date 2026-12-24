import { maxInputBytes, serializeInput, type Snapshot } from "../src/suggestions/patch";
import type { Request } from "./protocol";

// The app server limit applies to the serialized message, including line numbers and JSON escapes.
export function browserSnapshot(request: Request): Snapshot {
  const { id, language, code, cursor, problem, insertOnly } = request;
  const snapshot: Snapshot = {
    uri: "browser", version: id, offset: 0, firstLine: 1, eol: "\n",
    language, problem, text: code, cursor, insertOnly, recentChanges: [],
  };
  if (fits(snapshot)) return snapshot;

  // Keep the full code whenever possible. Preserve room for both ends of a long problem.
  const minimum = problem?.slice(0, 256);
  if (!fits({ ...snapshot, problem: minimum })) {
    const length = largestFit(code.length, size => fits({ ...excerpt(snapshot, size), problem: minimum }));
    Object.assign(snapshot, excerpt(snapshot, length));
  }
  if (problem) {
    const length = largestFit(problem.length, size => fits({ ...snapshot, problem: shorten(problem, size) }));
    snapshot.problem = shorten(problem, length);
  }
  return snapshot;
}

function fits(snapshot: Snapshot): boolean {
  return Buffer.byteLength(serializeInput(snapshot), "utf8") <= maxInputBytes;
}

function largestFit(max: number, fitsSize: (size: number) => boolean): number {
  let low = 0;
  let high = max;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fitsSize(middle)) low = middle;
    else high = middle - 1;
  }
  return low;
}

function excerpt(snapshot: Snapshot, length: number): Snapshot {
  const { text, cursor } = snapshot;
  const position = cursor ?? 0;
  let start = Math.max(0, Math.min(position - Math.floor(length / 2), text.length - length));
  let end = start + length;
  if (splitsPair(text, start)) start++;
  if (splitsPair(text, end)) end--;
  return { ...snapshot, text: text.slice(start, end), offset: start, cursor: position - start };
}

function shorten(problem: string, length: number): string {
  if (length >= problem.length) return problem;
  let left = Math.floor(length * 0.6);
  let right = problem.length - (length - left);
  if (splitsPair(problem, left)) left--;
  if (splitsPair(problem, right)) right++;
  return problem.slice(0, left) + "\n…\n" + problem.slice(right);
}

function splitsPair(text: string, index: number): boolean {
  return /[\uD800-\uDBFF]/.test(text.charAt(index - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(index));
}
