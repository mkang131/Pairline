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
  globalThis.replies = [];
  chrome.action.onClicked.addListener = listener => { globalThis.clickAction = listener; };
  chrome.runtime.connectNative = () => {
    let reply;
    return {
      onMessage: { addListener: fn => {
        reply = result => {
          fn(result);
          if (result.id) replies.push(result.id);
        };
      } },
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
        if (code === "error") return reply({ id, error: "Ошибка Codex" });
        const after = '"Как Вас зовут?\\n")';
        const edit = { start: cursor, end: cursor, before: "", after };
        if (code === "unicode") edit.after = "👩‍💻é\n    print(42)";
        if (code === "my_var =") Object.assign(edit, { start: 0, before: code, after: "name = input()" });
        if (code.endsWith("old")) Object.assign(edit, { start: cursor - 3, before: "old", after: "new" });
        setTimeout(() => reply({ id, edit }), code.endsWith("slow") ? 1100 : 20);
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
    if (url.pathname === "/contests/41233/problems" || url.pathname === "/editor" || url.pathname === "/contests/41233/start") {
      return route.fulfill({ contentType: "text/html", body: pageHtml });
    }
    if (url.pathname.startsWith("/vs/")) return route.fulfill({ path: resolve("node_modules/monaco-editor/min" + url.pathname) });
    return route.abort();
  });
  const requests = () => worker.evaluate(() => globalThis.requests);
  const enabled = (toggle = false) => worker.evaluate(async toggle => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (toggle) await globalThis.clickAction(tab);
    const title = await chrome.action.getTitle({ tabId: tab.id });
    return title.includes("Выключить автодополнение");
  }, toggle);
  let received = 0;
  const toggle = async () => {
    received = await worker.evaluate(() => replies.length);
    return enabled(true);
  };
  const waitForReply = async () => {
    const count = await worker.evaluate(async received => {
      const deadline = Date.now() + 4500;
      while (Date.now() < deadline) {
        if (replies.length > received) return replies.length;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }, received);
    assert.ok(count, "Expected a response from the native host");
    received = count;
    await page.waitForTimeout(50);
  };
  const type = async code => {
    received = await worker.evaluate(() => replies.length);
    await page.keyboard.type(code);
    await waitForReply();
  };
  return { browser, page, worker, errors, requests, enabled, toggle, type, waitForReply };
}

test("Silent Tab completion types graphemes and stops on interaction or stale context", { timeout: 35000 }, async t => {
  const { page, worker, requests, errors, toggle, type } = await openBrowser(t);
  await page.goto(pageUrl);
  await page.locator("#code").evaluate(element => { element.innerHTML = '<textarea id="input"></textarea>'; });
  const field = page.locator("#input");
  await field.focus();
  const original = await page.evaluate(() => document.documentElement.outerHTML);
  assert.equal(await toggle(), true);
  await type("unicode");
  assert.equal(await page.evaluate(() => document.documentElement.outerHTML), original);
  assert.equal(await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return chrome.action.getBadgeText({ tabId: tab.id });
  }), "");
  const start = "unicode";
  const completion = "👩‍💻é\n    print(42)";
  const result = start + completion;
  await field.evaluate(input => {
    window.steps = [];
    input.addEventListener("input", () => window.steps.push(input.value));
  });
  await page.keyboard.press("Tab");
  await page.waitForFunction(expected => document.querySelector("#input").value === expected, result);
  const steps = await page.evaluate(() => window.steps);
  assert.equal(steps[0], start + "👩‍💻");
  assert.equal(steps[1], start + "👩‍💻é");
  assert.equal(steps.at(-1), result);
  assert.ok(steps.length > 10);
  await page.waitForTimeout(1100);
  assert.equal((await requests()).length, 1, "The extension's input must not trigger another request");
  await page.keyboard.press("Control+z");
  assert.equal(await field.inputValue(), start);

  for (const action of ["Escape", "x", "cursor", "problem", "disable"]) {
    await type("a");
    const prefix = await field.inputValue();
    await page.keyboard.press("Tab");
    await page.waitForFunction(prefix => document.querySelector("#input").value.length > prefix.length, prefix);
    if (action === "cursor") await field.evaluate(input => input.setSelectionRange(0, 0));
    else if (action === "problem") await page.locator("article p").first().evaluate(p => { p.textContent = "Новое условие"; });
    else if (action === "disable") assert.equal(await toggle(), false);
    else await page.keyboard.press(action);
    const partial = await field.inputValue();
    assert.ok(partial.length > prefix.length && partial.length < prefix.length + output.length);
    if (action === "x") assert.ok(partial.endsWith("x"));
    await page.waitForTimeout(300);
    assert.equal(await field.inputValue(), partial, action);
    await page.keyboard.press("Control+End");
  }
  assert.deepEqual(errors, []);
});

