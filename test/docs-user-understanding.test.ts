// Plan docs/plans/2026-12-02-user-routing-docs.md: a user must be able to
// learn how the router finds models, files them into groups, picks one per
// request and classifies a prompt. The existing doc gates only catch removed
// group names (`staleNames`); they cannot catch a wrong STATEMENT. These pins
// check the user-facing claims that drifted in 2.0 against the code and the
// shipped config, so the next drift fails a test instead of misleading users.

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import { CATEGORY_TO_GROUP } from '../src/content-classifier.ts';
import type { Config } from '../src/types.ts';

const read = (p: string): string => fs.readFileSync(new URL(p, import.meta.url), 'utf-8');
const shipped = JSON.parse(read('../router-config.json')) as Config;

const README = read('../README.md');
const PI_MD = read('../PI.md');
const USER_DOCS: [string, string][] = [
  ['README.md', README],
  ['PI.md', PI_MD],
];
const PAGE_PATH = '../docs/how-routing-works.md';
const pageExists = fs.existsSync(new URL(PAGE_PATH, import.meta.url));
const PAGE = pageExists ? read(PAGE_PATH) : '';

/** Subcommand names of ROUTER_SUBCOMMANDS, read from the source table. */
function routerSubcommandNames(): string[] {
  const src = read('../src/commands.ts');
  const start = src.indexOf('const ROUTER_SUBCOMMANDS');
  const end = src.indexOf('\n];', start);
  return [...src.slice(start, end).matchAll(/^\s{4}name: '([a-z]+)'/gm)].map((m) => m[1]!);
}

describe('user docs state Laya as it ships in 2.0 (ADR-0035)', () => {
  it('the shipped config keeps Laya off until it is installed', () => {
    // The premise of the wording below: "off until installed", not "experimental".
    expect(shipped.integrations?.laya?.enabled).toBe(false);
  });

  it.each(USER_DOCS)('%s does not call Laya experimental', (_name, text) => {
    expect(text).not.toMatch(/laya[^\n]{0,80}experimental|experimental[^\n]{0,80}laya/i);
    expect(text).not.toMatch(/\(experimental\)/i);
  });

  it('PI.md does not describe the Laya sidecar as an MLX / Apple-Silicon-only stage', () => {
    expect(PI_MD).not.toMatch(/MLX sidecar/i);
    expect(PI_MD).not.toMatch(/Experimental, Apple Silicon/i);
  });

  it('PI.md names the local-first classifier chain, not the pre-ADR-0032 cloud-first one', () => {
    expect(PI_MD).not.toMatch(/Cloud-first classification/i);
  });
});

describe('user docs carry no stale model examples', () => {
  it.each(USER_DOCS)('%s names no Claude 3 model', (_name, text) => {
    expect(text).not.toMatch(/claude-3|claude 3/i);
  });
});

describe('README command table covers every /router subcommand', () => {
  it('parses a plausible subcommand list from the source', () => {
    const names = routerSubcommandNames();
    expect(names).toContain('scan');
    expect(names).toContain('config');
    expect(names.length).toBeGreaterThanOrEqual(8);
  });

  it.each(routerSubcommandNames())('lists `/router %s`', (name) => {
    expect(README).toMatch(new RegExp('^\\| `/router ' + name + '[ `\\[]', 'm'));
  });
});

describe('docs/how-routing-works.md — the user-facing explanation', () => {
  it('exists and is linked from the README and the docs map', () => {
    expect(pageExists).toBe(true);
    expect(README).toContain('docs/how-routing-works.md');
    expect(read('../docs/README.md')).toContain('how-routing-works.md');
  });

  it('answers the four questions in order, plus a worked example and a glossary', () => {
    const headings = [...PAGE.matchAll(/^## (.+)$/gm)].map((m) => m[1]!.toLowerCase());
    const at = (needle: string): number => headings.findIndex((h) => h.includes(needle));
    const order = [
      'models are found',
      'groups',
      'classif',
      'model is picked',
      'example',
      'glossary',
    ];
    const idx = order.map(at);
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
  });

  it('names every category and the group it maps to, from CATEGORY_TO_GROUP', () => {
    for (const [category, group] of Object.entries(CATEGORY_TO_GROUP)) {
      const row = PAGE.split('\n').find((l) => l.startsWith(`| \`${category}\` | →`));
      expect(row, `category table row for ${category}`).toBeDefined();
      expect(row!).toContain(`→ \`${group}\``);
    }
  });

  it('states each shipped routing group with its real GDPval floor / cap', () => {
    for (const g of ['simple', 'standard', 'code_complex', 'design', 'planning'] as const) {
      const grp = shipped.model_groups?.[g] as Record<string, unknown> | undefined;
      expect(grp, `shipped group ${g}`).toBeDefined();
      const row = PAGE.split('\n').find((l) => l.startsWith(`| \`${g}\``) && l.includes('GDPval'));
      expect(row, `group table row for ${g}`).toBeDefined();
      for (const key of ['min_gdpval', 'max_gdpval'] as const) {
        const v = grp![key];
        if (typeof v === 'number' && v > 0) expect(row!, `${g}.${key}`).toContain(String(v));
      }
    }
  });

  it('tells the user where to see why a model won', () => {
    expect(PAGE).toContain('/router classifier');
    expect(PAGE).toMatch(/\/router <group>|\/router code_complex|\/router planning/);
  });

  it('says Laya is off until installed and that an installed Laya leads', () => {
    expect(PAGE).toMatch(/\/router laya install/);
    expect(PAGE).toMatch(/leads/i);
    expect(PAGE).not.toMatch(/experimental/i);
  });
});
