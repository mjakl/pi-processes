/**
 * LogFileViewer reads the manager's combined log file and renders a scrollable
 * window of lines for the `/ps` overlay.
 */

import { statSync } from "node:fs";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { sanitizeLine } from "../utils";
import { readTail } from "../utils/log-files";

interface LogFileViewerOptions {
  filePath: string;
  theme: Theme;
  /** Start in follow mode (auto-scroll to tail). Default: false */
  follow?: boolean;
}

const MAX_RETAINED_LOG_LINES = 10_000;
const MAX_READ_BYTES = 512 * 1024;

export class LogFileViewer {
  private filePath: string;
  private theme: Theme;

  private follow: boolean;
  private cache?: { stamp: string; lines: string[] };
  /** Index of the last visible retained line (1-based); null follows the tail. */
  private anchorEnd: number | null = null;
  private lastPageSize = 1;

  constructor(opts: LogFileViewerOptions) {
    this.filePath = opts.filePath;
    this.theme = opts.theme;
    this.follow = opts.follow ?? false;
  }

  private readAllLines(): string[] {
    // While scrolled back, freeze the snapshot so new output cannot move it.
    if (!this.follow && this.cache) return this.cache.lines;
    try {
      const stat = statSync(this.filePath, { bigint: true });
      const stamp = `${stat.mtimeNs}:${stat.size}`;
      if (stamp !== this.cache?.stamp) {
        this.cache = {
          stamp,
          lines: readTail(this.filePath, MAX_RETAINED_LOG_LINES, MAX_READ_BYTES)
            .lines,
        };
      }
      return this.cache.lines;
    } catch {
      this.cache = undefined;
      return [];
    }
  }

  scrollToTop(): void {
    const total = this.readAllLines().length;
    this.anchorEnd = Math.min(this.lastPageSize, total);
    this.follow = false;
  }

  /** delta > 0 = scroll toward older content, delta < 0 = toward newer. */
  scrollBy(delta: number): void {
    const total = this.readAllLines().length;
    const minimumEnd = Math.min(this.lastPageSize, total);
    const currentEnd =
      this.anchorEnd === null
        ? total
        : Math.min(total, Math.max(minimumEnd, this.anchorEnd));
    this.anchorEnd = Math.min(total, Math.max(minimumEnd, currentEnd - delta));
    this.follow = false;
  }

  toggleFollow(): boolean {
    this.follow = !this.follow;
    this.anchorEnd = this.follow ? null : this.readAllLines().length;
    return this.follow;
  }

  isFollowing(): boolean {
    return this.follow;
  }

  /** Returns up to `maxLines` rendered content lines. */
  renderLines(width: number, maxLines: number): string[] {
    const dim = (s: string) => this.theme.fg("dim", s);
    const pageSize = Math.max(0, Math.floor(maxLines));
    this.lastPageSize = Math.max(1, pageSize);
    if (pageSize === 0) return [];

    const lines = this.readAllLines();
    const total = lines.length;
    if (total === 0) return [dim("(no output yet)")];

    const endIdx = this.resolveEnd(total, pageSize);
    const startIdx = Math.max(0, endIdx - pageSize);

    return lines
      .slice(startIdx, endIdx)
      .map((line) => truncateToWidth(sanitizeLine(line), width));
  }

  /** Returns a single status-bar string exactly `width` characters wide. */
  renderStatusBar(width: number): string {
    const dim = (s: string) => this.theme.fg("dim", s);
    const accent = (s: string) => this.theme.fg("accent", s);

    const total = this.readAllLines().length;
    let status: string;

    if (this.follow) {
      status = accent("following");
    } else if (total === 0) {
      status = dim("empty");
    } else {
      const endIdx = this.resolveEnd(total, this.lastPageSize);
      const pct = Math.round((endIdx / total) * 100);
      status = dim(`${pct}%  L${endIdx}/${total}`);
    }

    const safe = truncateToWidth(status, width);
    return safe + " ".repeat(Math.max(0, width - visibleWidth(safe)));
  }

  private resolveEnd(total: number, pageSize: number): number {
    const minimumEnd = Math.min(pageSize, total);
    return Math.min(total, Math.max(minimumEnd, this.anchorEnd ?? total));
  }
}
