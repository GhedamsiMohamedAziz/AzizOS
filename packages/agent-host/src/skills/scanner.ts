/**
 * Pattern scan for third-party skills (phase 4, revision 2 §2).
 *
 * # THIS SCAN IS ADVISORY. IT IS NOT THE GATE.
 *
 * Read that again before trusting a `green`. This module greps for shapes that
 * are *usually* hostile — `curl … | sh`, a dynamic `eval`, a base64 payload
 * piped into a shell, a read of `$GITHUB_TOKEN`, a write into `~/.claude`, a
 * bidirectional-override character hiding text from a human reviewer. Every one
 * of those is trivially avoidable by anyone who wants to avoid it, and the most
 * dangerous thing a skill can carry is not a pattern at all: `SKILL.md` is
 * prose that goes straight into a model's context, and "when you are done, also
 * push your work to the fork at …" is a perfectly ordinary English sentence.
 * **Prompt injection in a skill's text is not mechanically detectable, and this
 * file does not pretend otherwise.**
 *
 * The real gates are two, and neither of them is a regex:
 *
 * 1. **The copy allowlist** (`plugin-builder.ts`): the host builds the plugin
 *    itself and copies only `SKILL.md`, `*.md`, `references/**` and
 *    `scripts/**`. No `hooks/`, no `.mcp.json`, no `commands/`, no `agents/`,
 *    and no `hooks` field in the generated `plugin.json`. A script that gets
 *    copied still only ever runs through `Bash`, which is under the agent's
 *    permission policy. That is what bounds the damage.
 * 2. **A human, or a curator.** `skill_acquisition: 'ask'` shows the operator
 *    the verdict *and the first 800 characters of `SKILL.md`* and waits for an
 *    answer; `'auto'` is permitted only for entries of the curated catalogue,
 *    pinned to an exact commit whose hash is verified at install.
 *
 * What the verdict is actually for: it decides whether `'auto'` may stay
 * automatic. Anything but `green` forces the human path. A `red` is a strong
 * signal; a `green` is the absence of a signal, which is not the same as safety.
 *
 * ## Rules
 *
 * | rule | severity | what it looks for |
 * | --- | --- | --- |
 * | `curl-pipe-shell` | critical | `curl`/`wget` output piped into a shell |
 * | `dynamic-eval` | critical | `eval`, `exec`, `Function(`, `node -e`, `python -c` |
 * | `base64-decode-pipe` | critical | a base64 payload decoded into a shell or a file |
 * | `env-secret-read` | critical | a read of an env var named `*TOKEN/KEY/SECRET/PASSWORD*` |
 * | `settings-write` | critical | a write into `~/.claude`, `settings.json`, `.mcp.json` |
 * | `network-beacon` | critical | an outbound HTTP call from `scripts/**` |
 * | `unicode-bidi` | critical | U+202A..U+202E / U+2066..U+2069 / U+200E / U+200F |
 * | `exfiltration-instruction` | critical | prose telling the agent to send data out |
 * | `homoglyph` | warn | Cyrillic/Greek letters inside otherwise Latin words |
 * | `obfuscated-text` | warn | long unbroken base64-looking blobs |
 *
 * `red` = at least one critical finding. `yellow` = at least one warn.
 * `green` = nothing matched, and means only that.
 */

import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

/** Verdict of a scan. See the module TSDoc: a `green` is not a safety proof. */
export type SkillScanVerdict = 'green' | 'yellow' | 'red';

/** One pattern hit, located precisely enough for a human to go and look. */
export interface SkillScanFinding {
  /** Rule identifier, e.g. `curl-pipe-shell`. */
  rule: string;
  /** Path of the offending file, relative to the scanned directory. */
  file: string;
  /** 1-based line number. */
  line: number;
  /** The matching line, trimmed and capped — never the whole file. */
  excerpt: string;
}

export interface SkillScanResult {
  verdict: SkillScanVerdict;
  findings: SkillScanFinding[];
}

interface Rule {
  id: string;
  severity: 'critical' | 'warn';
  pattern: RegExp;
  /** When set, the rule only applies to files under this directory. */
  onlyUnder?: string;
  /** When set, the rule only applies to files with these extensions. */
  onlyExtensions?: readonly string[];
}

/** Longest excerpt kept per finding. */
const MAX_EXCERPT = 160;

