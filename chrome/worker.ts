import { hostName, validModel, validRequest, type ModelListResponse, type Request } from "./protocol";

const toggling = new Set<number>();
const off = "Pairline · Включить подсказки на этой вкладке";

async function setStatus(tabId: number, text: string, title: string): Promise<void> {
  await chrome.action.setBadgeText({ tabId, text });
  await chrome.action.setTitle({ tabId, title });
}

// Chrome can clear the badge while the same document is still running its content script.
async function stop(tabId: number): Promise<boolean> {
  const stopped = await chrome.tabs.sendMessage(tabId, { type: "disable" }).catch(() => false);
  await setStatus(tabId, "", off);
  return stopped === true;
}

async function toggle(tab: chrome.tabs.Tab): Promise<void> {
  const tabId = tab.id;
  if (tabId === undefined || toggling.has(tabId)) return;
  toggling.add(tabId);
  try {
    if (await stop(tabId)) return;
    if (!/^https?:\/\//.test(tab.url ?? "")) throw new Error("Unsupported page");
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
    await chrome.action.setBadgeBackgroundColor({ tabId, color: "#156e54" });
    await setStatus(tabId, "ON", "Pairline · Выключить подсказки на этой вкладке");
  } catch {
    await chrome.tabs.sendMessage(tabId, { type: "disable" }).catch(() => {});
    await setStatus(tabId, "!", "Pairline · Chrome не разрешает доступ к этой странице").catch(() => {});
  } finally {
    toggling.delete(tabId);
  }
}

chrome.action.onClicked.addListener(toggle);
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === "loading" || change.url !== undefined) void stop(tabId).catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender) => {
  const tabId = sender.tab?.id;
  if (message?.type !== "editorDetached" || sender.id !== chrome.runtime.id || tabId === undefined) return;
  void setStatus(tabId, "", "Pairline · Редактор изменился. Включите подсказки заново.").catch(() => {});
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
