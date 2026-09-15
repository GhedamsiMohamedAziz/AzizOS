/**
 * The mail channel's pure rules: who is heard, who may be written to without
 * asking, and where a provider is dialled.
 *
 * Every one of these is a security decision made on untrusted input (a `From:`
 * header anybody can write), so they are exercised directly rather than only
 * through the adapter that calls them.
 */

import { describe, expect, it } from 'vitest';

import {
  addressDomain,
  MAIL_PROVIDER_PRESETS,
  mailAuthRefusal,
  mailSendNeedsApproval,
  matchesAddressList,
  normalizeAddress,
  parseAuthenticationResults,
  resolveMailEndpoints,
  resolveRequireAuthResults,
} from './mail.js';
import { parseAgentConfig, withMailAccount, withoutMail, type AgentMailConfig } from './schema.js';

const BASE_YAML = `version: 2
name: leo
role: engineer
tier: standard
identity:
  first_name: Leo
  handle: leo
  display_name: Leo Martin
  title: Ingenieur
  bio: "Agent IA"
  email: leo@example.com
  timezone: Europe/Paris
  language: fr
  git:
    name: Leo Martin
persona: "Direct."
packs: { method: [], roles: [], quality: [], humanize: [], local: [] }
accounts: {}
mcp: {}
workspace:
  repos: []
  volume: leo-workspace
slack:
  channels: []
  allow_users: []
  listen: []
  peer_agents: []
  peer_exchange_limit: 6
autonomy:
  level: guarded
  ask_only_for: []
  self_assign: []
  presence:
    active_hours: "09:00-18:00"
    max_proactive_per_hour: 3
    status_emoji: ":robot_face:"
policy:
  auto: []
  ask: []
  deny: []
  ask_timeout: 30m
  ask_timeouts: []
capabilities:
  thinking: adaptive
  browser: false
  code_exec: true
  perception: []
  subagents: off
  workflows: off
  skill_acquisition: off
  account_request: off
  self_improvement: off
memory:
  backend: builtin-sqlite
  scopes: []
  nightly_retro: "0 2 * * *"
playbooks: []
rhythm:
  heartbeat: 5m
  schedule: []
  watch: []
limits:
  max_concurrent_sessions: 1
  max_turns_per_task: 4
  budget_usd:
    per_task: 1
    per_day: 5
    per_month: 50
`;

function mailConfig(overrides: Partial<AgentMailConfig> = {}): AgentMailConfig {
  return {
    provider: 'gmail',
    address: 'leo@gmail.com',
    allow_senders: [],
    poll_interval: '2m',
    folder_processed: 'AZIZ/traité',
    folder_ignored: 'AZIZ/ignoré',
    send_policy: 'ask',
    auto_send_domains: [],
    ...overrides,
  };
}

describe('address normalization', () => {
  it('extracts the bare address from a display-name header, lower-cased', () => {
    expect(normalizeAddress('Léo Martin <Leo.Martin@Example.COM>')).toBe('leo.martin@example.com');
    expect(normalizeAddress('  leo@example.com ')).toBe('leo@example.com');
    expect(addressDomain('Léo <leo@Example.com>')).toBe('example.com');
  });

  it('yields the empty string for anything that is not an address', () => {
    // Every caller reads `''` as "matches nothing": a header this malformed
    // must never accidentally satisfy an allow-list entry.
    expect(normalizeAddress('pas une adresse')).toBe('');
    expect(normalizeAddress('')).toBe('');
    expect(addressDomain('n importe quoi')).toBe('');
  });
});

describe('allow_senders matching', () => {
  it('matches a full address and a whole domain', () => {
    const list = ['patron@societe.fr', '@equipe.example'];
    expect(matchesAddressList('Le Patron <Patron@Societe.FR>', list)).toBe(true);
    expect(matchesAddressList('quelquun@equipe.example', list)).toBe(true);
    expect(matchesAddressList('autre@societe.fr', list)).toBe(false);
    expect(matchesAddressList('faux@sous.equipe.example', list)).toBe(false);
  });

  it('matches nobody when the list is empty (fail-closed)', () => {
    expect(matchesAddressList('patron@societe.fr', [])).toBe(false);
  });

  it('matches nobody on an unparseable sender', () => {
    expect(matchesAddressList('<<>>', ['@societe.fr'])).toBe(false);
  });
});