test("Contest navigation retains only the active tab and invalidates the previous task", { timeout: 35000 }, async t => {
  const { page, requests, enabled, toggle, type, errors } = await openBrowser(t);
  const sent = async () => (await requests()).filter(item => item.id);
  await page.goto(pageUrl);
  await page.locator("#code").evaluate(element => { element.innerHTML = '<textarea id="input"></textarea>'; });
  const field = page.locator("#input");
  await field.focus();
  assert.equal(await toggle(), true);
  await type("name = input(");
  await page.evaluate(() => {
    history.pushState({}, "", "?id=2");
    document.querySelector("article p").textContent = "Введите число";
    document.querySelector("#input").value = "";
  });
  await type("name = input(");
  assert.equal(await enabled(), true);
  const next = await sent();
  assert.equal(next.length, 2);
  assert.equal(next[1].code, next[0].code);
  assert.match(next[1].problem, /Введите число/);
  await page.keyboard.press("Tab");
  await page.waitForFunction(value => document.querySelector("#input").value === value, next[1].code + output);

  // A new task can reuse the URL and replace only the condition and the editor.
  await page.evaluate(() => {
    document.querySelector("article p").textContent = "Введите строку";
    document.querySelector("#input").value = "";
  });
  await type("name = input(");
  assert.match((await sent()).at(-1).problem, /Введите строку/);
  await page.keyboard.type("slow");
  await page.keyboard.press("Tab");
  await page.waitForTimeout(100);
  const pending = (await sent()).at(-1);
  assert.ok(pending.code.endsWith("slow"));
  await page.locator("#code").evaluate(element => { element.innerHTML = '<textarea id="input"></textarea>'; });
  await field.focus();
  await type("new editor");
  assert.equal(await enabled(), true);
  assert.ok((await requests()).some(item => item.cancel === pending.id));
  assert.equal(await field.inputValue(), "new editor");
  assert.equal((await sent()).filter(item => item.code === "new editor").length, 1);

  await page.goto(pageUrl.replace("id=1", "id=3"));
  await page.waitForTimeout(250);
  assert.equal(await enabled(), true);
  await page.locator("#code").evaluate(element => { element.innerHTML = '<textarea id="input"></textarea>'; });
  await field.focus();
  await type("after reload");
  assert.equal((await sent()).filter(item => item.code === "after reload").length, 1);
  assert.equal(await toggle(), false);
  await page.reload();
  await page.waitForTimeout(250);
  assert.equal(await enabled(), false);
  assert.equal(await toggle(), true);
  await page.goto("https://new.contest.yandex.ru/contests/41233/start");
  await page.waitForTimeout(250);
  assert.equal(await enabled(), false);
  await page.goto(pageUrl);
  await page.waitForTimeout(250);
  assert.equal(await enabled(), false);
  assert.deepEqual(errors, []);
});

test("Tab requests or accepts a pending Contest completion without a second press", { timeout: 35000 }, async t => {
  const { page, requests, toggle, errors } = await openBrowser(t);
  await page.goto(pageUrl);
  await page.locator("#code").evaluate(element => { element.innerHTML = '<textarea id="input"></textarea>'; });
  const field = page.locator("#input");
  await field.focus();
  assert.equal(await toggle(), true);
  for (const [prefix, wait] of [["", 0], ["name = input(", 0], ["slow", 1080]]) {
    await field.fill("");
    await page.keyboard.type(prefix);
    if (wait) await page.waitForTimeout(wait);
    await page.keyboard.press("Tab");
    await page.waitForFunction(value => document.querySelector("#input").value === value, prefix + output);
    assert.equal((await requests()).filter(item => item.code === prefix).length, 1);
  }

  for (const action of ["Escape", "x", "navigation", "blur"]) {
    await field.fill("slow");
    await page.keyboard.press("Tab");
    await page.waitForTimeout(100);
    if (action === "navigation") await page.evaluate(() => history.pushState({}, "", "?id=4"));
    else if (action === "blur") await page.locator("#other").focus();
    else await page.keyboard.press(action);
    await page.waitForTimeout(1200);
    assert.equal(await field.inputValue(), action === "x" ? "slowx" : "slow");
    await field.focus();
  }
  assert.deepEqual(errors, []);
});

