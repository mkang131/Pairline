import { maxProblem, taskPath, type Edit } from "./protocol";

export interface State {
  root: HTMLElement;
  input: HTMLElement;
  text: string;
  cursor: number;
  language: string;
  modelId?: string;
  modelVersion?: number;
  x: number;
  y: number;
  mode: "monaco" | "insert" | "textarea";
}

const editorSelector = ".monaco-editor, .cm-editor, .ace_editor, .CodeMirror";
export const inputSelector = editorSelector + ", textarea, [contenteditable=true], [contenteditable=plaintext-only], [contenteditable='']";
const contest = location.origin === "https://new.contest.yandex.ru" && taskPath.test(location.pathname);

function hidden(element: HTMLElement): boolean {
  if (element.hidden) return true;
  const style = getComputedStyle(element);
  return style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse"
    || style.contentVisibility === "hidden" || Number(style.opacity) === 0;
}

// Some editors put completion widgets outside the editor's DOM.
export function nativeCompletionVisible(root: HTMLElement): boolean {
  const selector = root.matches(".monaco-editor") ? ".suggest-widget.visible"
    : root.matches(".cm-editor") ? ".cm-tooltip-autocomplete"
    : root.matches(".CodeMirror") ? ".CodeMirror-hints"
    : root.matches(".ace_editor") ? ".ace_autocomplete" : "";
  if (!selector) return false;
  return [...document.querySelectorAll<HTMLElement>(selector)].some(widget => {
    const owner = widget.closest(editorSelector);
    const bounds = widget.getBoundingClientRect();
    return (!owner || owner === root) && bounds.width > 0 && bounds.height > 0 && !hiddenInTree(widget);
  });
}

function hiddenInTree(element: HTMLElement): boolean {
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    if (hidden(node)) return true;
  }
  return false;
}

export function editorRoot(input: HTMLElement): HTMLElement | null {
  const root = input.closest<HTMLElement>(editorSelector) ?? input.closest<HTMLElement>(inputSelector);
  if (!root || root.closest("form[role=search], [aria-disabled=true], [aria-readonly=true]")) return null;
  if (root instanceof HTMLTextAreaElement) {
    if (root.disabled || root.readOnly) return null;
    if (contest && (document.querySelector(editorSelector) || !root.closest("main, [role=main], form"))) return null;
  }
  return root;
}

function queryEditor<T>(root: HTMLElement, detail: object): T | undefined {
  let result: T | undefined;
  const receive = (event: Event) => { result = (event as CustomEvent<T>).detail; };
  root.addEventListener("pairline:result", receive);
  try {
    root.dispatchEvent(new CustomEvent("pairline:editor", { detail }));
  } finally {
    root.removeEventListener("pairline:result", receive);
  }
  return result;
}

export function read(input: HTMLElement): State | undefined {
  if (!input.isConnected) return;
  const root = editorRoot(input);
  if (!root || hiddenInTree(root)) return;
  const bounds = root.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return;
  if (root.matches(".monaco-editor")) {
    const result = queryEditor<Omit<State, "mode" | "input" | "root">>(root, {});
    if (result) return { root, input, mode: "monaco", ...result };
  }
  if (root instanceof HTMLTextAreaElement) {
    if (root.selectionStart !== root.selectionEnd) return;
    return {
      root, input, text: root.value, cursor: root.selectionStart, language: language(),
      x: bounds.left + 12, y: bounds.top + 34, mode: "textarea",
    };
  }
  if (!root.matches(editorSelector) && root.isContentEditable) return editable(root, input);
  return visibleCode(root, input);
}

function editable(root: HTMLElement, input: HTMLElement): State | undefined {
  const selection = window.getSelection();
  if (!selection?.rangeCount || !selection.isCollapsed || !root.contains(selection.anchorNode)) return;
  const range = selection.getRangeAt(0);
  const point = range.getBoundingClientRect();
  const { text, cursor } = editableText(root, range);
  if (cursor === undefined) return;
  const bounds = root.getBoundingClientRect();
  return {
    root, input, text, cursor, language: language(), mode: "insert",
    x: point.height ? point.left : bounds.left, y: point.height ? point.bottom : bounds.top + 26,
  };
}

// Map the caret while serializing the same DOM nodes, including line breaks between blocks.
function editableText(root: HTMLElement, range: Range): { text: string; cursor?: number } {
  let text = "";
  let cursor: number | undefined;
  let lineBreak = false;
  const blockSelector = "div,p,pre,li,blockquote,h1,h2,h3,h4,h5,h6";
  function placeholderBreak(node: Node): boolean {
    const parent = node.parentElement;
    return node instanceof HTMLBRElement && !!parent && parent.childNodes.length === 1
      && (parent === root || parent.matches(blockSelector));
  }
  function visit(node: Node): void {
    if (node instanceof Text) {
      if (lineBreak) text += "\n";
      lineBreak = false;
      if (node === range.startContainer) cursor = text.length + range.startOffset;
      text += node.data;
      return;
    }
    if (!(node instanceof HTMLElement) || node.matches("script,style,[contenteditable=false]") || hidden(node)) return;
    if (node instanceof HTMLBRElement) {
      if (lineBreak) text += "\n";
      // A lone BR is the browser's placeholder for an empty editable line.
      if (!placeholderBreak(node)) text += "\n";
      lineBreak = false;
      return;
    }
    const block = node !== root && node.matches(blockSelector);
    if (block && text && !text.endsWith("\n")) lineBreak = true;
    for (let index = 0; index <= node.childNodes.length; index++) {
      if (node === range.startContainer && index === range.startOffset) cursor = text.length + Number(lineBreak);
      const child = node.childNodes[index];
      if (child) visit(child);
    }
    if (block) lineBreak = !text.endsWith("\n") || (node.firstChild !== null && placeholderBreak(node.firstChild));
  }
  visit(root);
  return { text, cursor: cursor === undefined ? undefined : Math.min(cursor, text.length) };
}