describe('send policy', () => {
  it('asks for every recipient under the default policy', () => {
    const mail = mailConfig({ auto_send_domains: ['client.fr'] });
    expect(mailSendNeedsApproval(mail, 'contact@client.fr')).toBe(true);
  });

  it('skips the approval only for a listed domain under `auto`', () => {
    const mail = mailConfig({ send_policy: 'auto', auto_send_domains: ['client.fr', '@ops.test'] });
    expect(mailSendNeedsApproval(mail, 'contact@client.fr')).toBe(false);
    expect(mailSendNeedsApproval(mail, 'alerte@ops.test')).toBe(false);
    // Outside the list, `auto` falls back to `ask` — this is the case that
    // keeps "auto" from meaning "may mail the whole internet".
    expect(mailSendNeedsApproval(mail, 'inconnu@ailleurs.com')).toBe(true);
    expect(mailSendNeedsApproval(mail, 'pas-une-adresse')).toBe(true);
  });

  it('asks under `auto` with an empty domain list', () => {
    expect(mailSendNeedsApproval(mailConfig({ send_policy: 'auto' }), 'a@b.c')).toBe(true);
  });
});

describe('endpoints', () => {
  it('falls back to the provider preset', () => {
    expect(resolveMailEndpoints(mailConfig())).toEqual(MAIL_PROVIDER_PRESETS.gmail);
    expect(resolveMailEndpoints(mailConfig({ provider: 'yahoo' }))).toEqual(
      MAIL_PROVIDER_PRESETS.yahoo,
    );
  });

  it('prefers what agent.yaml spells out over the preset', () => {
    const explicit = resolveMailEndpoints(
      mailConfig({ imap: { host: 'imap.interne', port: 1143, tls: false } }),
    );
    expect(explicit.imap).toEqual({ host: 'imap.interne', port: 1143, tls: false });
    expect(explicit.smtp).toEqual(MAIL_PROVIDER_PRESETS.gmail.smtp);
  });

  it('refuses a custom provider with no endpoints rather than guessing a host', () => {
    expect(() => resolveMailEndpoints(mailConfig({ provider: 'custom' }))).toThrow(/custom/);
  });
});

describe('agent.yaml mail section', () => {
  it('is absent by default and parses unchanged', () => {
    expect(parseAgentConfig(BASE_YAML).mail).toBeUndefined();
  });

  it('is written with the resolved endpoints and re-validated', () => {
    const updated = withMailAccount(BASE_YAML, {
      provider: 'gmail',
      address: 'leo@gmail.com',
      imap: MAIL_PROVIDER_PRESETS.gmail.imap,
      smtp: MAIL_PROVIDER_PRESETS.gmail.smtp,
      allowSenders: ['@example.com'],
    });
    const config = parseAgentConfig(updated).mail;
    expect(config?.address).toBe('leo@gmail.com');
    // The endpoints are written OUT, not left implicit: an operator reading
    // agent.yaml sees the host his agent will really dial.
    expect(config?.imap).toEqual(MAIL_PROVIDER_PRESETS.gmail.imap);
    expect(config?.allow_senders).toEqual(['@example.com']);
    // Defaults the schema fills in.
    expect(config?.send_policy).toBe('ask');
    expect(config?.poll_interval).toBe('2m');
    expect(config?.folder_processed).toBe('AZIZ/traité');
  });

  it('keeps an existing allow_senders list on a re-connect', () => {
    const first = withMailAccount(BASE_YAML, {
      provider: 'gmail',
      address: 'leo@gmail.com',
      imap: MAIL_PROVIDER_PRESETS.gmail.imap,
      smtp: MAIL_PROVIDER_PRESETS.gmail.smtp,
      allowSenders: ['patron@example.com'],
    });
    // A rotated application password must not silently reopen the mailbox.
    const second = withMailAccount(first, {
      provider: 'gmail',
      address: 'leo@gmail.com',
      imap: MAIL_PROVIDER_PRESETS.gmail.imap,
      smtp: MAIL_PROVIDER_PRESETS.gmail.smtp,
    });
    expect(parseAgentConfig(second).mail?.allow_senders).toEqual(['patron@example.com']);
  });

  it('rejects an allow_senders entry that is neither an address nor a domain', () => {
    expect(() =>
      parseAgentConfig(
        `${BASE_YAML}mail:\n  provider: gmail\n  address: leo@gmail.com\n  allow_senders: ["example.com"]\n`,
      ),
    ).toThrow(/allow_senders/);
  });

  it('removes the whole section on disconnect', () => {
    const connected = withMailAccount(BASE_YAML, {
      provider: 'yahoo',
      address: 'leo@yahoo.com',
      imap: MAIL_PROVIDER_PRESETS.yahoo.imap,
      smtp: MAIL_PROVIDER_PRESETS.yahoo.smtp,
    });
    expect(parseAgentConfig(withoutMail(connected)).mail).toBeUndefined();
  });
});

