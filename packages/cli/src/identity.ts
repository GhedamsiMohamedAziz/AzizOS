/**
 * Identity kit generation for `aziz agent create`.
 *
 * Produces the three pieces of a new agent's identity: an age keypair
 * (vault identity, via `AgeFileVault.generateIdentity()`), a real ed25519
 * git signing key (via the system `ssh-keygen`), and an initials avatar.
 */

import { execFile } from 'node:child_process';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';

import { AgeFileVault } from '@aziz/core';

import type { AgentPaths } from './home.js';

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// age identity (vault)
// ---------------------------------------------------------------------------

/** Result of generating a fresh age identity for an agent. */
export interface AgeIdentityResult {
  identity: string;
  recipient: string;
}

/**
 * Generate a fresh age identity, write the secret key to `ageKeyPath` (0600),
 * and return both the identity and its public recipient.
 */
export async function generateAgeIdentity(ageKeyPath: string): Promise<AgeIdentityResult> {
  const { identity, recipient } = await AgeFileVault.generateIdentity();
  await writeFile(ageKeyPath, `${identity}\n`, { mode: 0o600 });
  await chmod(ageKeyPath, 0o600);
  return { identity, recipient };
}

/** Open the age-encrypted secrets vault for an already-created agent. */
export async function loadAgentVault(paths: AgentPaths): Promise<AgeFileVault> {
  const identity = (await readFile(paths.ageKey, 'utf8')).trim();
  return AgeFileVault.create({ filePath: paths.secretsAge, identity });
}

// ---------------------------------------------------------------------------
// git ed25519 key
// ---------------------------------------------------------------------------

/** Thrown when the `ssh-keygen` binary is not available on `PATH`. */
export class SshKeygenNotFoundError extends Error {
  constructor() {
    super(
      "ssh-keygen introuvable sur le PATH ; installez les outils OpenSSH pour générer la clé git de l'agent",
    );
    this.name = 'SshKeygenNotFoundError';
  }
}

/** Result of generating a real ed25519 git key pair. */
export interface GitKeyResult {
  privateKeyPath: string;
  publicKeyPath: string;
  publicKey: string;
}

/** Generate a real ed25519 key pair via `ssh-keygen`, no passphrase, at `privateKeyPath`. */
export async function generateGitEd25519Key(
  privateKeyPath: string,
  comment: string,
): Promise<GitKeyResult> {
  try {
    await execFileAsync('ssh-keygen', [
      '-q',
      '-t',
      'ed25519',
      '-N',
      '',
      '-C',
      comment,
      '-f',
      privateKeyPath,
    ]);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new SshKeygenNotFoundError();
    }
    throw err;
  }
  await chmod(privateKeyPath, 0o600);
  const publicKeyPath = `${privateKeyPath}.pub`;
  const publicKey = (await readFile(publicKeyPath, 'utf8')).trim();
  return { privateKeyPath, publicKeyPath, publicKey };
}

// ---------------------------------------------------------------------------
// avatar (initials SVG, deterministic color)
// ---------------------------------------------------------------------------

/** Extract up to two initials from a display name (e.g. "Leo Bernard" -> "LB"). */
export function initialsFromName(name: string): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0);
  const first = parts[0]?.[0];
  const last = parts.length > 1 ? parts[parts.length - 1]?.[0] : undefined;
  const initials = `${first ?? '?'}${last ?? ''}`;
  return initials.toUpperCase();
}

function hashString(input: string): number {
  let hash = 0;
  for (let i = 0; i < input.length; i += 1) {
    hash = (Math.imul(hash, 31) + input.charCodeAt(i)) >>> 0;
  }
  return hash;
}

/** Deterministic background/foreground colors derived from a name's hash. */
export function colorForName(name: string): { background: string; foreground: string } {
  const hue = hashString(name) % 360;
  return { background: `hsl(${hue}, 55%, 45%)`, foreground: '#ffffff' };
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Render a square initials-avatar SVG for `displayName`. */
export function generateAvatarSvg(displayName: string): string {
  const initials = initialsFromName(displayName);
  const { background, foreground } = colorForName(displayName);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">
  <rect width="256" height="256" rx="32" fill="${background}" />
  <text x="128" y="132" text-anchor="middle" dominant-baseline="middle" font-family="Helvetica, Arial, sans-serif" font-size="104" fill="${foreground}">${escapeXml(initials)}</text>
</svg>
`;
}

/** Write the initials avatar SVG for `displayName` to `avatarPath`. */
export async function writeAvatarSvg(avatarPath: string, displayName: string): Promise<void> {
  await writeFile(avatarPath, generateAvatarSvg(displayName), 'utf8');
}

// ---------------------------------------------------------------------------
// full identity kit
// ---------------------------------------------------------------------------

/** Inputs needed to generate a full identity kit for a new agent. */
export interface CreateIdentityKitOptions {
  name: string;
  firstName: string;
  paths: AgentPaths;
}

/** Output of {@link createIdentityKit}: the pieces callers need to build `agent.yaml`. */
export interface IdentityKitResult {
  ageRecipient: string;
  gitPublicKeyPath: string;
  gitPublicKey: string;
}

/**
 * Generate the full identity kit for a new agent: age vault identity
 * (`identity/age.key`, `identity/age.recipient`), a real ed25519 git key
 * (`identity/git_ed25519{,.pub}`), and an initials avatar (`avatar.svg`).
 */
export async function createIdentityKit(
  options: CreateIdentityKitOptions,
): Promise<IdentityKitResult> {
  const { recipient } = await generateAgeIdentity(options.paths.ageKey);
  await writeFile(options.paths.ageRecipient, `${recipient}\n`, 'utf8');

  const gitKey = await generateGitEd25519Key(options.paths.gitKeyPrivate, `${options.name}@aziz`);

  await writeAvatarSvg(options.paths.avatarSvg, options.firstName);

  return {
    ageRecipient: recipient,
    gitPublicKeyPath: gitKey.publicKeyPath,
    gitPublicKey: gitKey.publicKey,
  };
}
