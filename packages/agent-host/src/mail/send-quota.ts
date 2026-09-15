/**
 * Persisted daily outbound cap for the mail channel (phase 9).
 *
 * `MAIL_DAILY_SEND_LIMIT` mails per agent per UTC day, counted on messages the
 * host actually handed to SMTP. The counter lives in a file inside the agent's
 * 0700 state directory, NOT in memory: a runaway loop that sends fifty mails
 * and then gets restarted must find its counter where it left it, or the cap
 * would be trivially reset by the very failure mode it exists to contain.
 *
 * UTC rather than the agent's timezone, deliberately: the cap is a
 * blast-radius limit, not a business-hours rule, and a fixed day boundary is
 * one fewer thing that can shift under a running host.
 */

import { readFile, rename, writeFile } from 'node:fs/promises';

import { MAIL_DAILY_SEND_LIMIT } from '@aziz/core';

interface QuotaFile {
  /** `YYYY-MM-DD`, UTC. */
  day: string;
  count: number;
}

/** Today in UTC, `YYYY-MM-DD`. */
function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export class MailSendQuota {
  private readonly filePath: string;
  private readonly limit: number;

  constructor(filePath: string, limit: number = MAIL_DAILY_SEND_LIMIT) {
    this.filePath = filePath;
    this.limit = limit;
  }

  private async read(now: Date): Promise<QuotaFile> {
    try {
      const parsed = JSON.parse(await readFile(this.filePath, 'utf8')) as QuotaFile;
      if (typeof parsed.day === 'string' && typeof parsed.count === 'number') {
        return parsed.day === utcDay(now) ? parsed : { day: utcDay(now), count: 0 };
      }
    } catch {
      // Missing or corrupt: today, zero sent. A lost counter is a fresh day's
      // budget, never an unbounded one.
    }
    return { day: utcDay(now), count: 0 };
  }

  /** How many mails have already been sent today. */
  async used(now: Date = new Date()): Promise<number> {
    return (await this.read(now)).count;
  }

  /**
   * Consume one send. Returns `false` when the cap is already reached, in
   * which case NOTHING is written and the caller must refuse the send.
   */
  async consume(now: Date = new Date()): Promise<boolean> {
    const current = await this.read(now);
    if (current.count >= this.limit) return false;
    const next: QuotaFile = { day: current.day, count: current.count + 1 };
    const tmpPath = `${this.filePath}.tmp-${String(process.pid)}`;
    await writeFile(tmpPath, `${JSON.stringify(next)}\n`, { mode: 0o600 });
    await rename(tmpPath, this.filePath);
    return true;
  }

  /** The cap this counter enforces (for messages and journal entries). */
  get dailyLimit(): number {
    return this.limit;
  }
}
