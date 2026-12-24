import { editorRoot, insert, nativeCompletionVisible, problem, read, undoStop, type State } from "./page";
import { isContestTask, maxCode, type Response } from "./protocol";

interface Pending {
  id: number;
  state: State;
  problem?: string;
  offset: number;
  accepted: boolean;
  completion?: string;
}

let port: chrome.runtime.Port | undefined;
let timer: number | undefined;
let pending: Pending | undefined;
let typing: State | undefined;
let inserting = false;
let sequence = 0;
let composing = false;
let selectedEditor: HTMLElement | null = null;
let lastContext: string | undefined;
const debounceMs = 1001;
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const listeners = new AbortController();
const capture = { capture: true, signal: listeners.signal };
const contest = isContestTask(location.href);
let activatedPage = location.href;
const observer = new MutationObserver(() => {
  if (!syncPage()) return;
  if (selectedEditor && !selectedEditor.isConnected) {
    if (contest) return releaseEditor();
    disable();
    void chrome.runtime.sendMessage({ type: "editorDetached" }).catch(() => {});
  }
});

function syncPage(): boolean {
  if (location.href === activatedPage) return true;
  if (!contest || !isContestTask(location.href)) return false;
  releaseEditor();
  activatedPage = location.href;
  return true;
}

function releaseEditor(): void {
  observer.disconnect();
  reset();
  selectedEditor = null;
  lastContext = undefined;
  port?.disconnect();
  port = undefined;
}

function selectEditor(root: HTMLElement): void {
  if (selectedEditor) return;
  selectedEditor = root;
  observer.observe(document, { childList: true, subtree: true });
}

function reset(): void {
  clearTimeout(timer);
  if (pending && !pending.completion) port?.postMessage({ cancel: pending.id });
  pending = undefined;
  if (typing) {
    const state = typing;
    typing = undefined;
    undoStop(state);
    lastContext = contextKey(read(state.input));
  }
}

function current({ state, problem: task }: Pending, inserted = ""): State | undefined {
  if (location.href !== activatedPage || document.hidden || !state.root.contains(document.activeElement)) return;
  const now = read(state.input);
  if (!now || now.root !== state.root || now.mode !== state.mode || now.language !== state.language
    || now.modelId !== state.modelId || now.cursor !== state.cursor + inserted.length) return;
  if (!inserted && now.modelVersion !== state.modelVersion) return;
  const expected = inserted ? state.text.slice(0, state.cursor) + inserted + state.text.slice(state.cursor) : state.text;
  if (now.text === expected && problem(state.root) === task) return now;
}

function receive(response: Response): void {
  const request = pending;
  if (!request || response.id !== request.id || request.completion) return;
  clearTimeout(timer);
  const { edit, error } = response;
  // Without a preview, only accept additions at the caret. Never replace existing text.
  if (error || !edit || typeof edit.after !== "string" || !edit.after || edit.after.length > 3000
    || edit.before !== "" || edit.start !== request.state.cursor - request.offset || edit.end !== edit.start
    || !current(request)) {
    pending = undefined;
    lastContext = undefined;
    return;
  }
  request.completion = edit.after.replace(/\r\n?/g, "\n");
  if (request.accepted && !nativeCompletionVisible(request.state.root)) typeCompletion(request, request.completion);
}

function contextKey(state?: State, task = state && problem(state.root)): string | undefined {
  return state && JSON.stringify([location.href, task, state.text, state.cursor, state.language, state.mode, state.modelId]);
}

function request(input: HTMLElement, accepted = false): boolean {
  if (location.href !== activatedPage || listeners.signal.aborted) return false;
  const state = read(input);
  if (!state || state.root !== selectedEditor || !state.root.contains(document.activeElement)) return false;
  const task = problem(state.root);
  if (accepted && !state.text && !task) return false;
  const key = contextKey(state, task);
  if (!accepted && lastContext === key) return false;
  lastContext = key;
  const offset = Math.max(0, Math.min(state.cursor - maxCode / 2, state.text.length - maxCode));
  const code = state.text.slice(offset, offset + maxCode);
  const id = ++sequence;
  pending = { id, problem: task, state, offset, accepted };
  timer = window.setTimeout(() => {
    if (pending?.id === id && !pending.completion) {
      reset();
      lastContext = undefined;
    }
  }, 15000);
  if (!port) {
    port = chrome.runtime.connect({ name: "pairline" });
    port.onMessage.addListener(receive);
    const connection = port;
    port.onDisconnect.addListener(() => {
      if (port !== connection) return;
      port = undefined;
      if (pending && !pending.completion) {
        reset();
        lastContext = undefined;
      }
    });
  }
  port.postMessage({
    id, code, cursor: state.cursor - offset, problem: task, language: state.language, insertOnly: true,
  });
  return true;
}

