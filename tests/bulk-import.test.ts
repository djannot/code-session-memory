import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { bulkImportSessions, discoverBulkImportCandidates } from "../src/bulk-import";
import { SqliteDatabaseProvider } from "../src/providers/sqlite-provider";

const EMBEDDING_DIM = 3072;

vi.mock("../src/embedder", () => ({
  createEmbedder: () => ({
    embedText: vi.fn().mockResolvedValue(Array(EMBEDDING_DIM).fill(0.1)),
    embedBatch: vi.fn().mockImplementation(async (texts: string[]) =>
      texts.map(() => Array(EMBEDDING_DIM).fill(0.1)),
    ),
  }),
}));

const originalEnv = {
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  CODEX_HOME: process.env.CODEX_HOME,
  GEMINI_CONFIG_DIR: process.env.GEMINI_CONFIG_DIR,
  VSCODE_CONFIG_DIR: process.env.VSCODE_CONFIG_DIR,
};

function writeTranscript(root: string, ...segments: string[]): string {
  const filePath = path.join(root, ...segments);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "", "utf8");
  return filePath;
}

describe("discoverBulkImportCandidates", () => {
  let tempRoot: string | undefined;

  afterEach(() => {
    for (const key of Object.keys(originalEnv) as Array<keyof typeof originalEnv>) {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
    tempRoot = undefined;
  });

  it("discovers transcripts from each file-backed source and honors source filters", () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "csm-bulk-import-"));
    const claudeDir = path.join(tempRoot, "claude");
    const codexDir = path.join(tempRoot, "codex");
    const geminiDir = path.join(tempRoot, "gemini");
    const vscodeDir = path.join(tempRoot, "vscode");
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.CODEX_HOME = codexDir;
    process.env.GEMINI_CONFIG_DIR = geminiDir;
    process.env.VSCODE_CONFIG_DIR = vscodeDir;

    writeTranscript(claudeDir, "projects", "project", "claude-session.jsonl");
    writeTranscript(
      vscodeDir,
      "workspaceStorage",
      "workspace",
      "GitHub.copilot-chat",
      "transcripts",
      "vscode-session.jsonl",
    );

    const codexTranscript = path.join(
      codexDir,
      "sessions",
      "2026",
      "12",
      "rollout-2026-12-12-codex.jsonl",
    );
    fs.mkdirSync(path.dirname(codexTranscript), { recursive: true });
    fs.writeFileSync(codexTranscript, JSON.stringify({
      type: "session_meta",
      payload: { id: "codex-session", cwd: "/tmp/project" },
    }) + "\n", "utf8");

    const geminiTranscript = path.join(geminiDir, "tmp", "project", "chats", "session-gemini.json");
    fs.mkdirSync(path.dirname(geminiTranscript), { recursive: true });
    fs.writeFileSync(geminiTranscript, JSON.stringify({ session_id: "gemini-session", messages: [] }), "utf8");

    writeTranscript(
      geminiDir,
      "antigravity",
      "brain",
      "antigravity-session",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );

    const candidates = discoverBulkImportCandidates([
      "claude-code",
      "codex",
      "gemini-cli",
      "vscode",
      "antigravity",
    ]);

    expect(candidates.map(({ source, sessionId }) => [source, sessionId])).toEqual([
      ["antigravity", "antigravity-session"],
      ["claude-code", "claude-session"],
      ["codex", "codex-session"],
      ["gemini-cli", "gemini-session"],
      ["vscode", "vscode-session"],
    ]);
    expect(discoverBulkImportCandidates(["codex"]).map(({ source }) => source)).toEqual(["codex"]);
  });

  it("imports historical Claude, Codex, Gemini CLI and VS Code transcripts", async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "csm-bulk-import-e2e-"));
    const fixtures = path.join(__dirname, "fixtures");
    const provider = new SqliteDatabaseProvider({ dbPath: path.join(tempRoot, "sessions.db") });
    const candidates = [
      { sessionId: "claude-historical", source: "claude-code" as const, transcriptPath: path.join(fixtures, "claude-session.jsonl") },
      { sessionId: "codex-historical", source: "codex" as const, transcriptPath: path.join(fixtures, "codex-session.jsonl") },
      { sessionId: "gemini-historical", source: "gemini-cli" as const, transcriptPath: path.join(fixtures, "gemini-session.json") },
      { sessionId: "vscode-historical", source: "vscode" as const, transcriptPath: path.join(fixtures, "vscode-session.jsonl") },
    ];

    try {
      const report = await bulkImportSessions(provider, candidates);
      expect(report.imported).toBe(candidates.length);
      expect(report.failed).toBe(0);
      for (const candidate of candidates) {
        expect((await provider.getSessionMeta(candidate.sessionId))?.source).toBe(candidate.source);
      }
    } finally {
      await provider.close();
    }
  });
});
