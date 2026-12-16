import * as vscode from "vscode";

const folderConsentKey = "automaticSuggestionsFolders";
const secretFile = /^\.env(?:\.|$)|\.(?:pem|pfx|p12|key)$|^(?:credentials|secrets)\.json$/i;
const secretDirectory = /(?:^|\/)(?:\.git|\.ssh|\.aws|\.codex)(?:\/|$)/i;

export function canSend(document: vscode.TextDocument): boolean {
  if (!vscode.workspace.isTrusted || (document.uri.scheme !== "file" && document.uri.scheme !== "untitled")) return false;
  const path = document.fileName.replace(/\\/g, "/");
  if (secretFile.test(path.split("/").at(-1) ?? "") || secretDirectory.test(path)) return false;
  if (document.uri.scheme === "untitled") return true;

  const folder = vscode.workspace.getWorkspaceFolder(document.uri);
  const patterns = vscode.workspace.getConfiguration("pairline").get<unknown>("excludedPaths", []);
  return !Array.isArray(patterns) || !patterns.some(entry => {
    if (typeof entry !== "string") return false;
    const pattern = entry.trim().replace(/\\/g, "/");
    if (!pattern) return false;
    const glob = folder && !/^(?:\/|[a-z]:\/)/i.test(pattern) ? new vscode.RelativePattern(folder, pattern) : pattern;
    return vscode.languages.match({ scheme: "file", pattern: glob }, document) > 0;
  });
}

export function localFolder(document?: vscode.TextDocument): vscode.WorkspaceFolder | undefined {
  return document?.uri.scheme === "file" ? vscode.workspace.getWorkspaceFolder(document.uri) : undefined;
}

export function hasConsent(state: vscode.Memento, folder: vscode.WorkspaceFolder | undefined): boolean {
  return folder !== undefined && state.get<string[]>(folderConsentKey, []).includes(folder.uri.toString());
}

export async function setConsent(state: vscode.Memento, folder: vscode.WorkspaceFolder, allowed: boolean): Promise<void> {
  const folders = new Set(state.get<string[]>(folderConsentKey, []));
  if (allowed) folders.add(folder.uri.toString());
  else folders.delete(folder.uri.toString());
  await state.update(folderConsentKey, [...folders]);
}
