/**
 * Parses a Claude Code JSONL transcript into the FullMessage[] format used
 * by the indexer.
 *
 * Transcript format observations:
 * - Each line is a JSON object with a `type` field
 * - `type: "file-history-snapshot"` — internal snapshot, skip
 * - `type: "user"` with `isMeta: true` — local command caveat, skip
 * - `type: "user"` with array `content` of `tool_result` — tool output, keep
 * - `type: "user"` with string `content` — regular user message, keep
 *   (but skip /command messages and login stdout noise)
 * - `type: "assistant"` — may appear multiple times with the same `message.id`
 *   (streaming chunks); we keep the LAST entry per message.id
 * - `isApiErrorMessage: true` — skip
 * - Assistant `content` blocks of type "thinking" — skip (internal reasoning)
 * - Assistant `content` blocks of type "tool_use" — keep (tool call)
 * - User `content` array with `tool_result` — keep (tool output)
 */

import { forEachJsonlLine } from "./jsonl";
import type { FullMessage, MessagePart, MessageTokens } from "./types";

// ---------------------------------------------------------------------------
// IDE context tag stripping
// ---------------------------------------------------------------------------

/** Regex to match and remove IDE-injected XML tags and their content */
const IDE_TAG_RE = /<(ide_opened_file|ide_selection|system-reminder)>[\s\S]*?<\/\1>/g;

/**
 * Strips IDE context tags (ide_opened_file, ide_selection, system-reminder)
 * from user message text. Returns the cleaned text trimmed.
 */
function stripIdeContextTags(text: string): string {
  return text.replace(IDE_TAG_RE, "").trim();
}

// ---------------------------------------------------------------------------
// Raw transcript line shapes
// ---------------------------------------------------------------------------

interface TranscriptUserLine {
  type: "user";
  uuid: string;
  timestamp: string;
  sessionId: string;
  isMeta?: boolean;
  isApiErrorMessage?: boolean;
  message: {
    role: "user";
    content: string | (TranscriptToolResult | TranscriptToolResultContentBlock)[];
  };
  toolUseResult?: {
    stdout?: string;
    stderr?: string;
  };
  sourceToolAssistantUUID?: string;
}

interface TranscriptToolResultContentBlock {
  type: "text";
  text: string;
}

interface TranscriptToolResult {
  type: "tool_result";
  tool_use_id: string;
  // Claude Code sends either a plain string or an array of content blocks
  content: string | TranscriptToolResultContentBlock[];
  is_error: boolean;
}

interface TranscriptAssistantLine {
  type: "assistant";
  uuid: string;
  timestamp: string;
  sessionId: string;
  isApiErrorMessage?: boolean;
  message: {
    id: string;
    role: "assistant";
    model?: string;
    content: TranscriptContentBlock[];
    stop_reason?: string | null;
    usage?: TranscriptUsage;
  };
  requestId?: string;
}

/** Token usage as written by Claude Code on every assistant line of one API response. */
interface TranscriptUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens_details?: { thinking_tokens?: number };
}

interface TranscriptContentBlock {
  type: "text" | "thinking" | "tool_use";
  // text
  text?: string;
  // thinking
  thinking?: string;
  signature?: string;
  // tool_use
  id?: string;
  name?: string;
  input?: unknown;
}

type TranscriptLine =
  | TranscriptUserLine
  | TranscriptAssistantLine
  | { type: string; [key: string]: unknown };

// ---------------------------------------------------------------------------
// Converters
// ---------------------------------------------------------------------------

