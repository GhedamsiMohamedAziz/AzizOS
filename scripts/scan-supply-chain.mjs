#!/usr/bin/env node
// Supply-chain gate. `pnpm-lock.yaml` is the technical source of truth: it is
// the only file in this repository that carries an integrity hash for every
// resolved package. `stack.lock.json` is the human REVIEW REGISTRY of the
// direct dependencies (license, role, scan) -- it proves nothing about the
// installed tree on its own, so this script is what ties the two together.
//
// What it enforces (each failure exits 1 and names the package):
//   1. every package resolved in pnpm-lock.yaml carries a sha512 integrity;
//   2. every direct dependency of every workspace package.json is pinned to an
//      exact version (no `^`, no `~`, no range);
//   3. every direct dependency is registered in stack.lock.json at that exact
//      same version, and the registry has no stale entry;
//   4. no installed package carries a preinstall/install/postinstall script
//      unless stack.lock.json lists it in `allowed_install_scripts`;
//   5. every installed package's license is in ALLOWED_LICENSES, or is granted
//      an explicit, justified exception in stack.lock.json `license_exceptions`;
//   6. every package resolved in the lock is either installed on disk or is
//      declared platform-specific (`os`/`cpu`/`libc`) by the lock itself -- an
//      unexplained absence means the checks above ran on a partial tree.
//
// It has no dependency of its own (Node standard library only): a supply-chain
// gate that needed the supply chain to be sound before it could run would be
// worthless. The YAML reader below is a minimal indentation reader, sufficient
// for the shapes pnpm's lockfile v9 emits and nothing more.
//
// Usage:
//   node scripts/scan-supply-chain.mjs            gate + (re)write the report
//   node scripts/scan-supply-chain.mjs --check    gate + fail if report stale
//   node scripts/scan-supply-chain.mjs --root DIR run against another checkout
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

// SPDX identifiers accepted without discussion: permissive, no copyleft
// obligation on a distributed binary, no attribution burden beyond keeping the
// notice. Anything else needs an entry in stack.lock.json `license_exceptions`
// with a written justification -- that is the whole point of the gate.
const ALLOWED_LICENSES = new Set([
  'MIT',
  'MIT-0',
  'ISC',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'Apache-2.0',
  '0BSD',
  'CC0-1.0',
  'Unlicense',
  'Python-2.0',
]);

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA512_INTEGRITY = /^sha512-[A-Za-z0-9+/]+={0,2}$/;
const INSTALL_SCRIPT_HOOKS = ['preinstall', 'install', 'postinstall'];
const REPORT_PATH = 'docs/security/supply-chain-report.md';
const REPORT_DATE_MARKER = 'Généré le ';

// ---------------------------------------------------------------------------
// Minimal YAML reader
// ---------------------------------------------------------------------------

/**
 * Reads the indentation-based subset of YAML that pnpm writes: nested
 * mappings, `- ` sequences of scalars, single-quoted keys and values, and
 * one-line flow mappings (`{integrity: sha512-..., tarball: ...}`). Anything
 * richer (anchors, block scalars, nested flow) is out of scope on purpose --
 * this reader is here to read two files in this repository, not to be a
 * general YAML implementation.
 */