// Bundled editors may expose only the rendered lines. In that case only insert at the caret.
function visibleCode(root: HTMLElement, input: HTMLElement): State | undefined {
  const cursorSelector = ".cursor, .cm-cursor, .ace_cursor, .CodeMirror-cursor";
  const caret = root.querySelector<HTMLElement>(cursorSelector);
  const lines = [...root.querySelectorAll<HTMLElement>(".view-line, .cm-line, .ace_line, .CodeMirror-line")]
    .filter(line => line.getClientRects().length > 0 && !hiddenInTree(line));
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed && root.contains(selection.anchorNode)) return;
  if (root.querySelector(".selected-text, .cm-selectionBackground, .ace_selection")) return;
  if (root.querySelectorAll(cursorSelector).length > 1) return;
  const point = caret?.getBoundingClientRect() ?? (selection?.rangeCount ? selection.getRangeAt(0).getBoundingClientRect() : undefined);
  if (!point || !point.height) return;
  const index = lines.findIndex(line => {
    const bounds = line.getBoundingClientRect();
    return point.top + point.height / 2 >= bounds.top && point.top + point.height / 2 < bounds.bottom;
  });
  const line = lines[index];
  if (!line) return;
  const range = document.createRange();
  range.selectNodeContents(line);
  const hit = document.caretRangeFromPoint(point.left + 1, point.top + point.height / 2);
  if (hit && line.contains(hit.startContainer)) range.setEnd(hit.startContainer, hit.startOffset);
  else if (line.textContent && point.left < range.getBoundingClientRect().right - 2) return;
  const text = lines.map(item => visibleLineText(item));
  const cursor = text.slice(0, index).reduce((sum, item) => sum + item.length + 1, 0) + visibleLineText(line, range).length;
  return { root, input, text: text.join("\n"), cursor, language: language(), x: point.left, y: point.bottom, mode: "insert" };
}

// Read exactly the same visible text nodes for the full line and the caret prefix.
function visibleLineText(line: HTMLElement, prefix?: Range): string {
  let text = "";
  function visit(node: Node): void {
    if (node instanceof Text) {
      if (!prefix) text += node.data;
      else if (node === prefix.endContainer) text += node.data.slice(0, prefix.endOffset);
      else if (prefix.comparePoint(node, node.length) === 0) text += node.data;
      return;
    }
    if (!(node instanceof HTMLElement) || node.matches("script,style") || hidden(node)) return;
    for (const child of node.childNodes) visit(child);
  }
  visit(line);
  return text.replaceAll("\u00a0", " ");
}

function language(): string {
  return /python/i.test(document.title) ? "python" : "code";
}

export function problem(root: HTMLElement): string | undefined {
  if (!contest) return;
  const headings = document.querySelectorAll<HTMLElement>("h1,h2,h3,h4,[role=heading],p,div,span,strong,b");
  for (const heading of headings) {
    if (heading.childElementCount > 2 || !/^формат ввода\s*:?$/i.test(heading.textContent?.trim() ?? "")) continue;
    if (!heading.getClientRects().length || root.contains(heading)) continue;
    let panel = heading.parentElement;
    while (panel && !panel.contains(root) && !panel.querySelector(inputSelector)) {
      const text = panel.innerText.trim();
      if (/формат вывода/i.test(text) && text.length > 50) {
        let outer = panel.parentElement;
        while (outer && !outer.contains(root) && !outer.querySelector(inputSelector)) {
          if (/решения|отправить/i.test(outer.innerText.slice(0, 100))) break;
          panel = outer;
          outer = outer.parentElement;
        }
        const body = panel.innerText.trim();
        return body.length <= maxProblem ? body : body.slice(0, 5000) + "\n…\n" + body.slice(-2997);
      }
      panel = panel.parentElement;
    }
  }
}

export function apply(state: State, edit: Edit): boolean {
  const { root, input, mode, text, cursor } = state;
  if (mode === "monaco") return queryEditor<boolean>(root, {
    edit, expected: text, cursor, language: state.language, modelId: state.modelId, modelVersion: state.modelVersion,
  }) === true;
  if (document.activeElement !== input && !root.contains(document.activeElement)) return false;
  if (root instanceof HTMLTextAreaElement) {
    root.setSelectionRange(edit.start, edit.end);
    return document.execCommand("insertText", false, edit.after);
  }
  if (edit.start !== cursor || edit.end !== cursor || !edit.after) return false;
  if (!root.matches(editorSelector) && root.isContentEditable) return document.execCommand("insertText", false, edit.after);
  // Editors with a private model handle paste as one undoable change. The system clipboard is untouched.
  const data = new DataTransfer();
  data.setData("text/plain", edit.after);
  return !input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
}
