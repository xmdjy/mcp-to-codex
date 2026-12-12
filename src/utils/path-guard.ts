import fs from "node:fs";
import path from "node:path";
import { CodexMcpError } from "../codex/errors.js";

export function validateAllowedPath(
  targetPath: string,
  allowedRoots?: string[],
  kind: "directory" | "file" | "cwd" = "directory",
): string {
  const code = kind === "cwd" ? "INVALID_CWD" : "INVALID_ARGS";
  if (!targetPath.trim()) throw new CodexMcpError(code, "Path cannot be empty.");
  let real: string;
  let stat: fs.Stats;
  try {
    real = fs.realpathSync(targetPath);
    stat = fs.statSync(real);
  } catch {
    throw new CodexMcpError(code, `Cannot resolve ${kind} path: ${targetPath}`);
  }

  if (allowedRoots && !allowedRoots.some(root => {
    const relative = path.relative(root, real);
    return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
  })) {
    throw new CodexMcpError("POLICY_DENIED", `Path outside allowed roots: ${real}`);
  }
  if (kind === "file" ? !stat.isFile() : !stat.isDirectory()) {
    throw new CodexMcpError(code, `Expected a ${kind === "file" ? "file" : "directory"}: ${real}`);
  }
  return real;
}

export function validateWorkingDirectory(cwd: string, allowedRoots?: string[]): string {
  return validateAllowedPath(cwd.trim(), allowedRoots, "cwd");
}