export function parseYaml(text) {
  const root = {};
  // Each frame owns the container being filled and the indent its keys sit at.
  const stack = [{ indent: -1, container: root, key: null, parent: null }];

  for (const rawLine of text.split('\n')) {
    if (rawLine.trim() === '' || rawLine.trimStart().startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const line = rawLine.trim();

    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const top = stack[stack.length - 1];

    if (line.startsWith('- ')) {
      // A sequence under a key that was opened empty: turn the placeholder
      // object into an array the first time an item shows up.
      let container = top.container;
      if (!Array.isArray(container)) {
        container = [];
        if (top.parent) top.parent[top.key] = container;
        top.container = container;
      }
      container.push(parseScalar(line.slice(2).trim()));
      continue;
    }

    const split = splitKey(line);
    if (!split) continue;
    const { key, rest } = split;
    if (rest === '') {
      const child = {};
      top.container[key] = child;
      stack.push({ indent, container: child, key, parent: top.container });
    } else {
      // Scalars and one-line flow mappings are complete on their line: nothing
      // can be nested under them in the shapes pnpm emits.
      top.container[key] = parseValue(rest);
    }
  }
  return root;
}

function splitKey(line) {
  if (line.startsWith("'")) {
    const end = line.indexOf("':");
    if (end === -1) return null;
    return { key: line.slice(1, end), rest: line.slice(end + 2).trim() };
  }
  const colon = line.indexOf(': ');
  if (colon !== -1) return { key: line.slice(0, colon), rest: line.slice(colon + 2).trim() };
  if (line.endsWith(':')) return { key: line.slice(0, -1), rest: '' };
  return null;
}

function parseValue(raw) {
  if (raw.startsWith('{') && raw.endsWith('}')) {
    const map = {};
    const body = raw.slice(1, -1).trim();
    if (body === '') return map;
    for (const part of splitFlowEntries(body)) {
      const split = splitKey(part.trim());
      if (split) map[split.key] = parseScalar(split.rest);
    }
    return map;
  }
  if (raw.startsWith('[') && raw.endsWith(']')) {
    const body = raw.slice(1, -1).trim();
    return body === '' ? [] : splitFlowEntries(body).map((p) => parseScalar(p.trim()));
  }
  return parseScalar(raw);
}

/** Splits `a: 1, b: 2` on commas that are not inside quotes. */
function splitFlowEntries(body) {
  const parts = [];
  let current = '';
  let quote = null;
  for (const ch of body) {
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ',') {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim() !== '') parts.push(current);
  return parts;
}

function parseScalar(raw) {
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) return raw.slice(1, -1);
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) return raw.slice(1, -1);
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return raw;
}

// ---------------------------------------------------------------------------
// Reading the checkout
// ---------------------------------------------------------------------------

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/**
 * Expands the `packages:` globs of pnpm-workspace.yaml. Only the `dir/*` shape
 * this repository uses is supported; a pattern that is not a plain directory
 * or a single `*` suffix is reported rather than silently ignored.
 */
export function workspaceManifestPaths(root, patterns, problems) {
  const found = ['package.json'];
  for (const pattern of patterns) {
    if (pattern.endsWith('/*')) {
      const base = pattern.slice(0, -2);
      const dir = join(root, base);
      if (!existsSync(dir)) continue;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const manifest = `${base}/${entry.name}/package.json`;
        if (existsSync(join(root, manifest))) found.push(manifest);
      }
    } else if (existsSync(join(root, pattern, 'package.json'))) {
      found.push(`${pattern}/package.json`);
    } else {
      problems.push(`pnpm-workspace.yaml: motif "${pattern}" non supporté ou sans package.json`);
    }
  }
  return found.sort();
}

/**
 * Inventories what is actually installed by walking `node_modules/.pnpm`. Each
 * store entry holds exactly one real directory (the package itself); its
 * dependencies are symlinks, which we skip -- so this reads every installed
 * package exactly once, and reads the manifest that would really be loaded at
 * runtime rather than what the lockfile claims about it.
 */
export function readInstalledPackages(root) {
  const store = join(root, 'node_modules', '.pnpm');
  const installed = new Map();
  if (!existsSync(store)) return installed;

  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const path = join(dir, entry.name);
      if (entry.name.startsWith('@')) {
        visit(path);
        continue;
      }
      const manifestPath = join(path, 'package.json');
      if (!existsSync(manifestPath)) continue;
      let manifest;
      try {
        manifest = readJson(manifestPath);
      } catch {
        continue;
      }
      if (typeof manifest.name !== 'string' || typeof manifest.version !== 'string') continue;
      installed.set(`${manifest.name}@${manifest.version}`, manifest);
    }
  };

  for (const entry of readdirSync(store, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || !entry.isDirectory()) continue;
    const nested = join(store, entry.name, 'node_modules');
    if (existsSync(nested) && statSync(nested).isDirectory()) visit(nested);
  }
  return installed;
}

