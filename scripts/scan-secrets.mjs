#!/usr/bin/env node
// Secret scan: use gitleaks when available, otherwise a regex fallback.
// Exit non-zero on any finding.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// Hygiene gate, independent of gitleaks: a literal NUL byte in a source file
// makes grep & friends treat it as binary (it happened three times, always an
// executor writing a real 0x00 instead of the \u0000 escape in a map-key
// template). Always enforced, cheap, and impossible to smuggle past.
{
  const textExt = /\.(ts|js|mjs|cjs|json|md|ya?ml|sh|toml|css|html|svg)$/;
  const tracked = execFileSync('git', ['ls-files'], { encoding: 'utf8' })
    .split('\n')
    .filter((f) => textExt.test(f));
  let nulFindings = 0;
  for (const file of tracked) {
    let buf;
    try {
      buf = readFileSync(file);
    } catch {
      continue;
    }
    if (buf.includes(0)) {
      console.error(`[scan-secrets] literal NUL byte in ${file} — use the \\u0000 escape instead`);
      nulFindings++;
    }
  }
  if (nulFindings > 0) process.exit(1);
}

const gitleaks = spawnSync('gitleaks', ['version'], { stdio: 'ignore' });
if (!gitleaks.error) {
  // `dir` scans the working tree (git history alone misses uncommitted files).
  const dirScan = spawnSync(
    'gitleaks',
    ['dir', '.', '--no-banner', '-v', '--config', '.gitleaks.toml'],
    { stdio: 'inherit' },
  );
  if (dirScan.status !== 0) process.exit(dirScan.status ?? 1);
  const gitScan = spawnSync(
    'gitleaks',
    ['detect', '--source', '.', '--no-banner', '--config', '.gitleaks.toml'],
    {
      stdio: 'inherit',
    },
  );
  process.exit(gitScan.status ?? 1);
}

if (process.env.CI) {
  console.error(
    '[scan-secrets] gitleaks is required in CI — refusing to fall back to the regex scan',
  );
  process.exit(1);
}
console.warn(
  '[scan-secrets] gitleaks not installed — falling back to regex scan (install gitleaks for full coverage)',
);

const patterns = [
  /xox[baprs]-[0-9A-Za-z-]{10,}/, // Slack tokens
  /sk-ant-[0-9A-Za-z_-]{20,}/, // Anthropic keys
  /ghp_[0-9A-Za-z]{36}/, // GitHub PAT
  /github_pat_[0-9A-Za-z_]{22,}/,
  /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /AKIA[0-9A-Z]{16}/, // AWS
  /AGE-SECRET-KEY-1[0-9A-Z]{58}/,
];

const files = execFileSync('git', ['ls-files'], { encoding: 'utf8' }).split('\n').filter(Boolean);
let findings = 0;
for (const file of files) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  for (const re of patterns) {
    if (re.test(text)) {
      console.error(`[scan-secrets] potential secret in ${file} (pattern ${re})`);
      findings++;
    }
  }
}
if (findings > 0) process.exit(1);
console.log(`[scan-secrets] OK — ${files.length} files scanned, no findings`);
