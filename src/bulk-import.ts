import fs from "fs";
import os from "os";
import path from "path";
import { antigravityTranscriptToMessages, deriveAntigravitySessionTitle } from "./antigravity-transcript-to-messages";
import { codexSessionToMessages, deriveCodexSessionTitle } from "./codex-session-to-messages";
import {
  cursorSessionToMessages,
  getComposerData,
  listComposerIds,
  openCursorDb,
  resolveCursorDbPath,
} from "./cursor-to-messages";
import { geminiSessionToMessages, deriveGeminiSessionTitle } from "./gemini-session-to-messages";
import { indexNewMessages } from "./indexer";
import {
  getMessagesFromOpenCodeDb,
  listSessionsFromOpenCodeDb,
  resolveOpenCodeDbPath,
} from "./opencode-db-to-messages";
import { parseTranscript, deriveSessionTitle } from "./transcript-to-messages";
import { discoverAllAntigravityTranscripts } from "./transcript-discovery";
import { parseVscodeTranscript, deriveVscodeSessionTitle } from "./vscode-transcript-to-messages";
import type { DatabaseProvider } from "./providers/types";
import type { FullMessage, SessionSource } from "./types";

export const BULK_IMPORT_SOURCES: readonly SessionSource[] = [
  "opencode",
  "claude-code",
  "cursor",
  "vscode",
  "codex",
  "gemini-cli",
  "antigravity",
];

export interface BulkImportCandidate {
  sessionId: string;
  source: SessionSource;
  title?: string;
  directory?: string;
  transcriptPath?: string;
}

export interface BulkImportSessionResult {
  sessionId: string;
  source: SessionSource;
  status: "imported" | "skipped" | "failed";
  messages?: number;
  reason?: string;
}

export interface BulkImportReport {
  total: number;
  imported: number;
  skipped: number;
  failed: number;
  results: BulkImportSessionResult[];
}

export interface BulkImportOptions {
  onProgress?: (done: number, total: number, result: BulkImportSessionResult) => void;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function listDirectories(directory: string): fs.Dirent[] {
  try {
    return fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

function walkFiles(directory: string, matches: (filePath: string) => boolean, files: string[] = []): string[] {
  for (const entry of listDirectories(directory)) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) walkFiles(fullPath, matches, files);
    else if (entry.isFile() && matches(fullPath)) files.push(fullPath);
  }
  return files;
}

function getVscodeUserDir(): string {
  if (process.env.VSCODE_CONFIG_DIR) return process.env.VSCODE_CONFIG_DIR;
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Code", "User");
  }
  return path.join(os.homedir(), ".config", "Code", "User");
}

function addCandidate(
  candidates: Map<string, BulkImportCandidate & { modifiedAt: number }>,
  candidate: BulkImportCandidate,
  modifiedAt = 0,
): void {
  const key = `${candidate.source}\0${candidate.sessionId}`;
  const previous = candidates.get(key);
  if (!previous || modifiedAt > previous.modifiedAt) {
    candidates.set(key, { ...candidate, modifiedAt });
  }
}

function discoverClaude(candidates: Map<string, BulkImportCandidate & { modifiedAt: number }>): void {
  const projectsDir = path.join(
    process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"),
    "projects",
  );
  for (const project of listDirectories(projectsDir)) {
    if (!project.isDirectory()) continue;
    const projectDir = path.join(projectsDir, project.name);
    for (const entry of listDirectories(projectDir)) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const transcriptPath = path.join(projectDir, entry.name);
      addCandidate(candidates, {
        sessionId: path.basename(entry.name, ".jsonl"),
        source: "claude-code",
        transcriptPath,
      }, fs.statSync(transcriptPath).mtimeMs);
    }
  }
}

function readCodexMetadata(filePath: string): { sessionId: string; directory?: string } | null {
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(16 * 1024);
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const firstLine = buffer.toString("utf8", 0, bytesRead).split("\n", 1)[0];
    let line: { type?: string; payload?: { id?: string; cwd?: string } };
    try {
      line = JSON.parse(firstLine) as typeof line;
    } catch (error) {
      throw new Error(`Could not parse Codex session metadata in ${filePath}: ${String(error)}`);
    }
    if (line.type !== "session_meta" || !line.payload?.id) {
      throw new Error(`Missing Codex session metadata in ${filePath}`);
    }
    return { sessionId: line.payload.id, directory: line.payload.cwd };
  } finally {
    fs.closeSync(fd);
  }
}

