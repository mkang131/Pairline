import { hostName, taskPath, validRequest } from "./protocol";

chrome.runtime.onConnect.addListener(port => {
  const sender = port.sender;
  const url = sender?.url && new URL(sender.url);
  if (port.name !== "pairline" || sender?.id !== chrome.runtime.id || sender.frameId !== 0
    || !url || url.origin !== "https://new.contest.yandex.ru" || !taskPath.test(url.pathname)) {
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
    if (!validRequest(message)) return;
    active = message.id;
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
    host.postMessage(message);
  });
  port.onDisconnect.addListener(() => {
    active = 0;
    host?.disconnect();
  });
});
