import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * What happened to one account email.
 *
 * Only routing metadata is kept: recipient, type and outcome. The rendered
 * subject and body are never stored, so the file stays free of balances,
 * credit amounts and any other per-member content.
 */
export type NotificationDeliveryStatus = "sent" | "failed" | "skipped";

export type NotificationDelivery = {
  id: string;
  at: number;
  type: string;
  status: NotificationDeliveryStatus;
  /** Normalized recipient; absent when the account has no usable address. */
  to?: string;
  userId?: string;
  provider?: "gmail" | "smtp";
  /** Skip cause, for example `disabled`, `incomplete_config` or `missing_email`. */
  reason?: string;
  /** Sanitized transport error when the send failed. */
  error?: string;
  messageId?: string;
};

export type NotificationDeliveryInput = Omit<NotificationDelivery, "id" | "at"> & {
  at?: number;
};

const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_MAX_BYTES = 512 * 1024;

function parseLines(raw: string): NotificationDelivery[] {
  const entries: NotificationDelivery[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as NotificationDelivery;
      if (parsed && typeof parsed.id === "string" && typeof parsed.at === "number") {
        entries.push(parsed);
      }
    } catch {
      // A crash can leave a partial last line; skip it instead of failing.
    }
  }
  return entries;
}

/**
 * Append-only history of sent account emails.
 *
 * The newest record is always the last line, so a read only needs the tail of
 * the file and a crash cannot corrupt earlier entries. The file is bounded in
 * both entries and bytes: a low-volume log that never needs an external store.
 */
export class NotificationDeliveryLog {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private queue: Promise<unknown> = Promise.resolve();
  private directoryReady = false;

  constructor(
    private readonly filePath: string,
    options: { maxEntries?: number; maxBytes?: number } = {},
  ) {
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.maxBytes = Math.max(1_024, options.maxBytes ?? DEFAULT_MAX_BYTES);
  }

  get path(): string {
    return this.filePath;
  }

  /**
   * Record one attempt. Serialized through a queue so concurrent notifications
   * cannot interleave a line, and never rejects: a logging problem must not
   * turn a delivered email into a failed one.
   */
  record(input: NotificationDeliveryInput): Promise<NotificationDelivery | undefined> {
    const entry: NotificationDelivery = {
      ...input,
      id: crypto.randomUUID(),
      at: input.at ?? Date.now(),
    };
    const write = this.queue.then(() => this.append(entry));
    this.queue = write.catch(() => undefined);
    return write.then(
      () => entry,
      () => undefined,
    );
  }

  /** Newest first. `limit` is clamped to the retention window. */
  async list(limit = 50): Promise<NotificationDelivery[]> {
    await this.queue;
    const raw = await this.read();
    const max = Math.max(1, Math.min(Math.floor(limit) || 50, this.maxEntries));
    return parseLines(raw).slice(-max).reverse();
  }

  private async read(): Promise<string> {
    try {
      return await fs.readFile(this.filePath, "utf8");
    } catch {
      return "";
    }
  }

  private async append(entry: NotificationDelivery): Promise<void> {
    await this.ensureDirectory();
    await fs.appendFile(this.filePath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    const info = await fs.stat(this.filePath).catch(() => null);
    if (info && info.size > this.maxBytes) await this.compact();
  }

  private async ensureDirectory(): Promise<void> {
    if (this.directoryReady) return;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    this.directoryReady = true;
  }

  /** Keep the newest `maxEntries` records when the file grows past its budget. */
  private async compact(): Promise<void> {
    const entries = parseLines(await this.read()).slice(-this.maxEntries);
    const temporary = `${this.filePath}.${process.pid}.tmp`;
    await fs.writeFile(
      temporary,
      entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""),
      { mode: 0o600 },
    );
    await fs.rename(temporary, this.filePath);
  }
}
