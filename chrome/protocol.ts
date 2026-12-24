export const hostName = "com.pairline.codex";
export const maxProblem = 8000;
export const maxCode = 4200;
const taskPath = /^\/contests\/\d+\/problems\/?$/;

export function isContestTask(url?: string): boolean {
  if (!url) return false;
  const page = new URL(url);
  return page.origin === "https://new.contest.yandex.ru" && taskPath.test(page.pathname)
    && !!page.searchParams.get("id");
}

export interface Request {
  id: number;
  problem?: string;
  code: string;
  cursor: number;
  language: string;
  insertOnly?: boolean;
  model?: string;
}

export interface Edit {
  start: number;
  end: number;
  before: string;
  after: string;
}

export interface Response {
  id: number;
  edit?: Edit;
  error?: string;
}

export interface ModelChoice {
  model: string;
  displayName: string;
}

export interface ModelListResponse {
  type: "listModels";
  models?: ModelChoice[];
  error?: string;
}

export function validModel(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128 && !/\s|[\x00-\x1f\x7f]/.test(value);
}

export function validRequest(value: unknown): value is Request {
  if (!value || typeof value !== "object") return false;
  const { id, problem, code, cursor, language, insertOnly, model } = value as Request;
  return Number.isSafeInteger(id) && id > 0
    && (problem === undefined || (typeof problem === "string" && problem.trim().length > 0 && problem.length <= maxProblem))
    && typeof code === "string" && code.length <= maxCode
    && Number.isSafeInteger(cursor) && cursor >= 0 && cursor <= code.length
    && (insertOnly === undefined || typeof insertOnly === "boolean")
    && (model === undefined || validModel(model))
    && typeof language === "string" && /^[a-zA-Z0-9_#+. -]{1,40}$/.test(language);
}
