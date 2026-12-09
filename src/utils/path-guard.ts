import fs from "node:fs";
import path from "node:path";
import { CodexMcpError } from "../codex/errors.js";

export function validateWorkingDirectory(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) {
    throw new CodexMcpError("INVALID_CWD", "Working directory (cwd) cannot be empty.");
  }
  const resolved = path.resolve(trimmed);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new CodexMcpError(
      "INVALID_CWD",
      `Working directory does not exist: ${resolved}`,
      { cwd: resolved },
    );
  }
  if (!stat.isDirectory()) {
    throw new CodexMcpError(
      "INVALID_CWD",
      `Working directory path is not a directory: ${resolved}`,
      { cwd: resolved },
    );
  }
  return resolved;
}