function discoverCodex(candidates: Map<string, BulkImportCandidate & { modifiedAt: number }>): void {
  const sessionsDir = path.join(
    process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"),
    "sessions",
  );
  for (const transcriptPath of walkFiles(
    sessionsDir,
    (filePath) => path.basename(filePath).startsWith("rollout-") && filePath.endsWith(".jsonl"),
  )) {
    const metadata = readCodexMetadata(transcriptPath);
    if (!metadata) continue;
    addCandidate(candidates, {
      ...metadata,
      source: "codex",
      transcriptPath,
    }, fs.statSync(transcriptPath).mtimeMs);
  }
}

function discoverGemini(candidates: Map<string, BulkImportCandidate & { modifiedAt: number }>): void {
  const tmpDir = path.join(
    process.env.GEMINI_CONFIG_DIR ?? path.join(os.homedir(), ".gemini"),
    "tmp",
  );
  for (const transcriptPath of walkFiles(
    tmpDir,
    (filePath) => path.basename(filePath).startsWith("session-") && filePath.endsWith(".json"),
  )) {
    let transcript: { sessionId?: string; session_id?: string };
    try {
      transcript = JSON.parse(fs.readFileSync(transcriptPath, "utf8")) as typeof transcript;
    } catch (error) {
      throw new Error(`Could not parse Gemini session transcript ${transcriptPath}: ${String(error)}`);
    }
    const sessionId = transcript.sessionId ?? transcript.session_id;
    if (!sessionId) throw new Error(`Missing Gemini session ID in ${transcriptPath}`);
    addCandidate(candidates, {
      sessionId,
      source: "gemini-cli",
      transcriptPath,
    }, fs.statSync(transcriptPath).mtimeMs);
  }
}

function discoverVscode(candidates: Map<string, BulkImportCandidate & { modifiedAt: number }>): void {
  const workspaceStorage = path.join(getVscodeUserDir(), "workspaceStorage");
  for (const workspace of listDirectories(workspaceStorage)) {
    if (!workspace.isDirectory()) continue;
    const transcriptsDir = path.join(
      workspaceStorage,
      workspace.name,
      "GitHub.copilot-chat",
      "transcripts",
    );
    for (const transcript of listDirectories(transcriptsDir)) {
      if (!transcript.isFile() || !transcript.name.endsWith(".jsonl")) continue;
      const transcriptPath = path.join(transcriptsDir, transcript.name);
      addCandidate(candidates, {
        sessionId: path.basename(transcript.name, ".jsonl"),
        source: "vscode",
        transcriptPath,
      }, fs.statSync(transcriptPath).mtimeMs);
    }
  }
}

function discoverCursor(candidates: Map<string, BulkImportCandidate & { modifiedAt: number }>): void {
  const dbPath = resolveCursorDbPath();
  if (!fs.existsSync(dbPath)) return;
  const db = openCursorDb(dbPath);
  try {
    for (const sessionId of listComposerIds(db)) {
      const composer = getComposerData(db, sessionId);
      addCandidate(candidates, {
        sessionId,
        source: "cursor",
        title: composer?.name,
      }, composer?.lastUpdatedAt ?? composer?.createdAt ?? 0);
    }
  } finally {
    db.close();
  }
}

function discoverOpenCode(candidates: Map<string, BulkImportCandidate & { modifiedAt: number }>): void {
  const dbPath = resolveOpenCodeDbPath();
  if (!fs.existsSync(dbPath)) return;
  const sessions = listSessionsFromOpenCodeDb(dbPath);
  if (!sessions) throw new Error(`Could not read the OpenCode database at ${dbPath}`);
  for (const session of sessions) {
    addCandidate(candidates, {
      sessionId: session.id,
      source: "opencode",
      title: session.title,
      directory: session.directory,
    });
  }
}

/** Discovers saved sessions for selected local tools. By default, scans every supported source. */
export function discoverBulkImportCandidates(
  sources: readonly SessionSource[] = BULK_IMPORT_SOURCES,
): BulkImportCandidate[] {
  const candidates = new Map<string, BulkImportCandidate & { modifiedAt: number }>();
  for (const source of sources) {
    switch (source) {
      case "opencode":
        discoverOpenCode(candidates);
        break;
      case "claude-code":
        discoverClaude(candidates);
        break;
      case "cursor":
        discoverCursor(candidates);
        break;
      case "vscode":
        discoverVscode(candidates);
        break;
      case "codex":
        discoverCodex(candidates);
        break;
      case "gemini-cli":
        discoverGemini(candidates);
        break;
      case "antigravity":
        for (const transcript of discoverAllAntigravityTranscripts()) {
          addCandidate(candidates, {
            sessionId: transcript.conversationId,
            source,
            transcriptPath: transcript.transcriptPath,
          }, fs.statSync(transcript.transcriptPath).mtimeMs);
        }
        break;
    }
  }

  return [...candidates.values()]
    .map(({ modifiedAt: _modifiedAt, ...candidate }) => candidate)
    .sort((a, b) => a.source.localeCompare(b.source) || a.sessionId.localeCompare(b.sessionId));
}

