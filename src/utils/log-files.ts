import {
  appendFileSync,
  closeSync,
  fstatSync,
  openSync,
  readSync,
  writeFileSync,
} from "node:fs";

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const RETAIN_BYTES = 1024 * 1024;
export const defaultTailLines = 100;
export const maxOutputLines = 200;

/** One capped file: on overflow, keep recent context before the new output. */
export class ProcessLog {
  private size = 0;
  constructor(readonly path: string) {
    writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  }
  append(text: string): void {
    const bytes = Buffer.from(text);
    if (this.size + bytes.length <= MAX_LOG_BYTES) {
      appendFileSync(this.path, bytes);
      this.size += bytes.length;
    } else {
      const keep = Math.min(RETAIN_BYTES, MAX_LOG_BYTES - bytes.length);
      const contents =
        keep > 0
          ? Buffer.concat([retainedHistory(this.path, keep), bytes])
          : utf8Tail(bytes, MAX_LOG_BYTES);
      writeFileSync(this.path, contents);
      this.size = contents.length;
    }
  }
}

export function utf8Tail(bytes: Buffer, limit: number): Buffer {
  let start = Math.max(0, bytes.length - limit);
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  return bytes.subarray(start);
}

function retainedHistory(path: string, limit: number): Buffer {
  // The extra byte tells us if the suffix already starts at a line boundary.
  const bytes = readSuffix(path, limit + 1);
  if (bytes.length <= limit) return bytes;
  const newline = bytes.indexOf(0x0a);
  if (newline >= 0 && newline < bytes.length - 1)
    return bytes.subarray(newline + 1);
  // One long line: preserve its UTF-8 tail rather than discarding all context.
  return utf8Tail(bytes, limit);
}

function readSuffix(path: string, maxBytes: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, maxBytes));
    const n = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/** Read only a bounded suffix, including an unterminated last line. */
export function readTail(
  path: string,
  count = defaultTailLines,
  maxBytes = 128 * 1024,
) {
  const bytes = readSuffix(path, maxBytes + 1);
  const lines = utf8Tail(bytes, maxBytes).toString().split("\n");
  if (lines.at(-1) === "") lines.pop();
  return {
    lines: lines.slice(-count),
    truncated: bytes.length > maxBytes || lines.length > count,
  };
}
