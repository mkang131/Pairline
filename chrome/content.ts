import { apply, editorRoot, nativeCompletionVisible, problem, read, type State } from "./page";
import { maxCode, type Edit, type Response } from "./protocol";

interface Pending {
  id: number;
  page: string;
  state: State;
  problem?: string;
  offset: number;
  edit?: Edit;
  copyOnly?: boolean;
}

const panel = document.createElement("div");
const ui = panel.attachShadow({ mode: "closed" });
ui.innerHTML = `
  <style>
    :host { all: initial; position: fixed; z-index: 2147483647; font: 13px/1.45 system-ui, sans-serif;
      color: #eef1f6; background: #20232a; border-radius: 9px; box-shadow: 0 4px 16px #0003;
      padding: 8px 10px; max-width: min(440px, 85vw); }
    pre, textarea { font: 14px/1.45 monospace; white-space: pre-wrap; overflow-wrap: anywhere;
      max-height: 32vh; overflow: auto; margin: 0 0 8px; }
    pre { color: #a7ebc7; } del { color: #ffa8a8; }
    textarea { display: block; width: min(420px, 80vw); min-height: 80px; box-sizing: border-box;
      background: #14171c; color: white; border: 1px solid #5b6271; border-radius: 5px; padding: 6px; }
    button { font: inherit; background: #353a44; color: inherit; border: 0; border-radius: 5px;
      padding: 4px 8px; cursor: pointer; margin-right: 4px; }
    button:hover { background: #464d5b; }
    [hidden] { display: none; }
  </style>
  <div role="status"></div>
  <pre hidden><del></del><span></span></pre>
  <textarea aria-label="Правка Pairline" maxlength="3000" spellcheck="false" hidden></textarea>
  <button id="retry" hidden>Повторить запрос</button>
  <section hidden>
    <button id="accept">Tab · Принять</button><button id="edit">Изменить</button><button id="dismiss">Esc</button>
  </section>`;
const status = ui.querySelector("div")!;
const preview = ui.querySelector("pre")!;
const draft = ui.querySelector("textarea")!;
const actions = ui.querySelector("section")!;
const accept = ui.querySelector<HTMLButtonElement>("#accept")!;
const editButton = ui.querySelector<HTMLButtonElement>("#edit")!;
const retryButton = ui.querySelector<HTMLButtonElement>("#retry")!;
panel.style.display = "none";

let port: chrome.runtime.Port | undefined;
let timer: number | undefined;
let pending: Pending | undefined;
let retryable: Pending | undefined;
let sequence = 0;
let applying = false;
let composing = false;
let selectedEditor: HTMLElement | null = null;
let lastContext: string | undefined;
const debounceMs = 1001;
const listeners = new AbortController();
const capture = { capture: true, signal: listeners.signal };
const activatedPage = location.href;
const observer = new MutationObserver(() => {
  if (selectedEditor && !selectedEditor.isConnected) {
    disable();
    void chrome.runtime.sendMessage({ type: "editorDetached" }).catch(() => {});
  }
});

function selectEditor(root: HTMLElement): void {
  if (selectedEditor) return;
  selectedEditor = root;
  observer.observe(document, { childList: true, subtree: true });
}

function hide(): void {
  clearTimeout(timer);
  if (pending && !pending.edit) port?.postMessage({ cancel: pending.id });
  pending = undefined;
  retryable = undefined;
  retryButton.hidden = true;
  draft.hidden = true;
  preview.hidden = true;
  actions.hidden = true;
  accept.hidden = false;
  panel.style.display = "none";
}

function notice(state: State, message: string, retry?: Pending): void {
  hide();
  retryable = retry;
  retryButton.hidden = !retry;
  show(state, message);
  if (!retry) timer = window.setTimeout(hide, 5000);
}

function show(state: State, message: string): void {
  if (!panel.isConnected) document.documentElement.append(panel);
  status.textContent = message;
  panel.style.display = "block";
  const x = Math.max(8, Math.min(state.x, innerWidth - panel.offsetWidth - 8));
  const below = state.y + 6;
  const y = below + panel.offsetHeight < innerHeight ? below : state.y - panel.offsetHeight - 28;
  panel.style.left = x + "px";
  panel.style.top = Math.max(8, y) + "px";
}