function loadMessages(candidate: BulkImportCandidate): FullMessage[] | null {
  if (candidate.transcriptPath) fs.accessSync(candidate.transcriptPath, fs.constants.R_OK);

  switch (candidate.source) {
    case "opencode":
      return getMessagesFromOpenCodeDb(candidate.sessionId);
    case "claude-code":
      return candidate.transcriptPath ? parseTranscript(candidate.transcriptPath) : [];
    case "cursor": {
      const db = openCursorDb();
      try {
        return cursorSessionToMessages(db, candidate.sessionId);
      } finally {
        db.close();
      }
    }
    case "vscode":
      return candidate.transcriptPath ? parseVscodeTranscript(candidate.transcriptPath) : [];
    case "codex":
      return candidate.transcriptPath ? codexSessionToMessages(candidate.transcriptPath) : [];
    case "gemini-cli":
      return candidate.transcriptPath ? geminiSessionToMessages(candidate.transcriptPath) : [];
    case "antigravity":
      return candidate.transcriptPath
        ? antigravityTranscriptToMessages(candidate.transcriptPath, { conversationId: candidate.sessionId })
        : [];
  }
}

function deriveTitle(candidate: BulkImportCandidate, messages: FullMessage[]): string {
  if (candidate.title?.trim()) return candidate.title.trim();
  switch (candidate.source) {
    case "opencode": return candidate.sessionId;
    case "claude-code": return deriveSessionTitle(messages);
    case "cursor": return deriveSessionTitle(messages);
    case "vscode": return deriveVscodeSessionTitle(messages);
    case "codex": return deriveCodexSessionTitle(messages);
    case "gemini-cli": return deriveGeminiSessionTitle(messages, candidate.sessionId);
    case "antigravity": return deriveAntigravitySessionTitle(messages, candidate.sessionId);
  }
}

/** Reads a candidate without writing to the database or generating embeddings. */
export function inspectBulkImportCandidate(candidate: BulkImportCandidate): {
  messages: number;
  title: string;
} {
  const messages = loadMessages(candidate);
  if (messages === null) throw new Error(`Could not read ${candidate.source} session ${candidate.sessionId}`);
  return { messages: messages.length, title: deriveTitle(candidate, messages) };
}

/** Imports all newly discovered messages using the existing incremental indexer. */
export async function bulkImportSessions(
  provider: DatabaseProvider,
  candidates: BulkImportCandidate[],
  options: BulkImportOptions = {},
): Promise<BulkImportReport> {
  const report: BulkImportReport = {
    total: candidates.length,
    imported: 0,
    skipped: 0,
    failed: 0,
    results: [],
  };

  for (const candidate of candidates) {
    let result: BulkImportSessionResult;
    try {
      const existing = await provider.getSessionMeta(candidate.sessionId);
      if (existing && existing.source !== candidate.source) {
        throw new Error(`Session ID is already indexed as source "${existing.source}"`);
      }

      const messages = loadMessages(candidate);
      if (messages === null) {
        throw new Error(`Could not read ${candidate.source} session data`);
      }
      if (messages.length === 0) {
        result = {
          sessionId: candidate.sessionId,
          source: candidate.source,
          status: "skipped",
          reason: "No messages found",
        };
      } else {
        const title = existing?.session_title || deriveTitle(candidate, messages);
        const indexed = await indexNewMessages(
          provider,
          {
            id: candidate.sessionId,
            title,
            directory: existing?.project ?? candidate.directory ?? "",
          },
          messages,
          candidate.source,
          { transcriptPath: candidate.transcriptPath },
        );

        result = indexed.indexed > 0
          ? {
              sessionId: candidate.sessionId,
              source: candidate.source,
              status: "imported",
              messages: indexed.indexed,
            }
          : {
              sessionId: candidate.sessionId,
              source: candidate.source,
              status: "skipped",
              messages: indexed.skipped,
              reason: "Already indexed",
            };
      }
    } catch (error) {
      result = {
        sessionId: candidate.sessionId,
        source: candidate.source,
        status: "failed",
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    report[result.status]++;
    report.results.push(result);
    options.onProgress?.(report.results.length, candidates.length, result);
  }

  await provider.checkpoint();
  return report;
}