/** npm's `license` field has three historical shapes; normalise all of them. */
export function licenseOf(manifest) {
  const { license, licenses } = manifest;
  if (typeof license === 'string' && license !== '') return license;
  if (license && typeof license === 'object' && typeof license.type === 'string') {
    return license.type;
  }
  if (Array.isArray(licenses) && licenses.length > 0) {
    return licenses.map((entry) => entry?.type ?? 'NOASSERTION').join(' OR ');
  }
  return 'NOASSERTION';
}

/** Splits a lockfile package id (`@scope/name@1.2.3`) into name and version. */
export function splitPackageId(id) {
  const at = id.lastIndexOf('@');
  if (at <= 0) return null;
  return { name: id.slice(0, at), version: id.slice(at + 1) };
}

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

export function scanSupplyChain(root) {
  const errors = [];
  const warnings = [];

  const lockPath = join(root, 'pnpm-lock.yaml');
  const registryPath = join(root, 'stack.lock.json');
  const workspacePath = join(root, 'pnpm-workspace.yaml');
  for (const [label, path] of [
    ['pnpm-lock.yaml', lockPath],
    ['stack.lock.json', registryPath],
    ['pnpm-workspace.yaml', workspacePath],
  ]) {
    if (!existsSync(path)) errors.push(`${label} est absent de ${root}`);
  }
  if (errors.length > 0) return { errors, warnings, stats: null };

  const lock = parseYaml(readFileSync(lockPath, 'utf8'));
  const workspace = parseYaml(readFileSync(workspacePath, 'utf8'));
  const registry = readJson(registryPath);
  const lockPackages = lock.packages ?? {};

  // --- 1. every resolved package carries a sha512 integrity ----------------
  const resolvedIds = Object.keys(lockPackages);
  for (const id of resolvedIds) {
    const integrity = lockPackages[id]?.resolution?.integrity;
    if (typeof integrity !== 'string' || integrity === '') {
      errors.push(`intégrité absente pour ${id} dans pnpm-lock.yaml`);
    } else if (!SHA512_INTEGRITY.test(integrity)) {
      errors.push(`intégrité non sha512 pour ${id} : ${integrity}`);
    }
  }

  // --- 2 & 3. direct dependencies: exact versions, registered --------------
  const registryByName = new Map();
  for (const entry of registry.dependencies ?? []) {
    if (registryByName.has(entry.name)) {
      errors.push(`stack.lock.json : entrée dupliquée pour ${entry.name}`);
    }
    registryByName.set(entry.name, entry);
  }

  const manifests = workspaceManifestPaths(root, workspace.packages ?? [], errors);
  const directDeps = new Map(); // name -> { version, sites: string[] }
  for (const manifestPath of manifests) {
    const manifest = readJson(join(root, manifestPath));
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
        if (typeof spec === 'string' && spec.startsWith('workspace:')) continue;
        if (typeof spec !== 'string' || !EXACT_VERSION.test(spec)) {
          errors.push(
            `${manifestPath} : ${name} est déclaré "${String(spec)}" — une version exacte est ` +
              "exigée (pas de plage ^ ~ * ni d'alias)",
          );
          continue;
        }
        const known = directDeps.get(name);
        if (known && known.version !== spec) {
          errors.push(
            `${name} est déclaré en ${known.version} (${known.sites.join(', ')}) et en ${spec} ` +
              `(${manifestPath}) — une seule version par dépendance directe`,
          );
        }
        if (known) known.sites.push(manifestPath);
        else directDeps.set(name, { version: spec, sites: [manifestPath] });
      }
    }
  }

  for (const [name, { version, sites }] of directDeps) {
    const entry = registryByName.get(name);
    if (!entry) {
      errors.push(
        `${name}@${version} (${sites.join(', ')}) n'a pas d'entrée dans stack.lock.json — toute ` +
          'dépendance directe doit être revue (licence, rôle, scan)',
      );
      continue;
    }
    if (entry.version !== version) {
      errors.push(
        `${name} : stack.lock.json dit ${String(entry.version)}, ${sites.join(', ')} installe ` +
          `${version}`,
      );
    }
    if (entry.status !== 'pinned') {
      errors.push(`${name} : installé mais marqué "${String(entry.status)}" dans stack.lock.json`);
    }
  }
  for (const entry of registry.dependencies ?? []) {
    if (entry.kind !== 'npm' || entry.status !== 'pinned') continue;
    if (!directDeps.has(entry.name)) {
      errors.push(
        `stack.lock.json : ${entry.name} est marqué "pinned" mais n'est une dépendance directe ` +
          "d'aucun package.json du workspace — entrée périmée",
      );
    }
  }

  // --- 3bis. the release-age derogation is mirrored, and it expires --------
  // pnpm reads `minimumReleaseAgeExclude`; a human reads the registry. If the
  // two drift, a package silently loses its quarantine without anyone writing
  // down why, so the gate requires them to be the same set -- and refuses to
  // let the derogation outlive its own expiry date.
  const grandfathered = registry.release_age_grandfathered ?? { packages: [] };
  const excludedByPnpm = new Set(workspace.minimumReleaseAgeExclude ?? []);
  const excludedByRegistry = new Set(grandfathered.packages ?? []);
  for (const name of excludedByPnpm) {
    if (!excludedByRegistry.has(name)) {
      errors.push(
        `${name} est exclu de la fenêtre de quarantaine par pnpm-workspace.yaml sans être ` +
          'enregistré dans stack.lock.json "release_age_grandfathered"',
      );
    }
  }
  for (const name of excludedByRegistry) {
    if (!excludedByPnpm.has(name)) {
      errors.push(
        `${name} est enregistré comme dérogé dans stack.lock.json mais absent de ` +
          'pnpm-workspace.yaml "minimumReleaseAgeExclude" — entrée périmée',
      );
    }
  }
  if (excludedByRegistry.size > 0) {
    if (!grandfathered.expires) {
      errors.push(
        'stack.lock.json "release_age_grandfathered" : dérogation sans date `expires` — une ' +
          'dérogation sans échéance est une dérogation permanente',
      );
    } else if (new Date().toISOString().slice(0, 10) >= grandfathered.expires) {
      errors.push(
        `la dérogation de quarantaine a expiré le ${grandfathered.expires} : vider ` +
          '`minimumReleaseAgeExclude` (pnpm-workspace.yaml) et `release_age_grandfathered` ' +
          '(stack.lock.json), puis relancer `pnpm install --frozen-lockfile`',
      );
    }
  }

  // --- 4 & 5. what is really on disk: install scripts and licenses ---------
  const installed = readInstalledPackages(root);
  const allowedScripts = new Map(
    (registry.allowed_install_scripts ?? []).map((entry) => [
      `${entry.name}@${entry.version}`,
      entry,
    ]),
  );
  const licenseExceptions = new Map(
    (registry.license_exceptions ?? []).map((entry) => [entry.name, entry]),
  );

  // Packages the lock scopes to a platform (`os`/`cpu`/`libc`): which ONES are
  // on disk depends on the machine running this script, so they are checked
  // like any other package but kept OUT of the report's counts -- otherwise
  // the committed report differs between a macOS laptop and the Linux CI
  // runner and the `--check` mode can never be satisfied by both.
  const platformScopedInstalled = new Set();
  for (const [id, meta] of Object.entries(lockPackages)) {
    if (!(meta?.os || meta?.cpu || meta?.libc)) continue;
    const split = splitPackageId(id);
    if (split) platformScopedInstalled.add(`${split.name}@${split.version.replace(/\(.*$/, '')}`);
  }

  // `node_modules/.pnpm` keeps packages from EARLIER locks around (pnpm does
  // not prune the virtual store on every install), so a developer machine
  // may hold, say, both nodemailer 9.0.6 and 9.1.1 while a fresh CI checkout
  // holds only the latter. Only what the CURRENT lock resolves is inspected;
  // the rest is dead weight on disk, not part of the product.
  const lockedIds = new Set();
  for (const id of resolvedIds) {
    const split = splitPackageId(id);
    if (split) lockedIds.add(`${split.name}@${split.version.replace(/\(.*$/, '')}`);
  }
  for (const id of [...installed.keys()]) {
    if (!lockedIds.has(id)) installed.delete(id);
  }

  const licenseCounts = new Map();
  const scriptedPackages = [];
  let inspectedPortable = 0;
  for (const [id, manifest] of installed) {
    const license = licenseOf(manifest);
    if (!platformScopedInstalled.has(id)) {
      inspectedPortable += 1;
      licenseCounts.set(license, (licenseCounts.get(license) ?? 0) + 1);
    }
    if (!ALLOWED_LICENSES.has(license)) {
      const exception = licenseExceptions.get(manifest.name);
      if (!exception) {
        errors.push(
          `${id} : licence "${license}" hors allowlist — ajouter une exception justifiée dans ` +
            'stack.lock.json "license_exceptions", ou retirer le paquet',
        );
      } else if (exception.license !== license) {
        errors.push(
          `${id} : exception de licence enregistrée pour "${String(exception.license)}" mais le ` +
            `paquet déclare "${license}"`,
        );
      } else if (!exception.justification) {
        errors.push(`${id} : exception de licence sans justification dans stack.lock.json`);
      }
    }

    const hooks = INSTALL_SCRIPT_HOOKS.filter((hook) => manifest.scripts?.[hook]);
    if (hooks.length === 0) continue;
    scriptedPackages.push({ id, hooks, license });
    const allowed = allowedScripts.get(id);
    if (!allowed) {
      errors.push(
        `${id} : script d'installation (${hooks.join(', ')}) non listé dans stack.lock.json ` +
          '"allowed_install_scripts"',
      );
    } else if (!allowed.justification) {
      errors.push(`${id} : script d'installation allowlisté sans justification`);
    }
  }
  for (const [id] of allowedScripts) {
    if (!installed.has(id)) {
      warnings.push(
        `stack.lock.json "allowed_install_scripts" : ${id} n'est pas installé sur cette ` +
          'plateforme — entrée conservée, à retirer si le paquet disparaît du lock',
      );
    }
  }

  // --- 6. the disk must explain every package the lock resolved ------------
  const platformScoped = [];
  const unexplainedAbsences = [];
  for (const id of resolvedIds) {
    const split = splitPackageId(id);
    if (!split) {
      errors.push(`identifiant de paquet illisible dans pnpm-lock.yaml : ${id}`);
      continue;
    }
    if (installed.has(`${split.name}@${split.version.replace(/\(.*$/, '')}`)) continue;
    const meta = lockPackages[id];
    if (meta?.os || meta?.cpu || meta?.libc) platformScoped.push(id);
    else unexplainedAbsences.push(id);
  }
  if (unexplainedAbsences.length > 0) {
    errors.push(
      `${unexplainedAbsences.length} paquet(s) du lock ne sont ni installés ni marqués ` +
        `spécifiques à une plateforme — l'arbre installé est incomplet, relancer ` +
        `\`pnpm install --frozen-lockfile\` : ${unexplainedAbsences.slice(0, 5).join(', ')}` +
        (unexplainedAbsences.length > 5 ? ', …' : ''),
    );
  }

  return {
    errors,
    warnings,
    stats: {
      lockPackages: resolvedIds.length,
      installed: inspectedPortable,
      // Counted from the LOCK, not from what this machine happened to install.
      platformScoped: platformScopedInstalled.size,
      manifests: manifests.length,
      directDeps: directDeps.size,
      registryEntries: (registry.dependencies ?? []).length,
      licenseCounts: [...licenseCounts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
      scriptedPackages: scriptedPackages.sort((a, b) => a.id.localeCompare(b.id)),
      licenseExceptions: [...licenseExceptions.values()],
      platformScopedIds: platformScoped.sort(),
      grandfathered: { expires: grandfathered.expires ?? null, count: excludedByRegistry.size },
    },
  };
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

export function renderReport(stats) {
  const lines = [];
  lines.push('# Rapport de chaîne d’approvisionnement');
  lines.push('');
  lines.push(
    '<!-- Fichier GÉNÉRÉ par `node scripts/scan-supply-chain.mjs`. Ne pas éditer à la main : ' +
      'toute modification est écrasée à la prochaine exécution. -->',
  );
  lines.push('');
  lines.push(
    'Source de vérité : `pnpm-lock.yaml` (versions exactes + intégrité sha512). ' +
      '`stack.lock.json` est le registre de revue des dépendances directes.',
  );
  lines.push('');
  lines.push('## Inventaire');
  lines.push('');
  lines.push(`- Paquets résolus dans \`pnpm-lock.yaml\` : **${stats.lockPackages}**`);
  lines.push(
    `- Paquets installés et inspectés, hors binaires de plateforme : **${stats.installed}**`,
  );
  lines.push(
    `- Paquets spécifiques à une plateforme dans le lock (\`os\`/\`cpu\`/\`libc\`, inspectés mais hors comptes) : ` +
      `**${stats.platformScoped}**`,
  );
  lines.push(`- \`package.json\` du workspace analysés : **${stats.manifests}**`);
  lines.push(
    `- Dépendances directes externes (versions exactes) : **${stats.directDeps}**, pour ` +
      `**${stats.registryEntries}** entrées de registre`,
  );
  lines.push('');
  lines.push('## Licences des paquets installés');
  lines.push('');
  lines.push('| Licence | Paquets |');
  lines.push('| --- | --- |');
  for (const [license, count] of stats.licenseCounts) {
    lines.push(`| \`${license}\` | ${count} |`);
  }
  lines.push('');
  if (stats.licenseExceptions.length === 0) {
    lines.push('Aucune exception de licence enregistrée.');
  } else {
    lines.push('### Exceptions accordées (`stack.lock.json` → `license_exceptions`)');
    lines.push('');
    lines.push('| Paquet | Licence | Justification |');
    lines.push('| --- | --- | --- |');
    for (const entry of stats.licenseExceptions) {
      lines.push(`| \`${entry.name}\` | \`${entry.license}\` | ${entry.justification} |`);
    }
  }
  lines.push('');
  lines.push("## Paquets porteurs d'un script d'installation");
  lines.push('');
  if (stats.scriptedPackages.length === 0) {
    lines.push('Aucun.');
  } else {
    lines.push('| Paquet | Hooks |');
    lines.push('| --- | --- |');
    for (const entry of stats.scriptedPackages) {
      lines.push(`| \`${entry.id}\` | ${entry.hooks.join(', ')} |`);
    }
    lines.push('');
    lines.push(
      "Aucun de ces scripts ne s'exécute : `.npmrc` pose `ignore-scripts=true` et " +
        '`pnpm-workspace.yaml` pose `onlyBuiltDependencies: []`. Ils sont listés ici parce ' +
        "qu'ils existent dans l'arbre, pas parce qu'ils tournent.",
    );
  }
  lines.push('');
  lines.push('## Fenêtre de quarantaine');
  lines.push('');
  lines.push(
    '`pnpm-workspace.yaml` pose `minimumReleaseAge: 10080` (7 jours) : aucune version publiée ' +
      "depuis moins d'une semaine n'est acceptée, ni à la résolution ni à la revérification du " +
      'lock existant.',
  );
  lines.push('');
  if (stats.grandfathered.count === 0) {
    lines.push('Aucune dérogation en cours.');
  } else {
    lines.push(
      `**${stats.grandfathered.count}** versions épinglées avant la pose de la fenêtre en sont ` +
        `dérogées jusqu'au **${stats.grandfathered.expires}** ` +
        '(`stack.lock.json` → `release_age_grandfathered`, miroir de ' +
        '`minimumReleaseAgeExclude`). Passé cette date, la porte échoue tant que les deux listes ' +
        'ne sont pas vidées.',
    );
  }
  lines.push('');
  lines.push('## Limites connues');
  lines.push('');
  lines.push(
    `- Les **${stats.platformScoped}** paquets binaires destinés à une autre plateforme ne sont ` +
      'pas installés ici : leur licence est vérifiée sur la machine qui les installe, pas sur ' +
      'celle-ci. Leurs familles ont une exception de licence enregistrée lorsque nécessaire.',
  );
  lines.push(
    "- La revue **humaine** des dépendances transitives n'est pas automatisée : ce rapport dit " +
      'ce qui est installé, sous quelle licence, et ce qui pourrait s’exécuter — pas si le code ' +
      'est digne de confiance.',
  );
  lines.push(
    '- Les CVE ne sont pas couvertes ici (`pnpm audit`, lot séparé, voir `docs/security/threat-model.md`).',
  );
  lines.push('');
  return lines.join('\n');
}

/**
 * The comparable content of a report: everything but its generation date, and
 * with runs of blank lines collapsed so that removing the date line does not
 * itself register as a difference. Comparing bodies rather than whole files is
 * what keeps a `--check` run from failing, and a plain run from dirtying the
 * tree, merely because a day went by.
 */
function reportBody(text) {
  return text
    .split('\n')
    .filter((line) => !line.startsWith(REPORT_DATE_MARKER))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function stampReport(body, date) {
  const lines = body.split('\n');
  // Right after the H1 and its blank line.
  lines.splice(2, 0, `${REPORT_DATE_MARKER}${date}.`, '');
  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function main(argv) {
  const rootIndex = argv.indexOf('--root');
  const root = resolve(rootIndex === -1 ? process.cwd() : argv[rootIndex + 1]);
  const checkOnly = argv.includes('--check');

  const { errors, warnings, stats } = scanSupplyChain(root);
  for (const warning of warnings) console.warn(`[scan-supply-chain] AVERTISSEMENT : ${warning}`);
  for (const error of errors) console.error(`[scan-supply-chain] ${error}`);

  if (stats) {
    const reportPath = join(root, REPORT_PATH);
    const fresh = renderReport(stats);
    const existing = existsSync(reportPath) ? readFileSync(reportPath, 'utf8') : null;
    const unchanged = existing !== null && reportBody(existing) === reportBody(fresh);
    if (checkOnly) {
      if (!unchanged) {
        // Name the first divergences: a mismatch on a machine one cannot log
        // into (the CI runner) is otherwise a guessing game.
        const a = reportBody(existing ?? '').split('\n');
        const b = reportBody(fresh).split('\n');
        const shown = [];
        for (let i = 0; i < Math.max(a.length, b.length) && shown.length < 12; i += 1) {
          if (a[i] !== b[i])
            shown.push(
              `  ligne ${String(i + 1)} :\n    commis  : ${a[i] ?? '∅'}\n    calculé : ${b[i] ?? '∅'}`,
            );
        }
        console.error(`[scan-supply-chain] divergences du rapport :\n${shown.join('\n')}`);
        errors.push(
          `${REPORT_PATH} n'est plus à jour — régénérer avec ` +
            '`node scripts/scan-supply-chain.mjs` et committer le résultat',
        );
        console.error(`[scan-supply-chain] ${errors[errors.length - 1]}`);
      }
    } else if (!unchanged) {
      // Keep the existing date when only the date would change: the report is
      // committed, and a `verify` run must not dirty the tree just by running.
      const date = new Date().toISOString().slice(0, 10);
      writeFileSync(reportPath, stampReport(fresh, date), 'utf8');
      console.log(`[scan-supply-chain] ${REPORT_PATH} régénéré`);
    }
  }

  if (errors.length > 0) {
    console.error(`[scan-supply-chain] ÉCHEC — ${errors.length} violation(s)`);
    return 1;
  }
  console.log(
    `[scan-supply-chain] OK — ${stats.lockPackages} paquets dans le lock (intégrité sha512 ` +
      `complète), ${stats.installed} installés inspectés, ${stats.directDeps} dépendances ` +
      `directes épinglées et enregistrées, ${stats.scriptedPackages.length} script(s) ` +
      `d'installation allowlisté(s)`,
  );
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exit(main(process.argv.slice(2)));
}