function changed(event: Event): void {
  if (!event.isTrusted || composing || inserting || !(event.target instanceof HTMLElement) || !syncPage()) return;
  const input = event.target;
  const root = editorRoot(input);
  if (!root || (selectedEditor && root !== selectedEditor)) return;
  selectEditor(root);
  reset();
  if (event instanceof InputEvent && ["historyUndo", "historyRedo"].includes(event.inputType)) {
    lastContext = contextKey(read(input));
    return;
  }
  timer = window.setTimeout(() => request(input), debounceMs);
}

function typeCompletion(request: Pending, completion: string): void {
  reset();
  typing = request.state;
  undoStop(typing);
  const characters = [...segmenter.segment(completion)].map(item => item.segment);
  const delay = Math.max(20, Math.min(65, 6000 / characters.length));
  let index = 0;

  function step(): void {
    const state = request.state;
    if (!typing || nativeCompletionVisible(state.root)) return reset();
    const character = characters[index++];
    inserting = true;
    try {
      if (!insert(state, character)) return reset();
    } finally {
      inserting = false;
    }
    if (!typing) return;
    if (index === characters.length) return reset();

    // Wait for private editors to render their new caret before checking the next step.
    const pause = character === "\n" ? 140 : /[ ,;:]/.test(character) ? 35 : 0;
    timer = window.setTimeout(() => {
      const now = current(request, character);
      if (!now) return reset();
      request.state = now;
      step();
    }, delay + pause);
  }
  step();
}

function acceptTab(): boolean {
  const input = document.activeElement;
  if (!(input instanceof HTMLElement)) return false;
  const root = editorRoot(input);
  if (!root || nativeCompletionVisible(root)) {
    reset();
    return false;
  }
  if (pending) {
    if (!current(pending)) {
      reset();
      return false;
    }
    if (pending.completion) {
      typeCompletion(pending, pending.completion);
      return true;
    }
    if (contest) {
      pending.accepted = true;
      return true;
    }
  }
  reset();
  if (!contest) return false;
  selectEditor(root);
  return request(input, true);
}

window.addEventListener("keydown", event => {
  if (!event.isTrusted || event.isComposing || !syncPage()) return;
  if (typing) {
    if (event.key === "Tab" && event.repeat) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    reset();
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    return;
  }
  if (pending?.accepted && event.key !== "Tab" && event.key !== "Escape") reset();
  if (event.altKey || event.shiftKey || event.ctrlKey || event.metaKey) return;
  if (event.key === "Escape" && pending) {
    const native = nativeCompletionVisible(pending.state.root);
    reset();
    if (native) return;
  } else if (event.key !== "Tab" || !acceptTab()) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}, capture);
window.addEventListener("input", changed, capture);
window.addEventListener("keyup", event => {
  if (event.ctrlKey || event.altKey || event.metaKey || event.isComposing || typing) return;
  if (event.key.length === 1 || ["Backspace", "Delete", "Enter"].includes(event.key)) changed(event);
  else if (pending && !current(pending)) reset();
}, capture);
window.addEventListener("compositionstart", () => { composing = true; reset(); }, capture);
window.addEventListener("compositionend", event => { composing = false; changed(event); }, capture);
window.addEventListener("pointerdown", event => {
  reset();
  if (event.isTrusted && syncPage() && !selectedEditor && event.target instanceof HTMLElement) {
    const root = editorRoot(event.target);
    if (root) selectEditor(root);
  }
}, capture);
window.addEventListener("blur", reset, { signal: listeners.signal });
window.addEventListener("popstate", reset, capture);
document.addEventListener("visibilitychange", () => { if (document.hidden) reset(); }, capture);

function disable(): void {
  if (listeners.signal.aborted) return;
  listeners.abort();
  releaseEditor();
  chrome.runtime.onMessage.removeListener(onMessage);
}

function onMessage(message: { type?: string }, _sender: chrome.runtime.MessageSender, respond: (stopped: boolean) => void): void {
  if (message.type === "contestNavigation" && contest) {
    respond(syncPage());
    return;
  }
  if (message.type !== "disable") return;
  disable();
  respond(true);
}

chrome.runtime.onMessage.addListener(onMessage);
window.addEventListener("pagehide", disable, capture);
const focused = document.activeElement;
if (focused instanceof HTMLElement) {
  const root = editorRoot(focused);
  if (root) {
    selectEditor(root);
    if (document.hasFocus() && read(focused)?.text) request(focused);
  }
}
