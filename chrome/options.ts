import { validModel, type ModelListResponse } from "./protocol";

const select = document.querySelector<HTMLSelectElement>("#model")!;
const refresh = document.querySelector<HTMLButtonElement>("#refresh")!;
const status = document.querySelector<HTMLElement>("#status")!;
let selected = "";

function showChoices(models: ModelListResponse["models"] = []): void {
  select.replaceChildren(new Option("Модель Codex по умолчанию", ""));
  for (const item of models) {
    if (validModel(item.model) && item.model && typeof item.displayName === "string") {
      select.add(new Option(item.displayName + " (" + item.model + ")", item.model));
    }
  }
  if (selected && ![...select.options].some(option => option.value === selected)) {
    select.add(new Option(selected + " (недоступна)", selected));
  }
  select.value = selected;
}

async function load(): Promise<void> {
  refresh.disabled = true;
  select.disabled = true;
  status.textContent = "Загружаем доступные модели Codex…";
  try {
    const saved = await chrome.storage.local.get("model");
    selected = validModel(saved.model) ? saved.model : "";
    showChoices();
    const response: ModelListResponse | undefined = await chrome.runtime.sendMessage({ type: "listModels" });
    if (response?.type !== "listModels" || !Array.isArray(response.models)) {
      status.textContent = response?.error ?? "Список моделей недоступен. Проверьте подключение.";
      return;
    }
    showChoices(response.models);
    status.textContent = "Модель применяется к следующим подсказкам Chrome.";
  } catch {
    status.textContent = "Не удалось получить настройки или список моделей.";
  } finally {
    select.disabled = false;
    refresh.disabled = false;
  }
}

select.addEventListener("change", async () => {
  const previous = selected;
  select.disabled = true;
  refresh.disabled = true;
  try {
    await chrome.storage.local.set({ model: select.value });
    selected = select.value;
    status.textContent = "Модель сохранена для следующих подсказок.";
  } catch {
    select.value = previous;
    status.textContent = "Не удалось сохранить модель.";
  } finally {
    select.disabled = false;
    refresh.disabled = false;
  }
});
refresh.addEventListener("click", () => { void load(); });
void load();
