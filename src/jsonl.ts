import fs from "fs";

const CHUNK_BYTES = 4 * 1024 * 1024;
const NEWLINE = 0x0a;

/**
 * Calls `onLine` for every non-blank line of a file.
 *
 * Reads in chunks instead of one string: transcripts that embed screenshots
 * outgrow Node's maximum string length (512 MB), and readFileSync then throws.
 */
export function forEachJsonlLine(filePath: string, onLine: (line: string) => void): void {
  const fd = fs.openSync(filePath, "r");
  try {
    let pending: Buffer[] = [];

    const flush = () => {
      if (pending.length === 0) return;
      const bytes = Buffer.concat(pending);
      pending = [];
      let line: string;
      try {
        line = bytes.toString("utf8");
      } catch {
        return; // a single line over the limit cannot be parsed: skip it, keep the rest
      }
      if (line.trim()) onLine(line);
    };

    for (;;) {
      // A new buffer each time: `pending` keeps slices of the previous ones.
      const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
      const bytesRead = fs.readSync(fd, chunk, 0, CHUNK_BYTES, null);
      if (bytesRead === 0) break;
      let start = 0;
      for (;;) {
        const end = chunk.subarray(0, bytesRead).indexOf(NEWLINE, start);
        if (end === -1) break;
        pending.push(chunk.subarray(start, end));
        flush();
        start = end + 1;
      }
      if (start < bytesRead) pending.push(chunk.subarray(start, bytesRead));
    }
    flush();
  } finally {
    fs.closeSync(fd);
  }
}
