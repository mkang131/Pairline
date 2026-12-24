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
        if (message.type === "listModels") return reply({ type: "listModels", models: [
          { model: "test-light", displayName: "Test Light" }, { model: "test-power", displayName: "Test Power" },
        ] });
        if (!message.id) return;
        const { id, code, cursor } = message;
        if (code === "timeout" && requests.filter(item => item.code === code).length === 1) return;
        if (code === "noedit") return reply({ id });
        const after = '"Как Вас зовут?\\n")';
        const edit = { start: cursor, end: cursor, before: "", after };
        if (code === "my_var =") Object.assign(edit, { start: 0, before: code, after: "name = input()" });
        if (code.endsWith("old")) Object.assign(edit, { start: cursor - 3, before: "old", after: "new" });
        setTimeout(() => reply({ id, edit }), code.includes("slow") ? 1100 : 20);
      },
    };
  };
}

async function openBrowser(t) {
  const folder = mkdtempSync(resolve(".pairline-build/chrome-test-"));
  const extension = join(folder, "extension");
  cpSync(resolve(".pairline-build/chrome/extension"), extension, { recursive: true });
  const manifestFile = join(extension, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestFile));
  assert.deepEqual(manifest.permissions, ["activeTab", "scripting", "nativeMessaging", "storage"]);
  assert.equal(manifest.options_ui.page, "options.html");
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
  const badge = () => worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return chrome.action.getBadgeText({ tabId: tab.id });
  });
  const toggle = () => worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    await globalThis.clickAction(tab);
    return chrome.action.getBadgeText({ tabId: tab.id });
  });
  const type = async code => {
    await page.keyboard.type(code);
    await preview.waitFor();
  };
  return { browser, page, worker, errors, preview, draft, requests, badge, toggle, type };
}

test("Navigation and editor replacement stop the old session", { timeout: 35000 }, async t => {
  const { page, preview, requests, badge, toggle, type, errors } = await openBrowser(t);
  const sent = async () => (await requests()).filter(item => item.id);
  await page.goto(pageUrl);
  await page.locator("#code").evaluate(element => { element.innerHTML = '<textarea id="input"></textarea>'; });
  const field = page.locator("#input");
  await field.focus();
  assert.equal(await toggle(), "ON");
  await type("my_var =");
  await page.keyboard.press("Escape");
  await page.evaluate(() => {
    history.pushState({}, "", "?id=2");
    document.querySelector("article p").textContent = "Введите число";
    document.querySelector("#input").value = "";
  });
  await page.keyboard.type("my_var =");
  await page.waitForTimeout(1200);
  assert.equal(await badge(), "");
  assert.equal((await sent()).length, 1, "The inactive tab must not send requests");
  assert.equal(await toggle(), "ON");
  await preview.waitFor();
  const next = await sent();
  assert.equal(next.length, 2);
  assert.equal(next[1].code, next[0].code);
  assert.match(next[1].problem, /Введите число/);
  await type("x");
  assert.equal((await sent()).length, 3, "Only one listener may send a request");
  assert.equal(await page.locator("pre span:visible").count(), 1);

  // Some task sites reuse the URL and replace only the displayed problem.
  await page.evaluate(() => {
    document.querySelector("article p").textContent = "Введите строку";
    document.querySelector("#input").value = "";
  });
  await type("my_var =x");
  assert.match((await sent()).at(-1).problem, /Введите строку/);
  await page.keyboard.type("slow");
  await page.getByText("Pairline · Codex…").waitFor();
  const pending = (await sent()).at(-1);
  await page.locator("#code").evaluate(element => { element.innerHTML = '<textarea id="input"></textarea>'; });
  await field.focus();
  await page.keyboard.type("new editor");
  await page.waitForTimeout(1200);
  assert.equal(await badge(), "");
  assert.ok((await requests()).some(item => item.cancel === pending.id));
  assert.ok(!(await sent()).some(item => item.code === "new editor"));
  assert.equal(await preview.isVisible(), false);
  assert.equal(await toggle(), "ON");
  await preview.waitFor();
  assert.equal((await sent()).at(-1).code, "new editor");
  assert.deepEqual(errors, []);
});

