import fs from "fs";
import { antigravityTranscriptToMessages, deriveAntigravitySessionTitle } from "./antigravity-transcript-to-messages";
import { indexNewMessages } from "./indexer";
import type { DatabaseProvider } from "./providers/types";
import type { AntigravityTranscript } from "./transcript-discovery";

export interface BulkImportSessionResult {
  conversationId: string;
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

/** Imports all messages from each Antigravity transcript not already indexed. */
export async function bulkImportAntigravity(
  provider: DatabaseProvider,
  transcripts: AntigravityTranscript[],
  options: BulkImportOptions = {},
): Promise<BulkImportReport> {
  const report: BulkImportReport = {
    total: transcripts.length,
    imported: 0,
    skipped: 0,
    failed: 0,
    results: [],
  };

  for (const transcript of transcripts) {
    let result: BulkImportSessionResult;
    try {
      fs.accessSync(transcript.transcriptPath, fs.constants.R_OK);
      const messages = antigravityTranscriptToMessages(transcript.transcriptPath, {
        conversationId: transcript.conversationId,
      });

      if (messages.length === 0) {
        result = {
          conversationId: transcript.conversationId,
          status: "skipped",
          reason: "No messages found in transcript",
        };
      } else {
        const existing = await provider.getSessionMeta(transcript.conversationId);
        const title = existing?.session_title || deriveAntigravitySessionTitle(messages, transcript.conversationId);
        const indexed = await indexNewMessages(
          provider,
          { id: transcript.conversationId, title, directory: existing?.project ?? "" },
          messages,
          "antigravity",
          { transcriptPath: transcript.transcriptPath },
        );

        result = indexed.indexed > 0
          ? { conversationId: transcript.conversationId, status: "imported", messages: indexed.indexed }
          : {
              conversationId: transcript.conversationId,
              status: "skipped",
              messages: indexed.skipped,
              reason: "Already indexed",
            };
      }
    } catch (error) {
      result = {
        conversationId: transcript.conversationId,
        status: "failed",
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    report[result.status]++;
    report.results.push(result);
    options.onProgress?.(report.results.length, transcripts.length, result);
  }

  await provider.checkpoint();
  return report;
}