test("Other sites stop at navigation and editor replacement", { timeout: 20000 }, async t => {
  const { page, requests, enabled, toggle, type, errors } = await openBrowser(t);
  await page.goto("https://editor.test/editor");
  const field = page.locator("#other");
  await field.focus();
  assert.equal(await toggle(), true);
  await type("alpha");
  await page.evaluate(() => history.pushState({}, "", "?id=2"));
  await page.waitForTimeout(250);
  assert.equal(await enabled(), false);
  assert.equal(await toggle(), true);
  await page.locator("#other").evaluate(element => { element.outerHTML = '<textarea id="other"></textarea>'; });
  await field.focus();
  await page.keyboard.type("new editor");
  await page.waitForTimeout(1200);
  assert.equal(await enabled(), false);
  assert.ok(!(await requests()).some(item => item.code === "new editor"));
  assert.deepEqual(errors, []);
});

test("Chrome extension in a clean Chromium profile", { timeout: 90000 }, async t => {
  const { browser, page, worker, errors, requests, enabled, toggle, type, waitForReply } = await openBrowser(t);
  await page.goto(pageUrl);
  await page.locator("#code").evaluate(element => { element.innerHTML = '<textarea id="input"></textarea>'; });
  const field = page.locator("#input");
  await field.focus();
  assert.equal(await toggle(), true);
  await page.keyboard.type("name = input(");
  await page.waitForTimeout(650);
  assert.equal((await requests()).length, 0, "A pause shorter than 1001ms must not trigger Codex");
  await waitForReply();
  const [first] = await requests();
  assert.match(first.problem, /Привет всем!.*Формат ввода.*Как Вас зовут\?/s);
  assert.doesNotMatch(first.problem, /Отправить/);
  assert.equal(first.code, "name = input(");
  assert.equal(first.language, "python");
  assert.equal(await field.inputValue(), first.code);
  await page.keyboard.press("Tab");
  await page.waitForFunction(expected => document.querySelector("#input").value === expected, first.code + output);
  assert.equal(await field.inputValue(), first.code + output);
  await page.keyboard.press("Control+z");
  assert.equal(await field.inputValue(), first.code);
  await type("x");
  await page.keyboard.press("Escape");
  await type("old");
  assert.equal(await field.inputValue(), first.code + "xold");
  const saved = (await requests()).length;
  await page.keyboard.press("Control+s");
  await page.waitForTimeout(1200);
  assert.equal((await requests()).length, saved);
  await type("old");
  await page.keyboard.press("Tab");
  assert.equal(await field.inputValue(), first.code + "xoldold", "A hidden replacement must be ignored");
  await field.focus();
  await page.keyboard.type("slow");
  await page.waitForTimeout(1100);
  await page.keyboard.press("x");
  await page.waitForTimeout(1200);
  assert.ok((await requests()).at(-1).code.endsWith("slowx"));
  assert.ok((await requests()).some(item => item.cancel));
  await page.evaluate(() => { history.pushState({}, "", "?id=2"); });
  await page.keyboard.press("Escape");
  assert.ok((await field.inputValue()).endsWith("slowx"));
  await page.locator("#other").focus();
  await page.keyboard.type("unrelated");
  await page.waitForTimeout(1200);
  assert.ok(!(await requests()).some(item => item.code === "unrelated"));
  for (const exposed of [true, false]) {
    await page.goto(pageUrl);
    await page.waitForTimeout(250);
    assert.equal(await enabled(), true);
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
    assert.equal(request.insertOnly, true);
    assert.equal(request.language, exposed ? "example_lang" : "python");
    await page.keyboard.press("Tab");
    await page.waitForFunction(expected => instance.getValue() === expected, first.code + output);
    assert.equal(await page.evaluate(() => instance.getValue()), first.code + output, "Monaco exposed=" + exposed);
    await page.keyboard.press("Control+z");
    if (exposed) {
      assert.equal(await page.evaluate(() => instance.getValue()), first.code);
    } else {
      const partial = await page.evaluate(() => instance.getValue());
      assert.ok(partial.startsWith(first.code) && partial.length < first.code.length + output.length);
      await page.evaluate(value => { instance.setValue(value); instance.setPosition({ lineNumber: 1, column: value.length + 1 }); }, first.code);
    }

    await type("y");
    await page.locator("article p").first().evaluate(element => { element.textContent = "Другая задача"; });
    await page.keyboard.press("Tab");
    assert.ok(!(await page.evaluate(() => instance.getValue())).includes(output));
    if (!exposed) {
      await page.evaluate(() => { instance.setValue(""); instance.focus(); });
      await type("my_var =");
      assert.equal(await page.getByText(/Скопируйте замену|Принять/).count(), 0);
      await page.keyboard.press("Escape");
      assert.equal(await page.evaluate(() => instance.getValue()), "my_var =");
    } else {
      // Changing the language while keeping the text/caret must invalidate the old completion.
      await page.evaluate(() => { instance.setValue(""); instance.focus(); });
      await type("stale");
      assert.equal((await requests()).at(-1).language, "example_lang");
      await page.evaluate(() => {
        monaco.languages.register({ id: "changed_lang" });
        monaco.editor.setModelLanguage(instance.getModel(), "changed_lang");
      });
      await page.keyboard.press("Tab");
      assert.ok(!(await page.evaluate(() => instance.getValue())).includes(output));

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
      assert.equal(await enabled(), true);
      await type("native");
      await page.evaluate(() => instance.trigger("keyboard", "editor.action.triggerSuggest", {}));
      await page.locator(".suggest-widget.visible").waitFor();
      await page.keyboard.press("Tab");
      await page.waitForFunction(() => instance.getValue() === "nativeCandidate");

      await page.evaluate(() => {
        monaco.languages.register({ id: "invalid@language" });
        monaco.editor.setModelLanguage(instance.getModel(), "invalid@language");
        instance.focus();
      });
      const beforeInvalid = (await requests()).length;
      await page.keyboard.type("x");
      await page.waitForTimeout(1200);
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
  assert.equal(await toggle(), true);
  await waitForReply();
  assert.equal((await requests()).at(-1).problem, undefined);
  await page.keyboard.press("Tab");
  await page.waitForFunction(expected => document.querySelector("#other").value === expected, first.code + output);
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
  assert.equal(await toggle(), false);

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
  assert.equal(await toggle(), true);
  await waitForReply();
  const visible = (await requests()).filter(item => item.id).at(-1);
  assert.equal(visible.code, "first\nabcd");
  assert.equal(visible.cursor, "first\nab".length);
  assert.equal(visible.insertOnly, true);
  assert.equal(await toggle(), false);
  await page.locator("#code").evaluate(element => {
    element.innerHTML = '<pre contenteditable="true" id="editable"></pre><input type="password" id="secret">'
      + '<textarea id="notes"></textarea><div id="multiline" contenteditable="true"><div>first<span style="display:none">HIDDEN_DISPLAY</span><span style="visibility:hidden">HIDDEN_VISIBILITY</span><span style="opacity:0">HIDDEN_OPACITY</span></div><div><br></div><div>second</div></div>';
  });
  const editable = page.locator("#editable");
  await editable.focus();
  assert.equal(await toggle(), true);
  await type("name = input(");
  await page.keyboard.press("Tab");
  await page.waitForFunction(expected => document.querySelector("#editable").innerText === expected, first.code + output);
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
  assert.equal(await toggle(), false);
  await page.locator("#multiline").focus();
  await page.keyboard.press("Control+End");
  assert.equal(await toggle(), true);
  await waitForReply();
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
  assert.equal(await toggle(), true);
  await waitForReply();
  for (const code of ["noedit", "error"]) {
    await page.keyboard.press("Control+a");
    await type(code);
    assert.equal(await page.getByText(/Pairline|Codex/).count(), 0);
    await page.keyboard.press("Tab");
    assert.equal(await plain.inputValue(), code);
    await plain.focus();
  }
  await page.keyboard.press("Control+a");
  await page.keyboard.type("timeout");
  await page.waitForTimeout(1100);
  const timedOut = (await requests()).find(item => item.code === "timeout");
  await page.waitForTimeout(15100);
  assert.equal(await page.getByText(/Pairline|Codex|Повторить запрос/).count(), 0);
  assert.ok((await requests()).some(item => item.cancel === timedOut.id));
  // A fresh activation can request the same code after a timeout.
  assert.equal(await toggle(), false);
  assert.equal(await toggle(), true);
  await waitForReply();
  const retried = (await requests()).filter(item => item.code === "timeout");
  assert.equal(retried.length, 2);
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