function convertUserMessage(line: TranscriptUserLine): FullMessage | null {
  const content = line.message.content;

  // Skip meta messages (local command caveats, /login stdout, etc.)
  if (line.isMeta) return null;

  // Skip API error messages
  if (line.isApiErrorMessage) return null;

  const parts: MessagePart[] = [];

  if (typeof content === "string") {
    const text = stripIdeContextTags(content);
    // Skip empty, slash-commands, and local-command XML noise
    if (!text) return null;
    if (text.startsWith("<local-command") || text.startsWith("<command-name>")) return null;
    parts.push({ type: "text", text });
  } else if (Array.isArray(content)) {
    // Content array may contain text blocks AND/OR tool_result blocks.
    // Claude Code (especially via VS Code extension) sends user messages
    // with content as [{type: "text", text: "..."}] instead of a plain string.
    for (const block of content) {
      if (block.type === "text" && "text" in block) {
        const text = stripIdeContextTags(block.text ?? "");
        if (text && !text.startsWith("<local-command") && !text.startsWith("<command-name>")) {
          parts.push({ type: "text", text });
        }
      } else if (block.type === "tool_result" && "tool_use_id" in block) {
        const trBlock = block as TranscriptToolResult;
        // content may be a plain string or an array of { type: "text", text } blocks
        let resultText: string;
        if (typeof trBlock.content === "string") {
          resultText = trBlock.content;
        } else if (Array.isArray(trBlock.content)) {
          resultText = trBlock.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("\n");
        } else {
          resultText = "";
        }
        parts.push({
          type: "tool-invocation",
          toolName: "tool_result",
          toolCallId: trBlock.tool_use_id,
          state: "result",
          result: resultText || (trBlock.is_error ? "(error)" : "(no output)"),
        });
      }
    }
  }

  if (parts.length === 0) return null;

  // Messages that contain only tool_result blocks are labeled as "tool" role
  // so the renderer can emit "## Tool Result" instead of "## User".
  const isToolResultOnly =
    Array.isArray(line.message.content) &&
    parts.every((p) => p.type === "tool-invocation" && p.toolName === "tool_result");

  return {
    info: {
      id: line.uuid,
      role: isToolResultOnly ? "tool" : "user",
      time: { created: new Date(line.timestamp).getTime() },
    },
    parts,
  };
}

function convertAssistantMessage(line: TranscriptAssistantLine): FullMessage | null {
  if (line.isApiErrorMessage) return null;

  const parts: MessagePart[] = [];

  for (const block of line.message.content) {
    switch (block.type) {
      case "text":
        if (block.text?.trim()) {
          parts.push({ type: "text", text: block.text.trim() });
        }
        break;

      case "tool_use": {
        const result = (block as unknown as Record<string, unknown>)._result as string | undefined;
        parts.push({
          type: "tool-invocation",
          toolName: block.name ?? "unknown",
          toolCallId: block.id,
          state: result !== undefined ? "result" : "call",
          args: block.input,
          ...(result !== undefined ? { result } : {}),
        });
        break;
      }

      case "thinking":
        // Skip internal reasoning — not useful to index
        break;
    }
  }

  if (parts.length === 0) return null;

  return {
    info: {
      id: line.uuid,
      role: "assistant",
      modelID: normalizeModel(line.message.model),
      tokens: usageToTokens(line.message.usage),
      time: { created: new Date(line.timestamp).getTime() },
    },
    parts,
  };
}

/**
 * Claude Code writes placeholder models such as "<synthetic>" for messages it
 * generates locally (no API call). Those are not real models — drop them.
 */
function normalizeModel(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const trimmed = model.trim();
  if (!trimmed || trimmed.startsWith("<")) return undefined;
  return trimmed;
}

/**
 * Converts Claude's `usage` block into the shared MessageTokens shape.
 * Claude Code repeats the same usage on every JSONL line of one API response
 * (one line per content block), and parseTranscript keeps a single line per
 * message.id, so this is counted exactly once per message.
 */
