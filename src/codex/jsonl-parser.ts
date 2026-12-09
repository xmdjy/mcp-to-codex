import { StringDecoder } from "node:string_decoder";

export interface ParsedCodexEvent {
  type: string;
  progressMessage?: string;
}

export interface ParsedCodexResult {
  sessionId: string | null;
  reply: string;
  reasoning: string[];
  errors: string[];
  rawNonJsonLines: string[];
  sawJsonEvent: boolean;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asNonEmptyString(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v : null;
}

function extractSessionId(obj: Record<string, unknown>): string | null {
  const candidates: Array<Record<string, unknown> | null> = [
    obj,
    asRecord(obj.msg),
    asRecord(obj.payload),
    asRecord(obj.thread),
  ];
  for (const c of candidates) {
    if (!c) continue;
    for (const key of ["thread_id", "session_id", "conversation_id", "threadId", "sessionId"]) {
      const val = asNonEmptyString(c[key]);
      if (val) return val;
    }
  }
  return null;
}

function extractTextFromContent(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    const rec = asRecord(block);
    if (!rec) continue;
    const text = asNonEmptyString(rec.text) ?? asNonEmptyString(rec.output_text);
    if (text) parts.push(text);
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

export class CodexJsonlParser {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  private sessionId: string | null = null;
  private readonly messages: string[] = [];
  private readonly reasoning: string[] = [];
  private readonly errors: string[] = [];
  private readonly rawNonJsonLines: string[] = [];
  private sawJsonEvent = false;

  public push(chunk: Buffer | string): ParsedCodexEvent[] {
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    this.buffer += text;
    return this.drainLines(false);
  }

  public flush(): ParsedCodexEvent[] {
    this.buffer += this.decoder.end();
    return this.drainLines(true);
  }

  public getSessionId(): string | null {
    return this.sessionId;
  }

  public getResult(): ParsedCodexResult {
    let reply = this.messages.join("\n\n").trim();
    if (!reply && !this.sawJsonEvent) {
      reply = this.rawNonJsonLines
        .filter((line) => !line.startsWith("WARNING:"))
        .join("\n")
        .trim();
    }

    return {
      sessionId: this.sessionId,
      reply,
      reasoning: [...this.reasoning],
      errors: [...this.errors],
      rawNonJsonLines: [...this.rawNonJsonLines],
      sawJsonEvent: this.sawJsonEvent,
    };
  }

  private drainLines(flushAll: boolean): ParsedCodexEvent[] {
    const events: ParsedCodexEvent[] = [];
    const lines = this.buffer.split(/\r?\n/);
    if (!flushAll) {
      this.buffer = lines.pop() ?? "";
    } else {
      this.buffer = "";
    }

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (!trimmed.startsWith("{")) {
        this.rawNonJsonLines.push(trimmed);
        continue;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        this.rawNonJsonLines.push(trimmed);
        continue;
      }

      const obj = asRecord(parsed);
      if (!obj) continue;
      this.sawJsonEvent = true;

      const sid = extractSessionId(obj);
      if (!this.sessionId && sid) this.sessionId = sid;

      const evt = this.processObject(obj);
      if (evt) events.push(evt);
    }

    return events;
  }

  private processObject(obj: Record<string, unknown>): ParsedCodexEvent | null {
    const topType = asNonEmptyString(obj.type);
    const msg = asRecord(obj.msg);
    const msgType = msg ? asNonEmptyString(msg.type) : null;

    if (topType === "thread.started") {
      return { type: topType, progressMessage: "Codex session started" };
    }
    if (topType === "turn.started") {
      return { type: topType, progressMessage: "Codex turn started" };
    }
    if (topType === "turn.completed") {
      const lastMsg = asNonEmptyString(obj.last_agent_message);
      if (lastMsg && this.messages.length === 0) this.messages.push(lastMsg);
      return { type: topType, progressMessage: "Codex turn completed" };
    }
    if (topType === "response.completed") {
      const response = asRecord(obj.response);
      const output = response?.output;
      if (Array.isArray(output)) {
        for (const entry of output) {
          const rec = asRecord(entry);
          if (!rec) continue;
          const text =
            asNonEmptyString(rec.text) ?? extractTextFromContent(rec.content);
          if (text) this.messages.push(text);
        }
      }
      return { type: topType, progressMessage: "Received Codex response" };
    }
    if (topType === "error" || topType === "turn.failed") {
      const errMsg =
        asNonEmptyString(obj.message) ??
        asNonEmptyString(asRecord(obj.error)?.message) ??
        "Codex reported an error";
      this.errors.push(errMsg);
      return { type: topType, progressMessage: `Error: ${errMsg}` };
    }
    if (topType === "item.completed" || topType === "item.updated") {
      const item = asRecord(obj.item);
      if (item) {
        const itemType = asNonEmptyString(item.type) ?? "item";
        const text =
          asNonEmptyString(item.text) ??
          asNonEmptyString(item.message) ??
          extractTextFromContent(item.content);

        if (topType === "item.completed") {
          if (itemType === "agent_message" || itemType === "message") {
            if (text) this.messages.push(text);
            return { type: itemType, progressMessage: "Received Codex response" };
          }
          if (itemType === "reasoning") {
            if (text) this.reasoning.push(text);
            return { type: itemType, progressMessage: "Codex reasoning step completed" };
          }
        }
        return { type: `${topType}:${itemType}`, progressMessage: `Codex ${itemType} activity` };
      }
    }

    if (msg && msgType) {
      const text =
        asNonEmptyString(msg.message) ??
        asNonEmptyString(msg.text) ??
        extractTextFromContent(msg.content);
      if (msgType === "agent_message" && text) {
        this.messages.push(text);
        return { type: msgType, progressMessage: "Received Codex response" };
      }
      if ((msgType === "agent_reasoning" || msgType === "reasoning") && text) {
        this.reasoning.push(text);
        return { type: msgType, progressMessage: "Codex reasoning step completed" };
      }
      if (msgType === "error" && text) {
        this.errors.push(text);
        return { type: msgType, progressMessage: `Error: ${text}` };
      }
      return { type: msgType };
    }

    return topType ? { type: topType } : null;
  }
}
