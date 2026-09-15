import { describe, expect, it } from 'vitest';

import { formatViolations, lintVoice, type VoiceViolation } from './voice-lint.js';

interface Case {
  name: string;
  text: string;
  opts: { recipientFirstName?: string; solicited: boolean };
  expectedRules: string[];
}

const shortWord = 'word';
const longUnsolicited = Array.from({ length: 130 }, () => shortWord).join(' ');
const withinLimitUnsolicited = Array.from({ length: 120 }, () => shortWord).join(' ');

const cases: Case[] = [
  {
    name: 'clean short message has no violations',
    text: 'Sounds good, I will ship it this afternoon.',
    opts: { solicited: true },
    expectedRules: [],
  },
  {
    name: 'flags "En tant qu\'IA"',
    text: "En tant qu'IA, je ne peux pas garantir cela.",
    opts: { solicited: true },
    expectedRules: ['no-ai-disclaimer'],
  },
  {
    name: 'flags "As an AI" case-insensitively',
    text: 'As An AI, I will do my best.',
    opts: { solicited: true },
    expectedRules: ['no-ai-disclaimer'],
  },
  {
    name: 'flags a markdown heading line',
    text: '# Summary\nEverything is on track.',
    opts: { solicited: true },
    expectedRules: ['no-markdown-headings'],
  },
  {
    name: 'flags multiple markdown heading lines once (one violation, counted)',
    text: '# Title\nBody\n## Subtitle',
    opts: { solicited: true },
    expectedRules: ['no-markdown-headings'],
  },
  {
    name: 'allows exactly 3 bullets',
    text: '- one\n- two\n- three',
    opts: { solicited: true },
    expectedRules: [],
  },
  {
    name: 'flags more than 3 bullets',
    text: '- one\n- two\n- three\n- four',
    opts: { solicited: true },
    expectedRules: ['max-bullets'],
  },
  {
    name: 'flags more than 3 bullets using "*" markers',
    text: '* one\n* two\n* three\n* four\n* five',
    opts: { solicited: true },
    expectedRules: ['max-bullets'],
  },
  {
    name: 'allows exactly 120 words when unsolicited',
    text: withinLimitUnsolicited,
    opts: { solicited: false },
    expectedRules: [],
  },
  {
    name: 'flags more than 120 words when unsolicited',
    text: longUnsolicited,
    opts: { solicited: false },
    expectedRules: ['max-words-unsolicited'],
  },
  {
    name: 'does not flag more than 120 words when solicited',
    text: longUnsolicited,
    opts: { solicited: true },
    expectedRules: [],
  },
  {
    name: 'flags a missing recipient first name',
    text: 'Sure, sending that over now.',
    opts: { solicited: true, recipientFirstName: 'Aziz' },
    expectedRules: ['missing-recipient-first-name'],
  },
  {
    name: 'does not flag when the recipient first name is present',
    text: 'Aziz, sending that over now.',
    opts: { solicited: true, recipientFirstName: 'Aziz' },
    expectedRules: [],
  },
  {
    name: 'accumulates multiple violations at once',
    text: `# Update\nEn tant qu'IA voici :\n- a\n- b\n- c\n- d`,
    opts: { solicited: true, recipientFirstName: 'Aziz' },
    expectedRules: [
      'no-ai-disclaimer',
      'no-markdown-headings',
      'max-bullets',
      'missing-recipient-first-name',
    ],
  },
];

describe('lintVoice', () => {
  for (const c of cases) {
    it(c.name, () => {
      const violations = lintVoice(c.text, c.opts);
      expect(violations.map((v) => v.rule).sort()).toEqual([...c.expectedRules].sort());
    });
  }
});

describe('formatViolations', () => {
  it('reports a clean bill for no violations', () => {
    expect(formatViolations([])).toBe('no voice violations');
  });

  it('renders each violation as a bullet with rule and detail', () => {
    const violations: VoiceViolation[] = [
      { rule: 'no-ai-disclaimer', detail: 'text names itself as an AI' },
      { rule: 'max-bullets', detail: '4 bullet lines (max 3)' },
    ];
    expect(formatViolations(violations)).toBe(
      '- [no-ai-disclaimer] text names itself as an AI\n- [max-bullets] 4 bullet lines (max 3)',
    );
  });
});
