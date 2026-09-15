#!/usr/bin/env node
// Supply-chain gate for third-party skills/agents/plugins.
// Phase 0: verifies stack.lock.json integrity (every pinned entry has a license
// and a scan status, no entry marked "red"). Phase 4 will plug SkillSpector /
// skill-scanner / AgentShield behind the same gate.
import { readFileSync, existsSync } from 'node:fs';

const LOCK = 'stack.lock.json';
if (!existsSync(LOCK)) {
  console.error(`[scan-skills] ${LOCK} missing`);
  process.exit(1);
}

const lock = JSON.parse(readFileSync(LOCK, 'utf8'));
let errors = 0;
for (const entry of lock.dependencies ?? []) {
  if (entry.status === 'planned') continue;
  if (!entry.license) {
    console.error(`[scan-skills] ${entry.name}: missing license`);
    errors++;
  }
  if (!entry.version && !entry.commit) {
    console.error(`[scan-skills] ${entry.name}: not pinned (needs version or commit)`);
    errors++;
  }
  if (!entry.scan || entry.scan === 'red') {
    console.error(`[scan-skills] ${entry.name}: scan status is "${entry.scan ?? 'missing'}"`);
    errors++;
  }
}
// ---------------------------------------------------------------------------
// Phase 4: the curated skill catalogue is under the same gate.
//
// `skills-catalog.json` is the TRUST ROOT of `skill_acquire`: an agent may only
// install what is listed here, and `capabilities.skill_acquisition: 'auto'` is
// permitted only for its entries. A catalogue that grew an unlicensed, unpinned
// or red-scanned entry is therefore a supply-chain regression, and it must fail
// the build rather than be discovered at acquisition time.
//
// `PIN_ON_FIRST_ACQUIRE` is tolerated with a warning, not an error: it is the
// documented state of an entry whose tree has never been reviewed. The host
// refuses to install such an entry automatically (it forces the human approval
// path and journals the commit it resolved), so the risk is bounded — but the
// warning is what makes a human eventually go and pin it.
// ---------------------------------------------------------------------------

const CATALOG = 'skills-catalog.json';
const PIN_MARKER = 'PIN_ON_FIRST_ACQUIRE';
const TREE_HASH_PIN = 'PIN';
const NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

if (!existsSync(CATALOG)) {
  console.error(`[scan-skills] ${CATALOG} missing`);
  process.exit(1);
}

const catalog = JSON.parse(readFileSync(CATALOG, 'utf8'));
const entries = catalog.entries ?? [];
if (!Array.isArray(entries)) {
  console.error(`[scan-skills] ${CATALOG}: "entries" must be an array`);
  process.exit(1);
}

const seen = new Set();
let warnings = 0;
for (const entry of entries) {
  const name = entry?.name ?? '(unnamed)';
  if (typeof entry?.name !== 'string' || !NAME_PATTERN.test(entry.name)) {
    console.error(`[scan-skills] ${CATALOG}: invalid skill name ${JSON.stringify(name)}`);
    errors++;
  }
  if (seen.has(name)) {
    console.error(`[scan-skills] ${CATALOG}: duplicate entry ${name}`);
    errors++;
  }
  seen.add(name);

  if (!entry?.license) {
    console.error(`[scan-skills] ${CATALOG}: ${name} has no license`);
    errors++;
  }
  if (!entry?.repo) {
    console.error(`[scan-skills] ${CATALOG}: ${name} has no repo`);
    errors++;
  }
  if (!entry?.skill_path || entry.skill_path.startsWith('/') || entry.skill_path.includes('..')) {
    console.error(`[scan-skills] ${CATALOG}: ${name} has a missing or traversing skill_path`);
    errors++;
  }
  if (!entry?.scan || entry.scan === 'red') {
    console.error(`[scan-skills] ${CATALOG}: ${name} scan status is "${entry?.scan ?? 'missing'}"`);
    errors++;
  }
  if (!entry?.commit) {
    console.error(`[scan-skills] ${CATALOG}: ${name} is not pinned (no commit)`);
    errors++;
  } else if (entry.commit === PIN_MARKER) {
    console.warn(
      `[scan-skills] WARNING: ${name} is still at ${PIN_MARKER} — review its tree and pin the ` +
        'commit; the host refuses to acquire it without a human approval until then',
    );
    warnings++;
  } else if (entry.repo !== 'local-fixture' && !/^[0-9a-f]{40}$/.test(entry.commit)) {
    console.error(`[scan-skills] ${CATALOG}: ${name} commit is not a full 40-hex sha`);
    errors++;
  }

  // `tree_hash` pins what the host will really INSTALL, not what it will
  // clone: `buildSkillPlugin` copies an allowlisted subset of the source and
  // writes its own manifest, so the tree that reaches `--plugin-dir` is a
  // derived one the commit alone never described. The acquirer verifies it
  // after the build and refuses a mismatch, so a missing field here is a hole
  // in the supply chain, not a cosmetic omission.
  if (typeof entry?.tree_hash !== 'string' || entry.tree_hash === '') {
    console.error(
      `[scan-skills] ${CATALOG}: ${name} has no tree_hash (sha256 of the built plugin tree, ` +
        `or "${TREE_HASH_PIN}" until it has been reviewed at a fixed tree)`,
    );
    errors++;
  } else if (entry.tree_hash === TREE_HASH_PIN) {
    console.warn(
      `[scan-skills] WARNING: ${name} has tree_hash "${TREE_HASH_PIN}" — the built tree is not ` +
        'verified for this entry; review one acquisition and record its sha256',
    );
    warnings++;
  } else if (!SHA256_PATTERN.test(entry.tree_hash)) {
    console.error(`[scan-skills] ${CATALOG}: ${name} tree_hash is not a 64-hex sha256`);
    errors++;
  }
}

if (errors > 0) process.exit(1);
console.log(
  `[scan-skills] OK — ${(lock.dependencies ?? []).length} lock entries and ${entries.length} ` +
    `catalogue entries checked${warnings > 0 ? ` (${warnings} warning(s))` : ''}`,
);
