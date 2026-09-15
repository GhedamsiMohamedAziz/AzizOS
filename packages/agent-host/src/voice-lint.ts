/**
 * Voice lint (phase-1 plan, point 9 / spec §7). Applied to every outbound
 * Slack message before it is sent. Phase 1 policy: on any violation, block
 * and reformulate via a short repass (up to 2 passes; see plan point 12) --
 * that retry loop lives in the host, not here. This module only detects
 * violations.
 */

export interface VoiceViolation {
  rule: string;
  detail: string;
}

const AI_DISCLAIMER_RE = /en tant qu'?ia|as an ai/i;
const HEADING_LINE_RE = /^\s*#/;
const BULLET_LINE_RE = /^\s*[-*]\s+/;
const MAX_BULLETS = 3;
const MAX_WORDS_UNSOLICITED = 120;

export function lintVoice(
  text: string,
  opts: { recipientFirstName?: string; solicited: boolean },
): VoiceViolation[] {
  const violations: VoiceViolation[] = [];
  const lines = text.split('\n');

  if (AI_DISCLAIMER_RE.test(text)) {
    violations.push({
      rule: 'no-ai-disclaimer',
      detail: 'text names itself as an AI ("En tant qu\'IA" / "As an AI")',
    });
  }

  const headingLines = lines.filter((line) => HEADING_LINE_RE.test(line));
  if (headingLines.length > 0) {
    violations.push({
      rule: 'no-markdown-headings',
      detail: `${headingLines.length} line(s) start with '#'`,
    });
  }

  const bulletLines = lines.filter((line) => BULLET_LINE_RE.test(line));
  if (bulletLines.length > MAX_BULLETS) {
    violations.push({
      rule: 'max-bullets',
      detail: `${bulletLines.length} bullet lines (max ${MAX_BULLETS})`,
    });
  }

  const trimmed = text.trim();
  const wordCount = trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;
  if (!opts.solicited && wordCount > MAX_WORDS_UNSOLICITED) {
    violations.push({
      rule: 'max-words-unsolicited',
      detail: `${wordCount} words (max ${MAX_WORDS_UNSOLICITED} for an unsolicited message)`,
    });
  }

  if (
    opts.recipientFirstName !== undefined &&
    opts.recipientFirstName.length > 0 &&
    !text.includes(opts.recipientFirstName)
  ) {
    violations.push({
      rule: 'missing-recipient-first-name',
      detail: `recipient first name "${opts.recipientFirstName}" not found in text`,
    });
  }

  return violations;
}

export function formatViolations(violations: VoiceViolation[]): string {
  if (violations.length === 0) {
    return 'no voice violations';
  }
  return violations.map((v) => `- [${v.rule}] ${v.detail}`).join('\n');
}
