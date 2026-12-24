export const hostName = "com.pairline.codex";
export const maxProblem = 8000;
export const maxCode = 4200;
export const taskPath = /^\/contests\/\d+\/problems\/?$/;

export interface Request {
  id: number;
  problem?: string;
  code: string;
  cursor: number;
  language: string;
  insertOnly?: boolean;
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

export function validRequest(value: unknown): value is Request {
  if (!value || typeof value !== "object") return false;
  const { id, problem, code, cursor, language, insertOnly } = value as Request;
  return Number.isSafeInteger(id) && id > 0
    && (problem === undefined || (typeof problem === "string" && problem.trim().length > 0 && problem.length <= maxProblem))
    && typeof code === "string" && code.length <= maxCode
    && Number.isSafeInteger(cursor) && cursor >= 0 && cursor <= code.length
    && (insertOnly === undefined || typeof insertOnly === "boolean")
    && typeof language === "string" && /^[a-zA-Z0-9_#+. -]{1,40}$/.test(language);
}
