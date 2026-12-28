import { afterEach, beforeEach, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { forEachJsonlLine } from "../src/jsonl";
import { parseTranscript } from "../src/transcript-to-messages";

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "csm-jsonl-")); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function readAll(content: string): string[] {
  const file = path.join(dir, "f.jsonl");
  fs.writeFileSync(file, content);
  const lines: string[] = [];
  forEachJsonlLine(file, (l) => { lines.push(l); });
  return lines;
}

it("reads the same lines as splitting the whole file", () => {
  // Lines longer than a chunk, with multi-byte characters across the boundary.
  const long = "é€😀".repeat(700_000);
  expect(readAll(`a\n\n  \n${long}\r\nx${long}\nlast`)).toEqual(["a", `${long}\r`, `x${long}`, "last"]);
  expect(readAll("a\nb\n")).toEqual(["a", "b"]);
  expect(readAll("")).toEqual([]);
});

it("throws when the file does not exist", () => {
  expect(() => forEachJsonlLine(path.join(dir, "missing"), () => {})).toThrow(/ENOENT/);
});

it("indexes the text of messages with images, not the image data", () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } };
  const line = (uuid: string, type: string, message: object, extra = {}) =>
    JSON.stringify({ type, uuid, timestamp: "2026-12-28T10:00:00Z", sessionId: "s", message, ...extra });
  const file = path.join(dir, "t.jsonl");
  fs.writeFileSync(file, [
    line("u1", "user", { role: "user", content: [{ type: "text", text: "Look" }, image] }),
    line("a1", "assistant", { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] }),
    line("u2", "user", { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "a photo" }, image] }] },
      { toolUseResult: { file: { base64: "QUJD" } } }),
  ].join("\n"));
  const messages = parseTranscript(file);
  expect(messages.map((m) => m.info.id)).toEqual(["u1", "a1"]);
  expect(messages[0].parts).toEqual([{ type: "text", text: "Look" }]);
  expect(messages[1].parts[0]).toMatchObject({ toolName: "Read", result: "a photo" });
  expect(JSON.stringify(messages)).not.toContain("QUJD");
});
