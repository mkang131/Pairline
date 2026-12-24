import { hostName, isContestTask, validModel, validRequest, type ModelListResponse, type Request } from "./protocol";

const off = "Pairline · Включить автодополнение на этой вкладке";
const on = "Pairline · Выключить автодополнение на этой вкладке";
const contestKey = (tabId: number) => "contest:" + tabId;
const operations = new Map<number, Promise<void>>();

// Serialize navigation and toolbar clicks so a delayed reinjection cannot undo an explicit stop.
function runForTab(tabId: number, action: () => Promise<void>): Promise<void> {
  const operation = (operations.get(tabId) ?? Promise.resolve()).then(action).catch(async () => {
    await chrome.storage.session.remove(contestKey(tabId));
    await chrome.tabs.sendMessage(tabId, { type: "disable" }).catch(() => {});
    await chrome.action.setTitle({ tabId, title: "Pairline · Chrome не разрешает доступ к этой странице" }).catch(() => {});
  });
  operations.set(tabId, operation);
  return operation.finally(() => {
    if (operations.get(tabId) === operation) operations.delete(tabId);
  });
}

async function stop(tabId: number): Promise<boolean> {
  const stopped = await chrome.tabs.sendMessage(tabId, { type: "disable" }).catch(() => false);
  await chrome.action.setTitle({ tabId, title: off });
  return stopped === true;
}

async function inject(tabId: number): Promise<void> {
  // Choose a single document even if the page embeds several editable frames.
  const frames = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: () => document.hasFocus() && document.activeElement?.tagName !== "IFRAME",
  });
  const frame = frames.find(item => item.result) ?? frames.find(item => item.frameId === 0);
  if (!frame) throw new Error("No accessible editor frame");
  const target = { tabId, documentIds: [frame.documentId] };
  await chrome.scripting.executeScript({ target, files: ["editor.js"], world: "MAIN" });
  await chrome.scripting.executeScript({ target, files: ["content.js"] });
  await chrome.action.setTitle({ tabId, title: on });
}

chrome.action.onClicked.addListener(tab => {
  const tabId = tab.id;
  if (tabId === undefined) return;
  return runForTab(tabId, async () => {
    const key = contestKey(tabId);
    const enabled = (await chrome.storage.session.get(key))[key] === true;
    if (enabled) await chrome.storage.session.remove(key);
    if (await stop(tabId) || enabled) return;
    if (!/^https?:\/\//.test(tab.url ?? "")) throw new Error("Unsupported page");
    await inject(tabId);
    if (isContestTask(tab.url)) await chrome.storage.session.set({ [key]: true });
  });
});

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (!change.status && change.url === undefined) return;
  runForTab(tabId, async () => {
    const key = contestKey(tabId);
    const enabled = (await chrome.storage.session.get(key))[key] === true;
    if (!enabled || !isContestTask(tab.url)) {
      if (enabled) await chrome.storage.session.remove(key);
      if (change.status === "loading" || change.url !== undefined || enabled) await stop(tabId);
      return;
    }
    // A same-document navigation keeps the existing listeners. A reload needs a new script.
    if (tab.status !== "complete") return;
    const running = await chrome.tabs.sendMessage(tabId, { type: "contestNavigation" }).catch(() => false);
    if (running) await chrome.action.setTitle({ tabId, title: on });
    else await inject(tabId);
  });
});

chrome.tabs.onRemoved.addListener(tabId => {
  runForTab(tabId, () => chrome.storage.session.remove(contestKey(tabId)));
});

chrome.runtime.onMessage.addListener((message, sender) => {
  const tabId = sender.tab?.id;
  if (message?.type !== "editorDetached" || sender.id !== chrome.runtime.id || tabId === undefined) return;
  void chrome.action.setTitle({ tabId, title: "Pairline · Редактор изменился. Включите автодополнение заново." }).catch(() => {});
});

// Only the extension's options page may request the account's model catalog.
chrome.runtime.onMessage.addListener((message, sender, sendResponse: (reply: ModelListResponse) => void) => {
  if (message?.type !== "listModels" || sender.id !== chrome.runtime.id
    || sender.url !== chrome.runtime.getURL("options.html")) return;
  const host = chrome.runtime.connectNative(hostName);
  let done = false;
  const finish = (reply: ModelListResponse) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    sendResponse(reply);
    host.disconnect();
  };
  const timer = setTimeout(() => finish({ type: "listModels", error: "Codex не ответил вовремя." }), 30000);
  host.onMessage.addListener(reply => {
    if (reply?.type === "listModels") finish(reply);
  });
  host.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    finish({ type: "listModels", error: "Проверьте установку native host и подключение Codex." });
  });
  host.postMessage({ type: "listModels" });
  return true;
});

chrome.runtime.onConnect.addListener(port => {
  const sender = port.sender;
  if (port.name !== "pairline" || sender?.id !== chrome.runtime.id || sender.tab?.id === undefined
    || !/^https?:\/\//.test(sender.url ?? "")) {
    port.disconnect();
    return;
  }
  let host: chrome.runtime.Port | undefined;
  let active = 0;
  port.onMessage.addListener(message => {
    if (message?.cancel === active && active) {
      host?.postMessage({ cancel: active });
      active = 0;
      return;
    }
    if (!validRequest(message)) {
      if (Number.isSafeInteger(message?.id)) {
        port.postMessage({ id: message.id, error: "Pairline не смог обработать параметры редактора." });
      }
      return;
    }
    active = message.id;
    void forward(message);
  });
  async function forward(message: Request): Promise<void> {
    let model: string;
    try {
      const saved = await chrome.storage.local.get("model");
      model = validModel(saved.model) ? saved.model : "";
    } catch {
      if (active === message.id) {
        active = 0;
        port.postMessage({ id: message.id, error: "Не удалось прочитать выбранную модель Pairline." });
      }
      return;
    }
    // Cancellation or a later editor event may arrive while reading settings.
    if (active !== message.id) return;
    if (!host) {
      host = chrome.runtime.connectNative(hostName);
      host.onMessage.addListener(reply => {
        if (reply.id !== active) return;
        active = 0;
        port.postMessage(reply);
      });
      host.onDisconnect.addListener(() => {
        const error = chrome.runtime.lastError?.message;
        host = undefined;
        if (active) {
          port.postMessage({ id: active, error: error
            ? "Запустите install.ps1 для подключения Pairline к Chrome."
            : "Соединение с Codex закрыто." });
          active = 0;
        }
      });
    }
    host.postMessage({ ...message, model });
  }
  port.onDisconnect.addListener(() => {
    active = 0;
    host?.disconnect();
  });
});
