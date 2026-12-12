export type CodexMcpErrorCode =
  | "CODEX_NOT_FOUND"
  | "INVALID_CWD"
  | "INVALID_ARGS"
  | "UNSUPPORTED_BY_CODEX_VERSION"
  | "TIMEOUT"
  | "CANCELLED"
  | "CODEX_EXEC_FAILED"
  | "BUSY"
  | "SESSION_BUSY"
  | "WORKSPACE_BUSY"
  | "POLICY_DENIED"
  | "JOB_NOT_FOUND"
  | "OUTPUT_LIMIT_EXCEEDED";

export class CodexMcpError extends Error {
  public readonly code: CodexMcpErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: CodexMcpErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CodexMcpError";
    this.code = code;
    this.details = details;
  }
}