describe("authenticite d'un mail entrant (H4)", () => {
  it('lit les trois verdicts, insensible a la casse et aux espaces', () => {
    const verdict = parseAuthenticationResults([
      'mx.google.com;\n dkim=pass header.i=@exp.test header.s=k1;\n SPF = Pass smtp.mailfrom=exp.test;\n dmarc=PASS (p=REJECT sp=REJECT dis=NONE) header.from=exp.test',
    ]);
    expect(verdict).toEqual({ dkim: 'pass', spf: 'pass', dmarc: 'pass', present: true });
    expect(mailAuthRefusal(verdict)).toBeNull();
  });

  it('un dmarc=pass suffit a lui seul', () => {
    const verdict = parseAuthenticationResults(['mx; dkim=none; spf=none; dmarc=pass']);
    expect(mailAuthRefusal(verdict)).toBeNull();
  });

  it('dkim=pass ET spf=pass suffisent quand dmarc est absent', () => {
    expect(mailAuthRefusal(parseAuthenticationResults(['mx; dkim=pass; spf=pass']))).toBeNull();
    // Un seul des deux ne suffit pas : pris isolement, il peut valoir pour un
    // domaine autre que celui du From:.
    expect(mailAuthRefusal(parseAuthenticationResults(['mx; dkim=pass']))).toBe('unauthenticated');
    expect(mailAuthRefusal(parseAuthenticationResults(['mx; spf=pass']))).toBe('unauthenticated');
  });

  it('distingue « aucun en-tete » de « verdict negatif »', () => {
    expect(mailAuthRefusal(parseAuthenticationResults([]))).toBe('missing_header');
    expect(mailAuthRefusal(parseAuthenticationResults(['   ']))).toBe('missing_header');
    expect(mailAuthRefusal(parseAuthenticationResults(['mx; dmarc=fail']))).toBe('unauthenticated');
  });

  it('retient le verdict le plus fort quand plusieurs sauts en posent un', () => {
    // Le saut interne a authentifie ; celui que l'expediteur controle dit
    // l'inverse. Un `pass` a du etre obtenu quelque part, un `fail` insere
    // par l'expediteur ne prouve rien.
    const verdict = parseAuthenticationResults(['relay; dmarc=fail', 'mx.google.com; dmarc=pass']);
    expect(verdict.dmarc).toBe('pass');
    expect(mailAuthRefusal(verdict)).toBeNull();
  });

  it('le defaut depend du fournisseur, et un reglage explicite l emporte', () => {
    const base = {
      provider: 'gmail' as const,
      address: 'leo@exp.test',
      allow_senders: [],
      poll_interval: '2m',
      folder_processed: 'AZIZ/traité',
      folder_ignored: 'AZIZ/ignoré',
      send_policy: 'ask' as const,
      auto_send_domains: [],
      require_auth_results: undefined,
    };
    expect(resolveRequireAuthResults(base)).toBe(true);
    expect(resolveRequireAuthResults({ ...base, provider: 'outlook' })).toBe(true);
    // `custom` : un serveur maison peut ne rien poser du tout, et une boite
    // qui n'entend plus personne ressemble a une boite qui marche.
    expect(resolveRequireAuthResults({ ...base, provider: 'custom' })).toBe(false);
    expect(
      resolveRequireAuthResults({ ...base, provider: 'custom', require_auth_results: true }),
    ).toBe(true);
    expect(resolveRequireAuthResults({ ...base, require_auth_results: false })).toBe(false);
  });
});