function current(request: Pending): boolean {
  const { state } = request;
  if (request.page !== location.href || !state.input.isConnected) return false;
  const now = read(state.input);
  return !!now && now.root === state.root && now.text === state.text && now.cursor === state.cursor
    && now.mode === state.mode && now.language === state.language
    && now.modelId === state.modelId && now.modelVersion === state.modelVersion
    && problem(state.root) === request.problem;
}

function receive(response: Response): void {
  const request = pending;
  if (!request || response.id !== request.id || request.edit) return;
  clearTimeout(timer);
  if (!current(request) || !request.state.root.contains(document.activeElement)) return hide();
  const { edit, error } = response;
  if (error) return notice(request.state, error, request);
  if (!edit) return notice(request.state, "Codex не предложил продолжение.");
  if (typeof edit.after !== "string" || edit.after.length > 3000
    || !Number.isInteger(edit.start) || !Number.isInteger(edit.end)
    || edit.start < 0 || edit.end < edit.start || edit.end > request.state.text.length - request.offset) {
    return notice(request.state, "Некорректный диапазон правки.");
  }
  const start = edit.start + request.offset;
  const end = edit.end + request.offset;
  if (request.state.text.slice(start, end) !== edit.before) return hide();
  request.edit = { ...edit, start, end };
  request.copyOnly = request.state.mode === "insert" && (start !== request.state.cursor || end !== start || !edit.after);
  if (request.copyOnly) {
    draft.value = edit.after;
    draft.hidden = false;
    actions.hidden = false;
    accept.hidden = true;
    editButton.hidden = true;
    show(request.state, "Редактор поддерживает только вставку. Скопируйте замену из черновика вручную.");
    return;
  }
  preview.querySelector("del")!.textContent = edit.before;
  preview.querySelector("span")!.textContent = edit.after;
  preview.hidden = false;
  actions.hidden = false;
  editButton.hidden = false;
  accept.textContent = "Tab · Принять";
  show(request.state, "");
}

function contextKey(state?: State, task = state && problem(state.root)): string | undefined {
  return state && JSON.stringify([location.href, task, state.text, state.cursor, state.language, state.mode, state.modelId]);
}

function request(input: HTMLElement): void {
  if (location.href !== activatedPage || listeners.signal.aborted) return;
  const state = read(input);
  if (!state || state.root !== selectedEditor || !state.root.contains(document.activeElement)) return;
  const task = problem(state.root);
  const key = contextKey(state, task);
  if (lastContext === key) return;
  lastContext = key;
  const offset = Math.max(0, Math.min(state.cursor - maxCode / 2, state.text.length - maxCode));
  const code = state.text.slice(offset, offset + maxCode);
  const id = ++sequence;
  pending = { id, page: location.href, problem: task, state, offset };
  show(state, "Pairline · Codex…");
  timer = window.setTimeout(() => {
    if (pending?.id === id && !pending.edit) notice(state, "Время ожидания истекло.", pending);
  }, 15000);
  if (!port) {
    port = chrome.runtime.connect({ name: "pairline" });
    port.onMessage.addListener(receive);
    port.onDisconnect.addListener(() => {
      port = undefined;
      if (pending && !pending.edit) receive({ id: pending.id, error: "Обновите страницу для подключения Pairline." });
    });
  }
  port.postMessage({
    id, code, cursor: state.cursor - offset, problem: task, language: state.language, insertOnly: state.mode === "insert",
  });
}

function changed(event: Event): void {
  if (!event.isTrusted || composing || applying || !(event.target instanceof HTMLElement) || event.target === panel) return;
  const input = event.target;
  const root = editorRoot(input);
  if (!root || (selectedEditor && root !== selectedEditor)) return;
  selectEditor(root);
  hide();
  if (event instanceof InputEvent && ["historyUndo", "historyRedo"].includes(event.inputType)) {
    lastContext = contextKey(read(input));
    return;
  }
  timer = window.setTimeout(() => request(input), debounceMs);
}

