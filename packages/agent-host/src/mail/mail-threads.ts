/**
 * Message-ID -> thread router for the mail channel (phase 9).
 *
 * Mail has no `thread_ts`. What it has is `In-Reply-To`: a reply carries the
 * `Message-ID` of the message it answers. So a conversation is a chain, and
 * the host turns it into ONE thread — and therefore one Claude session — by
 * remembering which thread each `Message-ID` belongs to, for the mails it
 * received AND for the ones it sent (a human's reply names OUR id, not the
 * original one; without recording our own sent ids, every second round trip
 * would start a fresh session with no memory of the exchange).
 *
 * Persisted as a small JSON file inside the agent's 0700 state directory
 * rather than in the inbox database, for one reason: this map must survive a
 * restart, but losing it must cost nothing worse than a new thread. It is
 * bounded to {@link MAX_ENTRIES} by dropping the oldest entries, which is the
 * same trade the Slack port makes with its in-process dedupe window.
 */

import { readFile, rename, writeFile } from 'node:fs/promises';

/** Entries kept before the oldest are dropped. */
const MAX_ENTRIES = 2000;

interface ThreadFile {
  /** `Message-ID` -> thread id, in insertion order. */
  threads: Record<string, string>;
}

export class MailThreadStore {
  private readonly filePath: string;
  private map = new Map<string, string>();
  private loaded = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  /** Read the file once. A missing or corrupt file is an EMPTY map, never an error. */
  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const parsed = JSON.parse(await readFile(this.filePath, 'utf8')) as ThreadFile;
      if (typeof parsed.threads === 'object' && parsed.threads !== null) {
        for (const [key, value] of Object.entries(parsed.threads)) {
          if (typeof value === 'string') this.map.set(key, value);
        }
      }
    } catch {
      // No file yet, or an unreadable one: every conversation simply starts
      // a new thread, which is the documented degradation.
    }
  }

  /**
   * The thread `messageId` belongs to, or `undefined` when it is unknown —
   * which the caller reads as "this mail is the root of a new thread".
   */
  async threadOf(messageId: string | undefined): Promise<string | undefined> {
    if (messageId === undefined) return undefined;
    await this.load();
    return this.map.get(messageId);
  }

  /** Record that `messageId` (inbound or one we sent) belongs to `threadId`. */
  async bind(messageId: string, threadId: string): Promise<void> {
    await this.load();
    this.map.set(messageId, threadId);
    while (this.map.size > MAX_ENTRIES) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
    await this.flush();
  }

  /** Atomic tmp+rename write, 0600, serialized so two binds cannot interleave. */
  private flush(): Promise<void> {
    const snapshot: ThreadFile = { threads: Object.fromEntries(this.map) };
    const write = async (): Promise<void> => {
      const tmpPath = `${this.filePath}.tmp-${String(process.pid)}`;
      await writeFile(tmpPath, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
      await rename(tmpPath, this.filePath);
    };
    const result = this.writeChain.then(write, write);
    this.writeChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