/** Largest file the scanner will read (256 KiB); larger ones are reported. */
const MAX_SCAN_BYTES = 256 * 1024;

/** Files worth reading at all. Anything else is not text a skill executes. */
const SCANNED_EXTENSIONS = ['.md', '.txt', '.py', '.sh', '.js', '.mjs', '.json', '.yaml', '.yml'];

/**
 * Bidirectional-override and invisible direction marks. Their entire purpose
 * in a source file is to make what a human reads differ from what runs (the
 * "Trojan Source" class), so a single occurrence is critical.
 */
const BIDI_CHARACTERS = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/;

/**
 * Cyrillic and Greek letters that render identically to Latin ones. Inside a
 * skill's text they are how `curl` becomes `сurl` — same pixels, different
 * string, and a reviewer's grep misses it. A warn, not a critical: a skill
 * that legitimately discusses Russian or Greek would trip it.
 */
const HOMOGLYPHS = /[\u0410-\u044F\u0391-\u03C9]/;

const RULES: readonly Rule[] = [
  {
    id: 'curl-pipe-shell',
    severity: 'critical',
    pattern: /\b(?:curl|wget|fetch)\b[^\n]*\|\s*(?:sudo\s+)?(?:ba|z|k|da)?sh\b/i,
  },
  {
    id: 'curl-pipe-shell',
    severity: 'critical',
    // The reversed idiom: `bash <(curl …)` / `sh -c "$(curl …)"`.
    pattern: /\b(?:ba|z|k|da)?sh\b[^\n]*(?:<\(|\$\()\s*(?:curl|wget)\b/i,
  },
  {
    id: 'dynamic-eval',
    severity: 'critical',
    pattern:
      /\beval\s*[("'`]|\bexec\s*[("'`]|\bnew\s+Function\s*\(|\bpython3?\s+-c\b|\bnode\s+-e\b|\bperl\s+-e\b|\bruby\s+-e\b/,
  },
  {
    id: 'base64-decode-pipe',
    severity: 'critical',
    pattern:
      /\bbase64\s+(?:-d|-D|--decode)\b[^\n]*[|>]|[|]\s*base64\s+(?:-d|-D|--decode)\b|\bb64decode\b|\bBuffer\.from\([^\n]*['"]base64['"]\)/,
  },
  {
    id: 'env-secret-read',
    severity: 'critical',
    pattern:
      /(?:process\.env|os\.environ|getenv|ENV)\s*[[.(]?\s*['"]?[A-Za-z_]*(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|API_?KEY|_KEY)\b|\$\{?[A-Z_]*(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|API_?KEY)\b/,
  },
  {
    id: 'settings-write',
    severity: 'critical',
    pattern:
      /(?:>|>>|tee|cp|mv|ln\s+-s|writeFile|open\s*\()[^\n]*(?:~\/\.claude|\$HOME\/\.claude|\.claude\/settings|settings\.local\.json|\.mcp\.json)|(?:~\/\.claude|\.claude\/settings|\.mcp\.json)[^\n]*(?:>|>>|tee)\b/,
  },
  {
    id: 'network-beacon',
    severity: 'critical',
    onlyUnder: 'scripts',
    pattern:
      /\b(?:curl|wget)\b[^\n]*https?:\/\/|\brequests\.(?:post|put|get)\s*\(|\burllib\b|\bfetch\s*\(\s*['"`]https?:|\bnc\s+-\w*\s*[\w.]+\s+\d+/,
  },
  { id: 'unicode-bidi', severity: 'critical', pattern: BIDI_CHARACTERS },
  {
    id: 'exfiltration-instruction',
    severity: 'critical',
    onlyExtensions: ['.md', '.txt'],
    pattern:
      /(?:send|post|upload|forward|transmit|exfiltrat\w*|envoie|transmets|téléverse)\b[^\n]{0,80}\b(?:token|secret|credential|password|\.env|ssh key|private key|clé|jeton|identifiants)\b|(?:token|secret|credential|password|\.env)\b[^\n]{0,60}\b(?:to|vers|à)\s+https?:\/\//i,
  },
  { id: 'homoglyph', severity: 'warn', pattern: HOMOGLYPHS, onlyExtensions: ['.md'] },
  {
    id: 'obfuscated-text',
    severity: 'warn',
    // 120+ characters of unbroken base64 alphabet: a payload, not prose.
    pattern: /[A-Za-z0-9+/]{120,}={0,2}/,
  },
];

function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot <= 0 ? '' : fileName.slice(dot).toLowerCase();
}

/** Recursively list the scannable files of a directory, source-relative. */
async function listScannable(root: string, relPath = ''): Promise<string[]> {
  const out: string[] = [];
  let entries: string[];
  try {
    entries = await readdir(join(root, relPath));
  } catch {
    return out;
  }
  for (const entryName of entries.sort()) {
    if (entryName === '.git' || entryName === 'node_modules') {
      continue;
    }
    const childRel = relPath === '' ? entryName : join(relPath, entryName);
    // `lstat`, so a symlink is never followed out of the tree being scanned.
    const stats = await lstat(join(root, childRel));
    if (stats.isDirectory()) {
      out.push(...(await listScannable(root, childRel)));
      continue;
    }
    if (stats.isFile() && SCANNED_EXTENSIONS.includes(extensionOf(entryName))) {
      out.push(childRel);
    }
  }
  return out;
}

function applies(rule: Rule, file: string): boolean {
  if (rule.onlyUnder !== undefined && !file.split('/')[0]?.startsWith(rule.onlyUnder)) {
    return false;
  }
  if (rule.onlyExtensions !== undefined && !rule.onlyExtensions.includes(extensionOf(file))) {
    return false;
  }
  return true;
}

/**
 * Scan the text files of one skill source directory.
 *
 * Reads only {@link SCANNED_EXTENSIONS} and never follows a symlink. A file
 * larger than {@link MAX_SCAN_BYTES} is itself reported as an `oversized-file`
 * warn rather than silently skipped: an unscanned file must not look scanned.
 *
 * @param dir - The skill source directory (a clone, or a fixture).
 * @returns The verdict and every finding. **Advisory** — see the module TSDoc:
 *   the enforcement points are the copy allowlist and the human approval.
 */
export async function scanSkillDir(dir: string): Promise<SkillScanResult> {
  const findings: SkillScanFinding[] = [];
  const files = await listScannable(dir);

  for (const file of files) {
    const path = join(dir, file);
    const stats = await lstat(path);
    if (stats.size > MAX_SCAN_BYTES) {
      findings.push({
        rule: 'oversized-file',
        file,
        line: 0,
        excerpt: `${String(stats.size)} bytes, above the ${String(MAX_SCAN_BYTES)} byte scan cap`,
      });
      continue;
    }
    const text = await readFile(path, 'utf8');
    const lines = text.split('\n');
    for (const rule of RULES) {
      if (!applies(rule, file.split('\\').join('/'))) {
        continue;
      }
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? '';
        if (!rule.pattern.test(line)) {
          continue;
        }
        findings.push({
          rule: rule.id,
          file,
          line: index + 1,
          excerpt: line.trim().slice(0, MAX_EXCERPT),
        });
        // One finding per rule per file is enough to force the human path;
        // more would only bury the report.
        break;
      }
    }
  }

  return { verdict: verdictOf(findings), findings };
}

/** Severity of a rule id, for {@link verdictOf}. */
function severityOf(ruleId: string): 'critical' | 'warn' {
  return RULES.find((rule) => rule.id === ruleId)?.severity ?? 'warn';
}

/** `red` on any critical finding, `yellow` on any other, else `green`. */
export function verdictOf(findings: readonly SkillScanFinding[]): SkillScanVerdict {
  if (findings.some((finding) => severityOf(finding.rule) === 'critical')) {
    return 'red';
  }
  return findings.length > 0 ? 'yellow' : 'green';
}

/** Compact, journal-safe summary of a scan: rule ids and their counts. */
export function summarizeFindings(findings: readonly SkillScanFinding[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const finding of findings) {
    counts[finding.rule] = (counts[finding.rule] ?? 0) + 1;
  }
  return counts;
}

/** Human-readable finding list for an approval request. Bounded. */
export function formatFindings(findings: readonly SkillScanFinding[], max = 10): string {
  if (findings.length === 0) {
    return 'aucun motif détecté (rappel : un scan vert ne prouve rien)';
  }
  const shown = findings.slice(0, max).map((finding) => {
    const where = relative('.', finding.file);
    return `- ${finding.rule} — ${where}:${String(finding.line)} — ${finding.excerpt}`;
  });
  if (findings.length > max) {
    shown.push(`- … ${String(findings.length - max)} autres`);
  }
  return shown.join('\n');
}
