const { test } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { cpSync, mkdtempSync, writeFileSync, readFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const pageUrl = "https://new.contest.yandex.ru/contests/41233/problems?id=1";
const output = '"Как Вас зовут?\\n")';
const pageHtml = `<!doctype html><meta charset="utf-8"><title>Основы Python</title>
  <main style="display:flex"><article style="width:40%">
    <h1>Привет всем!</h1><p>Спросите имя пользователя и поприветствуйте его.</p>
    <h2>Формат ввода</h2><p>Одна строка</p><h2>Формат вывода</h2><p>Как Вас зовут?</p>
  </article><div id="code" style="width:50%;height:370px"></div></main>
  <button>Отправить</button><textarea id="other"></textarea>`;

// Only the native connection is replaced. Chrome runs the real MV3 worker and content scripts.
function mockNative() {
  globalThis.requests = [];
  chrome.action.onClicked.addListener = listener => { globalThis.clickAction = listener; };
  chrome.runtime.connectNative = () => {
    let reply;
    return {
      onMessage: { addListener: fn => { reply = fn; } },
      onDisconnect: { addListener: () => {} }, disconnect() {},
      postMessage(message) {
        requests.push(message);
        if (!message.id) return;
        const { id, code, cursor } = message;
        const after = '"Как Вас зовут?\\n")';
        const edit = { start: cursor, end: cursor, before: "", after };
        if (code.endsWith("old")) Object.assign(edit, { start: cursor - 3, before: "old", after: "new" });
        setTimeout(() => reply({ id, edit }), code.includes("slow") ? 1100 : 20);
      },
    };
  };
}

test("Chrome extension in a clean Chromium profile", { timeout: 65000 }, async t => {
  const folder = mkdtempSync(resolve(".pairline-build/chrome-test-"));
  const extension = join(folder, "extension");
  cpSync(resolve(".pairline-build/chrome/extension"), extension, { recursive: true });
  const manifestFile = join(extension, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestFile));
  assert.deepEqual(manifest.permissions, ["activeTab", "scripting", "nativeMessaging"]);
  assert.equal(manifest.content_scripts, undefined);
  assert.equal(manifest.host_permissions, undefined);
  // The headless browser cannot click its toolbar. Grant access only to the fixture origins.
  manifest.host_permissions = ["https://new.contest.yandex.ru/*", "https://editor.test/*"];
  writeFileSync(manifestFile, JSON.stringify(manifest));
  const workerFile = join(extension, "worker.js");
  writeFileSync(workerFile, "(" + mockNative + ")();\n" + readFileSync(workerFile, "utf8"));
  const contentFile = join(extension, "content.js");
  writeFileSync(contentFile, readFileSync(contentFile, "utf8").replace('mode: "closed"', 'mode: "open"'));
  const browser = await chromium.launchPersistentContext(join(folder, "profile"), {
    channel: "chromium", headless: true,
    executablePath: process.env.PAIRLINE_CHROMIUM,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension],
  });
  t.after(() => browser.close());
  const page = browser.pages()[0];
  page.setDefaultTimeout(4500);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const worker = browser.serviceWorkers()[0] ?? await browser.waitForEvent("serviceworker");
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/contests/41233/problems" || url.pathname === "/editor") {
      return route.fulfill({ contentType: "text/html", body: pageHtml });
    }
    if (url.pathname.startsWith("/vs/")) return route.fulfill({ path: resolve("node_modules/monaco-editor/min" + url.pathname) });
    return route.abort();
  });
  const preview = page.locator("pre span");
  const draft = page.getByLabel("Правка Pairline");
  const requests = () => worker.evaluate(() => globalThis.requests);
  const toggle = () => worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    await globalThis.clickAction(tab);
    return chrome.action.getBadgeText({ tabId: tab.id });
  });
  const type = async code => {
    await page.keyboard.type(code);
    await preview.waitFor();
  };
  await page.goto(pageUrl);
  await page.locator("#code").evaluate(element => { element.innerHTML = '<textarea id="input"></textarea>'; });
  const field = page.locator("#input");
  await field.focus();
  assert.equal(await toggle(), "ON");
  await type("name = input(");
  const [first] = await requests();
  assert.match(first.problem, /Привет всем!.*Формат ввода.*Как Вас зовут\?/s);
  assert.doesNotMatch(first.problem, /Отправить/);
  assert.equal(first.code, "name = input(");
  assert.equal(first.language, "python");
  assert.equal(await preview.textContent(), output);
  await page.keyboard.press("Tab");
  assert.equal(await field.inputValue(), first.code + output);
  await page.keyboard.press("Control+z");
  assert.equal(await field.inputValue(), first.code);
  await type("x");
  await page.getByText("Изменить").click();
  await draft.fill("edited");
  await page.getByText("Применить").click();
  assert.equal(await field.inputValue(), first.code + "xedited");
  await type("old");
  await page.keyboard.press("Escape");
  assert.equal(await field.inputValue(), first.code + "xeditedold");
  await type("old");
  await page.keyboard.press("Tab");
  assert.equal(await field.inputValue(), first.code + "xeditedoldnew");
  await page.keyboard.type("slow");
  await page.getByText("Pairline · Codex…").waitFor();
  await page.keyboard.press("x");
  await preview.waitFor();
  assert.ok((await requests()).some(item => item.cancel));
  await page.evaluate(() => { history.pushState({}, "", "?id=2"); });
  await page.keyboard.press("Tab");
  assert.ok((await field.inputValue()).endsWith("slowx"));
  await page.locator("#other").focus();
  await page.keyboard.type("unrelated");
  await page.waitForTimeout(650);
  assert.ok(!(await requests()).some(item => item.code === "unrelated"));
  for (const exposed of [true, false]) {
    await page.goto(pageUrl);
    assert.equal(await toggle(), "ON");
    await page.addScriptTag({ url: "/vs/loader.js" });
    await page.evaluate(exposed => new Promise(resolve => {
      require.config({ paths: { vs: "/vs" } });
      require(["vs/editor/editor.main"], () => {
        window.instance = monaco.editor.create(document.querySelector("#code"), {
          language: "python", minimap: { enabled: false }, automaticLayout: true,
          quickSuggestions: false, suggestOnTriggerCharacters: false, autoClosingBrackets: "never",
        });
        if (!exposed) window.monaco = undefined;
        instance.focus();
        resolve();
      });
    }), exposed);
    await type("name = input(");
    await page.keyboard.press("Tab");
    await page.waitForFunction(() => instance.getValue().includes("Как Вас зовут?"));
    assert.equal(await page.evaluate(() => instance.getValue()), first.code + output, "Monaco exposed=" + exposed);
    await page.keyboard.press("Control+z");
    assert.equal(await page.evaluate(() => instance.getValue()), first.code);
    await type("x");
    await page.getByText("Изменить").click();
    await draft.fill("edited");
    await page.getByText("Применить").click();
    await page.waitForFunction(() => instance.getValue().endsWith("edited"));
    assert.equal(await page.evaluate(() => instance.getValue()), first.code + "xedited", "Draft on Monaco exposed=" + exposed);
    await type("y");
    await page.locator("article p").first().evaluate(element => { element.textContent = "Другая задача"; });
    await page.keyboard.press("Tab");
    assert.ok(!(await page.evaluate(() => instance.getValue())).includes(output));
  }
  await page.goto("https://editor.test/editor");
  const plain = page.locator("#other");
  await plain.focus();
  const before = (await requests()).length;
  await page.keyboard.type("name = input(");
  await page.waitForTimeout(650);
  assert.equal((await requests()).length, before);
  assert.equal(await toggle(), "ON");
  await preview.waitFor();
  assert.equal((await requests()).at(-1).problem, undefined);
  await page.keyboard.press("Tab");
  assert.equal(await plain.inputValue(), "name = input(" + output);
  const second = await browser.newPage();
  await second.route("**/*", route => route.fulfill({ contentType: "text/html", body: pageHtml }));
  await second.goto("https://editor.test/editor");
  await second.locator("#other").focus();
  await second.keyboard.type("isolated");
  await second.waitForTimeout(650);
  assert.ok(!(await requests()).some(item => item.code === "isolated"));
  await second.close();
  await page.bringToFront();
  await plain.focus();
  await type("x");
  assert.equal(await toggle(), "");
  await preview.waitFor({ state: "hidden" });
  const paused = (await requests()).length;
  await page.keyboard.type("y");
  await page.waitForTimeout(650);
  assert.equal((await requests()).length, paused);
  await page.locator("#code").evaluate(element => {
    element.innerHTML = '<pre contenteditable="true" id="editable"></pre><input type="password" id="secret">';
  });
  const editable = page.locator("#editable");
  await editable.focus();
  assert.equal(await toggle(), "ON");
  await type("name = input(");
  await page.keyboard.press("Tab");
  await page.waitForFunction(() => document.querySelector("#editable").innerText.includes("Как Вас зовут?"));
  assert.equal(await editable.innerText(), "name = input(" + output);
  await page.locator("#secret").focus();
  await page.keyboard.type("fixture");
  await page.waitForTimeout(650);
  assert.ok(!(await requests()).some(item => item.code?.includes("fixture")));
  await page.reload();
  await page.locator("#other").focus();
  await page.keyboard.type("after-reload");
  await page.waitForTimeout(650);
  assert.ok(!(await requests()).some(item => item.code === "after-reload"));
  assert.equal(await toggle(), "ON");
  await preview.waitFor();
  assert.deepEqual(errors, []);
});
