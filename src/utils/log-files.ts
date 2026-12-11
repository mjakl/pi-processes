import {
  appendFileSync,
  closeSync,
  fstatSync,
  openSync,
  readSync,
  writeFileSync,
} from "node:fs";

const MAX_LOG_BYTES = 5 * 1024 * 1024;
export const defaultTailLines = 100;
export const maxOutputLines = 200;

/** Start a fresh window at the cap. No second file or offsets survive a reset. */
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
      const tail = utf8Tail(bytes, MAX_LOG_BYTES);
      writeFileSync(this.path, tail);
      this.size = tail.length;
    }
  }
}

export function utf8Tail(bytes: Buffer, limit: number): Buffer {
  let start = Math.max(0, bytes.length - limit);
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  return bytes.subarray(start);
}

/** Read only a bounded suffix, including an unterminated last line. */
export function readTail(
  path: string,
  count = defaultTailLines,
  maxBytes = 128 * 1024,
) {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, maxBytes));
    const n = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    const text = utf8Tail(buffer.subarray(0, n), maxBytes).toString();
    const lines = text.split("\n");
    if (lines.at(-1) === "") lines.pop();
    return {
      lines: lines.slice(-count),
      truncated: size > maxBytes || lines.length > count,
    };
  } finally {
    closeSync(fd);
  }
}