test("Chrome extension in a clean Chromium profile", { timeout: 90000 }, async t => {
  const { browser, page, worker, errors, preview, draft, requests, badge, toggle, type } = await openBrowser(t);
  await page.goto(pageUrl);
  await page.locator("#code").evaluate(element => { element.innerHTML = '<textarea id="input"></textarea>'; });
  const field = page.locator("#input");
  await field.focus();
  assert.equal(await toggle(), "ON");
  await page.keyboard.type("name = input(");
  await page.waitForTimeout(650);
  assert.equal((await requests()).length, 0, "A pause shorter than 1001ms must not trigger Codex");
  await preview.waitFor();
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
  const saved = (await requests()).length;
  await page.keyboard.press("Control+s");
  await page.waitForTimeout(1200);
  assert.equal((await requests()).length, saved);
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
  await page.waitForTimeout(1200);
  assert.ok(!(await requests()).some(item => item.code === "unrelated"));
  for (const exposed of [true, false]) {
    await page.goto(pageUrl);
    assert.equal(await toggle(), "ON");
    await page.addScriptTag({ url: "/vs/loader.js" });
    await page.evaluate(exposed => new Promise(resolve => {
      require.config({ paths: { vs: "/vs" } });
      require(["vs/editor/editor.main"], () => {
        monaco.languages.register({ id: "example_lang" });
        window.instance = monaco.editor.create(document.querySelector("#code"), {
          model: monaco.editor.createModel("", exposed ? "example_lang" : "python"), minimap: { enabled: false }, automaticLayout: true,
          quickSuggestions: false, suggestOnTriggerCharacters: false, autoClosingBrackets: "never",
        });
        if (!exposed) window.monaco = undefined;
        instance.focus();
        resolve();
      });
    }), exposed);
    await type("name = input(");
    const request = (await requests()).at(-1);
    assert.equal(request.insertOnly, !exposed);
    assert.equal(request.language, exposed ? "example_lang" : "python");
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
    if (!exposed) {
      await page.evaluate(() => { instance.setValue(""); instance.focus(); });
      await page.keyboard.type("my_var =");
      await draft.waitFor();
      assert.equal(await draft.inputValue(), "name = input()");
      assert.ok(await page.getByText(/Скопируйте замену/).isVisible());
      assert.equal(await page.getByText("Tab · Принять").isVisible(), false);
      await page.keyboard.press("Escape");
      assert.equal(await page.evaluate(() => instance.getValue()), "my_var =");
    } else {
      // Changing the language while keeping the text/caret must invalidate the old preview.
      await page.evaluate(() => { instance.setValue(""); instance.focus(); });
      await type("stale");
      assert.equal((await requests()).at(-1).language, "example_lang");
      await page.evaluate(() => {
        monaco.languages.register({ id: "changed_lang" });
        monaco.editor.setModelLanguage(instance.getModel(), "changed_lang");
      });
      await page.keyboard.press("Tab");
      assert.ok(!(await page.evaluate(() => instance.getValue())).includes(output));
      await preview.waitFor({ state: "hidden" });
      // Swapping the Monaco document without changing content or caret is stale too.
      await page.evaluate(() => { instance.setValue(""); instance.focus(); });
      await type("same");
      await page.evaluate(() => {
        const value = instance.getValue();
        const position = instance.getPosition();
        const model = monaco.editor.createModel(value, "changed_lang");
        instance.setModel(model);
        instance.setPosition(position);
        instance.focus();
      });
      await page.keyboard.press("Tab");
      assert.ok(!(await page.evaluate(() => instance.getValue())).includes(output));
      await preview.waitFor({ state: "hidden" });
      // Real Monaco autocomplete must win when its widget is open.
      await page.evaluate(() => {
        monaco.languages.register({ id: "native_completion" });
        monaco.languages.registerCompletionItemProvider("native_completion", {
          provideCompletionItems(_model, position) {
            return { suggestions: [{
              label: "nativeCandidate", kind: monaco.languages.CompletionItemKind.Function,
              insertText: "nativeCandidate", range: {
                startLineNumber: position.lineNumber, endLineNumber: position.lineNumber,
                startColumn: 1, endColumn: position.column,
              },
            }] };
          },
        });
        monaco.editor.setModelLanguage(instance.getModel(), "native_completion");
        instance.setValue("");
        instance.focus();
      });
      // Monaco can recreate its editor DOM when the model changes; explicitly select it again.
      if (await badge() === "ON") assert.equal(await toggle(), "");
      assert.equal(await toggle(), "ON");
      await type("native");
      await page.evaluate(() => instance.trigger("keyboard", "editor.action.triggerSuggest", {}));
      await page.locator(".suggest-widget.visible").waitFor();
      await page.keyboard.press("Tab");
      await page.waitForFunction(() => instance.getValue() === "nativeCandidate");
      await preview.waitFor({ state: "hidden" });
      await page.evaluate(() => {
        monaco.languages.register({ id: "invalid@language" });
        monaco.editor.setModelLanguage(instance.getModel(), "invalid@language");
        instance.focus();
      });
      const beforeInvalid = (await requests()).length;
      await page.keyboard.type("x");
      await page.getByText(/параметры редактора/).waitFor();
      assert.equal((await requests()).length, beforeInvalid);
    }
  }
  await page.goto("https://editor.test/editor");
  const plain = page.locator("#other");
  await plain.focus();
  const before = (await requests()).length;
  await page.keyboard.type("name = input(");
  await page.waitForTimeout(1200);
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
  await second.waitForTimeout(1200);
  assert.ok(!(await requests()).some(item => item.code === "isolated"));
  await second.close();
  await page.bringToFront();
  await plain.focus();
  await type("x");
  assert.equal(await toggle(), "");
  await preview.waitFor({ state: "hidden" });
  const paused = (await requests()).length;
  await page.keyboard.type("y");
  await page.waitForTimeout(1200);
  assert.equal((await requests()).length, paused);
  // Private-model editors must omit hidden lines/spans and use the same filtered cursor offset.
  await page.locator("#code").evaluate(element => {
    element.innerHTML = '<div class="cm-editor" tabindex="0" style="position:relative;font:16px monospace">'
      + '<div class="cm-line">first<span style="display:none">HIDDEN_DISPLAY</span></div>'
      + '<div style="opacity:0"><div class="cm-line">HIDDEN_LINE</div></div>'
      + '<div class="cm-line"><span style="display:none">HIDDEN_PREFIX</span><span id="visible-code">abcd</span>'
      + '<span style="visibility:hidden">HIDDEN_VISIBILITY</span><span style="opacity:0">HIDDEN_OPACITY</span></div>'
      + '<div class="cm-cursor" style="position:absolute;width:1px;pointer-events:none"></div></div>';
    const root = element.querySelector(".cm-editor");
    const cursor = element.querySelector(".cm-cursor");
    const range = document.createRange();
    range.setStart(element.querySelector("#visible-code").firstChild, 2);
    range.collapse(true);
    const point = range.getBoundingClientRect();
    const bounds = root.getBoundingClientRect();
    cursor.style.left = (point.left - bounds.left) + "px";
    cursor.style.top = (point.top - bounds.top) + "px";
    cursor.style.height = point.height + "px";
  });
  await page.locator(".cm-editor").focus();
  assert.equal(await toggle(), "ON");
  await preview.waitFor();
  const visible = (await requests()).filter(item => item.id).at(-1);
  assert.equal(visible.code, "first\nabcd");
  assert.equal(visible.cursor, "first\nab".length);
  assert.equal(visible.insertOnly, true);
  assert.equal(await toggle(), "");
  await page.locator("#code").evaluate(element => {
    element.innerHTML = '<pre contenteditable="true" id="editable"></pre><input type="password" id="secret">'
      + '<textarea id="notes"></textarea><div id="multiline" contenteditable="true"><div>first<span style="display:none">HIDDEN_DISPLAY</span><span style="visibility:hidden">HIDDEN_VISIBILITY</span><span style="opacity:0">HIDDEN_OPACITY</span></div><div><br></div><div>second</div></div>';
  });
  const editable = page.locator("#editable");
  await editable.focus();
  assert.equal(await toggle(), "ON");
  await type("name = input(");
  await page.keyboard.press("Tab");
  await page.waitForFunction(() => document.querySelector("#editable").innerText.includes("Как Вас зовут?"));
  assert.equal(await editable.innerText(), "name = input(" + output);
  const beforeNotes = (await requests()).length;
  await page.locator("#notes").focus();
  await page.keyboard.type("private notes");
  await page.waitForTimeout(1200);
  assert.equal((await requests()).length, beforeNotes);
  await page.locator("#secret").focus();
  await page.keyboard.type("fixture");
  await page.waitForTimeout(1200);
  assert.ok(!(await requests()).some(item => item.code?.includes("fixture")));
  assert.equal(await toggle(), "");
  await page.locator("#multiline").focus();
  await page.keyboard.press("Control+End");
  assert.equal(await toggle(), "ON");
  await preview.waitFor();
  await type("x");
  const multiline = (await requests()).at(-1);
  assert.equal(multiline.code, "first\n\nsecondx");
  assert.equal(multiline.cursor, multiline.code.length);
  await page.evaluate(() => {
    const blank = document.querySelector("#multiline div:nth-child(2)");
    const range = document.createRange();
    range.setStart(blank, 0);
    range.collapse(true);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await type("z");
  const inBlankLine = (await requests()).at(-1);
  assert.equal(inBlankLine.code, "first\nz\nsecondx");
  assert.equal(inBlankLine.cursor, "first\nz".length);
  await page.reload();
  await page.locator("#other").focus();
  await page.keyboard.type("after-reload");
  await page.waitForTimeout(1200);
  assert.ok(!(await requests()).some(item => item.code === "after-reload"));
  assert.equal(await toggle(), "ON");
  await preview.waitFor();
  await page.keyboard.press("Control+a");
  await page.keyboard.type("noedit");
  await page.getByText("Codex не предложил продолжение.").waitFor();
  await page.keyboard.press("Control+a");
  await page.keyboard.type("timeout");
  await page.getByText("Pairline · Codex…").waitFor();
  const timedOut = (await requests()).find(item => item.code === "timeout");
  await page.getByText(/Время ожидания истекло/).waitFor({ timeout: 18000 });
  assert.ok((await requests()).some(item => item.cancel === timedOut.id));
  // Retry the same snapshot without modifying the code.
  await page.getByRole("button", { name: "Повторить запрос" }).click();
  await preview.waitFor();
  const retried = (await requests()).filter(item => item.code === "timeout");
  assert.equal(retried.length, 2);
  assert.notEqual(retried[0].id, retried[1].id);
  assert.equal(await plain.inputValue(), "timeout");

  // The actual extension options page lists the models from the native host,
  // saves the selection, and the worker forwards it with the next request.
  const options = await browser.newPage();
  const optionsUrl = "chrome-extension://" + new URL(worker.url()).hostname + "/options.html";
  await options.goto(optionsUrl);
  const model = options.locator("#model");
  await options.getByText("Test Power (test-power)").waitFor({ state: "attached" });
  await model.selectOption("test-power");
  await options.getByText(/Модель сохранена/).waitFor();
  await options.reload();
  await options.getByText("Test Power (test-power)").waitFor({ state: "attached" });
  assert.equal(await model.inputValue(), "test-power");
  await options.close();
  await page.bringToFront();
  await plain.focus();
  await type("x");
  assert.equal((await requests()).filter(item => item.id).at(-1).model, "test-power");
  assert.deepEqual(errors, []);
});