function usageToTokens(usage: TranscriptUsage | undefined): MessageTokens | undefined {
  if (!usage) return undefined;
  const input = usage.input_tokens ?? 0;
  const output = usage.output_tokens ?? 0;
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  const reasoning = usage.output_tokens_details?.thinking_tokens ?? 0;
  return {
    input,
    output,
    reasoning,
    total: input + output + cacheRead + cacheWrite,
    cache: { read: cacheRead, write: cacheWrite },
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Frees what the indexer never reads before the line is kept in memory.
 * Claude Code stores every image twice as base64 (in the message and in
 * toolUseResult), which can be most of a transcript's size.
 */
function dropUnindexedContent(line: TranscriptUserLine): void {
  delete line.toolUseResult;
  const content = line.message?.content;
  if (!Array.isArray(content)) return;
  line.message.content = content.filter((b) => b.type === "text" || b.type === "tool_result");
  for (const block of line.message.content) {
    if (block.type === "tool_result" && Array.isArray(block.content)) {
      block.content = block.content.filter((b) => b.type === "text");
    }
  }
}

/**
 * Parses a Claude Code JSONL transcript file into FullMessage[].
 *
 * Deduplicates streaming assistant chunks (same message.id → keep last),
 * and pairs tool_use calls with their tool_result responses.
 */
export function parseTranscript(transcriptPath: string): FullMessage[] {
  // First pass: collect all lines, deduplicate assistant messages by message.id.
  // Claude Code emits multiple entries per assistant message (streaming chunks,
  // thinking-only vs final). We want:
  //   - orderedEntries: one slot per logical message (keyed by first-seen uuid
  //     for users, first-seen message.id for assistants)
  //   - assistantByMsgId: always updated to the LAST entry (most complete content)
  const assistantByMsgId = new Map<string, TranscriptAssistantLine>();
  // For assistants, track which message.id has already been slotted in orderedEntries
  const seenAssistantMsgIds = new Set<string>();
  const orderedEntries: Array<{ uuid: string; line: TranscriptLine }> = [];
  const seenUuids = new Set<string>();

  forEachJsonlLine(transcriptPath, (raw) => {
    let line: TranscriptLine;
    try {
      line = JSON.parse(raw);
    } catch {
      return;
    }

    if (line.type === "file-history-snapshot") return;

    if (line.type === "assistant") {
      const al = line as TranscriptAssistantLine;
      const msgId = al.message?.id;
      if (msgId) {
        // Always overwrite — last chunk wins (most complete content)
        assistantByMsgId.set(msgId, al);
        // Only add ONE slot per message.id (use the first-seen uuid as the
        // stable cursor id for incremental indexing)
        if (!seenAssistantMsgIds.has(msgId)) {
          seenAssistantMsgIds.add(msgId);
          seenUuids.add(al.uuid);
          orderedEntries.push({ uuid: al.uuid, line });
        }
      }
      return;
    }

    if (line.type === "user" || line.type === "system") {
      const ul = line as TranscriptUserLine;
      if (!seenUuids.has(ul.uuid)) {
        seenUuids.add(ul.uuid);
        dropUnindexedContent(ul);
        orderedEntries.push({ uuid: ul.uuid, line });
      }
    }
  });

  // Second pass: resolve assistant lines to their final (deduplicated) version
  // and pair tool_use with tool_result
  const messages: FullMessage[] = [];

  // Build a map: tool_use_id → tool result text (from user tool_result messages)
  const toolResults = new Map<string, string>();
  for (const { line } of orderedEntries) {
    if (line.type !== "user") continue;
    const ul = line as TranscriptUserLine;
    if (Array.isArray(ul.message.content)) {
      for (const block of ul.message.content) {
        if (block.type === "tool_result" && "tool_use_id" in block) {
          let text: string;
          if (typeof block.content === "string") {
            text = block.content ?? "";
          } else if (Array.isArray(block.content)) {
            text = block.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
          } else {
            text = "";
          }
          toolResults.set(block.tool_use_id, text);
        }
      }
    }
  }

  for (const { uuid: slotUuid, line } of orderedEntries) {
    if (line.type === "assistant") {
      const al = line as TranscriptAssistantLine;
      const msgId = al.message?.id;
      // Use the final (deduplicated) version for content, but preserve the
      // first-seen uuid as the stable info.id for incremental indexing cursors.
      const finalLine = msgId ? (assistantByMsgId.get(msgId) ?? al) : al;

      // Enrich tool_use blocks with their results
      const enriched: TranscriptAssistantLine = {
        ...finalLine,
        // Override uuid with the stable slot uuid so info.id stays consistent
        uuid: slotUuid,
        message: {
          ...finalLine.message,
          content: finalLine.message.content.map((block) => {
            if (block.type === "tool_use" && block.id && toolResults.has(block.id)) {
              return { ...block, _result: toolResults.get(block.id) };
            }
            return block;
          }),
        },
      };

      const msg = convertAssistantMessage(enriched);
      if (msg) messages.push(msg);
    } else if (line.type === "user") {
      const ul = line as TranscriptUserLine;
      const msg = convertUserMessage(ul);
      // Skip tool_result-only messages — their content is now merged
      // into the preceding assistant message's tool_use blocks
      if (msg && msg.info.role !== "tool") messages.push(msg);
    }
  }

  return messages;
}

/**
 * Derives a session title from the transcript messages.
 * Uses the first meaningful user message text, truncated to 60 chars.
 */
export function deriveSessionTitle(messages: FullMessage[]): string {
  for (const msg of messages) {
    if (msg.info.role !== "user") continue;
    for (const part of msg.parts) {
      if (part.type === "text" && part.text) {
        const title = part.text.replace(/\s+/g, " ").trim().slice(0, 60);
        if (title) return title;
      }
    }
  }
  return "Claude Code Session";
}
