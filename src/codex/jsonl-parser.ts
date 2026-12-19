import { StringDecoder } from "node:string_decoder";

import {
  MAX_DIAGNOSTIC_BYTES, MAX_JSONL_LINE_BYTES, MAX_REASONING_BYTES, MAX_REPLY_BYTES,
} from "../config.js";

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
  turnFailed: boolean;
  outputLimitExceeded: string | null;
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

// StringDecoder leaves an incomplete final UTF-8 sequence out of the prefix.
export function utf8Prefix(text: string, bytes: number): string {
  if (bytes <= 0) return "";
  if (Buffer.byteLength(text) <= bytes) return text;
  return new StringDecoder("utf8").write(Buffer.from(text).subarray(0, bytes));
}

class BoundedLines {
  readonly lines: string[] = [];
  private bytes = 0;
  private full = false;

  constructor(private limit: number, private separator: string) {}

  append(text: string, marker = ""): boolean {
    if (this.full) return false;
    const cost = Buffer.byteLength(text) + (this.lines.length ? this.separator.length : 0);
    if (this.bytes + cost <= this.limit) {
      this.lines.push(text);
      this.bytes += cost;
      return true;
    }

    this.full = true;
    const room = this.limit - this.bytes - (this.lines.length ? this.separator.length : 0);
    const prefix = utf8Prefix(text, room - marker.length);
    if (room >= marker.length) {
      if (prefix || marker) this.lines.push(prefix + marker);
    } else if (marker) {
      // A prior entry may already fill the budget. Reclaim space for the marker.
      const kept = utf8Prefix(this.lines.join(this.separator), this.limit - marker.length);
      this.lines.length = 0;
      this.lines.push(kept + marker);
    }
    return false;
  }
}

export class CodexJsonlParser {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  private lineBytes = 0;
  private skippingLine = false;
  private sessionId: string | null = null;
  private readonly messages = new BoundedLines(MAX_REPLY_BYTES, "\n\n");
  private plain: BoundedLines | null = new BoundedLines(MAX_REPLY_BYTES, "\n");
  private readonly reasoning = new BoundedLines(MAX_REASONING_BYTES, "\n\n");
  private readonly errors = new BoundedLines(MAX_DIAGNOSTIC_BYTES, "; ");
  private readonly rawNonJsonLines = new BoundedLines(MAX_DIAGNOSTIC_BYTES, "\n");
  private turnFailed = false;
  private outputLimitExceeded: string | null = null;

  constructor(private readonly options: { includeReasoning?: boolean; plainText?: boolean } = {}) {}

  public push(chunk: Buffer | string): ParsedCodexEvent[] {
    return this.drainLines(typeof chunk === "string" ? chunk : this.decoder.write(chunk));
  }

  public flush(): ParsedCodexEvent[] {
    return this.drainLines(this.decoder.end() + "\n");
  }

  public getSessionId(): string | null {
    return this.sessionId;
  }

  public getResult(): ParsedCodexResult {
    return {
      sessionId: this.sessionId,
      reply: this.plain ? this.plain.lines.join("\n") : this.messages.lines.join("\n\n").trim(),
      reasoning: [...this.reasoning.lines],
      errors: [...this.errors.lines],
      rawNonJsonLines: [...this.rawNonJsonLines.lines],
      sawJsonEvent: !this.plain,
      turnFailed: this.turnFailed,
      outputLimitExceeded: this.outputLimitExceeded,
    };
  }

  private drainLines(text: string): ParsedCodexEvent[] {
    const events: ParsedCodexEvent[] = [];
    let start = 0;
    while (start < text.length) {
      const end = text.indexOf("\n", start);
      if (!this.skippingLine) {
        const part = text.slice(start, end < 0 ? text.length : end);
        this.lineBytes += Buffer.byteLength(part);
        if (this.lineBytes > MAX_JSONL_LINE_BYTES) {
          this.outputLimitExceeded ??= `JSONL line exceeds ${MAX_JSONL_LINE_BYTES} bytes.`;
          this.skippingLine = true;
          this.buffer = "";
        } else {
          this.buffer += part;
        }
      }
      if (end < 0) break;
      const line = this.buffer.trim();
      this.buffer = "";
      this.lineBytes = 0;
      this.skippingLine = false;
      start = end + 1;
      if (!line) continue;

      let obj = null;
      if (!this.options.plainText && line.startsWith("{")) {
        try {
          obj = asRecord(JSON.parse(line));
        } catch {
          // Legacy plain-text output can also begin with a brace.
        }
      }
      if (!obj || (!obj.type && !asRecord(obj.msg)?.type && !extractSessionId(obj))) {
        this.rawNonJsonLines.append(line);
        if (this.plain && !line.startsWith("WARNING:")) this.addReply(line, this.plain);
        continue;
      }

      this.plain = null;
      this.sessionId ??= extractSessionId(obj);
      const evt = this.processObject(obj);
      if (evt) events.push(evt);
    }
    return events;
  }

  private addReply(text: string, target = this.messages): void {
    if (!target.append(text)) {
      this.outputLimitExceeded ??= `Reply exceeds ${MAX_REPLY_BYTES} bytes.`;
    }
  }

  private addReasoning(text: string): void {
    if (this.options.includeReasoning) this.reasoning.append(text, "[truncated]");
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
      if (lastMsg && this.messages.lines.length === 0) this.addReply(lastMsg);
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
          if (!text) continue;
          if (rec.type === "reasoning" || rec.type === "agent_reasoning") this.addReasoning(text);
          else this.addReply(text);
        }
      }
      return { type: topType, progressMessage: "Received Codex response" };
    }
    if (topType === "error" || topType === "turn.failed") {
      if (topType === "turn.failed") this.turnFailed = true;
      const errMsg =
        asNonEmptyString(obj.message) ??
        asNonEmptyString(asRecord(obj.error)?.message) ??
        "Codex reported an error";
      this.errors.append(errMsg);
      return { type: topType, progressMessage: `Error: ${utf8Prefix(errMsg, MAX_DIAGNOSTIC_BYTES - 7)}` };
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
            if (text) this.addReply(text);
            return { type: itemType, progressMessage: "Received Codex response" };
          }
          if (itemType === "reasoning") {
            if (text) this.addReasoning(text);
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
        this.addReply(text);
        return { type: msgType, progressMessage: "Received Codex response" };
      }
      if ((msgType === "agent_reasoning" || msgType === "reasoning") && text) {
        this.addReasoning(text);
        return { type: msgType, progressMessage: "Codex reasoning step completed" };
      }
      if (msgType === "error" && text) {
        this.errors.append(text);
        return { type: msgType, progressMessage: `Error: ${utf8Prefix(text, MAX_DIAGNOSTIC_BYTES - 7)}` };
      }
      return { type: msgType };
    }

    return topType ? { type: topType } : null;
  }
}