async function commit(): Promise<void> {
  const request = pending;
  if (!request?.edit || request.copyOnly || applying) return;
  const edit = { ...request.edit, after: draft.hidden ? request.edit.after : draft.value };
  hide();
  applying = true;
  try {
    request.state.input.focus({ preventScroll: true });
    // A private editor can restore its rendered caret on the next frame after the draft loses focus.
    if (request.state.mode === "insert") await new Promise(resolve => requestAnimationFrame(resolve));
    if (!listeners.signal.aborted && request.state.root.contains(document.activeElement) && current(request) && !apply(request.state, edit)) {
      notice(request.state, "Не удалось вставить правку.");
    }
    lastContext = contextKey(read(request.state.input));
  } finally {
    applying = false;
  }
}

function dismiss(): void {
  const input = (pending ?? retryable)?.state.input;
  hide();
  input?.focus({ preventScroll: true });
}

editButton.onclick = () => {
  if (!pending?.edit) return;
  draft.value = pending.edit.after;
  preview.hidden = true;
  draft.hidden = false;
  editButton.hidden = true;
  accept.textContent = "Применить";
  show(pending.state, "");
  draft.focus();
  draft.select();
};
retryButton.onclick = () => {
  const previous = retryable;
  if (!previous) return;
  hide();
  previous.state.input.focus({ preventScroll: true });
  if (!current(previous)) return;
  lastContext = undefined;
  request(previous.state.input);
};
accept.onclick = commit;
ui.querySelector<HTMLButtonElement>("#dismiss")!.onclick = dismiss;
ui.addEventListener("mousedown", event => {
  if (event.target instanceof HTMLButtonElement) event.preventDefault();
});

window.addEventListener("keydown", event => {
  if (!event.isTrusted || event.isComposing || event.altKey || event.shiftKey || event.ctrlKey || event.metaKey) return;
  const active = pending ?? retryable;
  if ((event.key === "Tab" || event.key === "Escape") && active && draft.hidden
    && active.state.root.contains(document.activeElement) && nativeCompletionVisible(active.state.root)) {
    // Let the editor accept/dismiss its own completion using its normal keyboard handler.
    hide();
    return;
  }
  if (event.key === "Escape" && (pending || retryable)) {
    event.preventDefault();
    event.stopImmediatePropagation();
    dismiss();
    return;
  }
  if (event.key === "Tab" && pending?.edit && draft.hidden && pending.state.root.contains(document.activeElement)) {
    if (!current(pending)) return hide();
    event.preventDefault();
    event.stopImmediatePropagation();
    commit();
  }
}, capture);
window.addEventListener("input", changed, capture);
window.addEventListener("keyup", event => {
  if (event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return;
  if (event.key.length === 1 || ["Backspace", "Delete", "Enter"].includes(event.key)) changed(event);
  else if (pending && draft.hidden && !current(pending)) hide();
}, capture);
window.addEventListener("compositionstart", () => { composing = true; hide(); }, capture);
window.addEventListener("compositionend", event => { composing = false; changed(event); }, capture);
window.addEventListener("pointerdown", event => {
  if (event.target === panel) return;
  hide();
  if (event.isTrusted && !selectedEditor && event.target instanceof HTMLElement) {
    const root = editorRoot(event.target);
    if (root) selectEditor(root);
  }
}, capture);
window.addEventListener("blur", hide, { signal: listeners.signal });
window.addEventListener("popstate", hide, capture);
document.addEventListener("visibilitychange", () => { if (document.hidden) hide(); }, capture);

function disable(): void {
  if (listeners.signal.aborted) return;
  listeners.abort();
  observer.disconnect();
  hide();
  panel.remove();
  port?.disconnect();
  chrome.runtime.onMessage.removeListener(onMessage);
}

function onMessage(message: { type?: string }, _sender: chrome.runtime.MessageSender, respond: (stopped: boolean) => void): void {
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
