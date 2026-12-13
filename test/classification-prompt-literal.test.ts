// Pre-release review slice t3 (Important): buildClassificationPrompt spliced
// the user prompt and the context block in with STRING-pattern replace, whose
// replacement argument is itself a replacement PATTERN — the tokens $&, $$,
// $` and $' expand to fragments of the match or the template. A user prompt
// containing them (shell snippets with "$&", sed scripts, prices) silently
// corrupted the classifier input, and the same tokens in the context block
// (previous user message / assistant snippet are user-controlled too) corrupted
// the block. The fix uses function replacements, which are always literal.
// Red-first (AGENTS §4, commit 8cb38df): run against the unfixed main, both
// tests failed with "expected ... to contain '$&...'" — the expanded match
// fragment stood in place of the literal token.

import { describe, it, expect } from 'vitest';

import { buildClassificationPrompt, buildContextBlock } from '../src/classification-prompt.ts';

describe('buildClassificationPrompt replaces placeholders literally', () => {
  it("keeps $&, $$, $` and $' in the user prompt byte-for-byte", () => {
    const prompt = "sed s/a/$&/g costs $$ ` $' each";
    const out = buildClassificationPrompt(prompt, '');
    expect(out).toContain(prompt);
  });

  it('keeps the same tokens in the context block byte-for-byte', () => {
    const block = buildContextBlock("prev $& $$ ` $'", 'last $& snippet');
    const out = buildClassificationPrompt('plain question', block);
    expect(out).toContain("prev $& $$ ` $'");
    expect(out).toContain('last $& snippet');
  });

  it('still replaces both placeholders exactly once', () => {
    const out = buildClassificationPrompt('user text here', 'ctx text here');
    expect(out).toContain('user text here');
    expect(out).toContain('ctx text here');
    expect(out).not.toContain('{{prompt}}');
    expect(out).not.toContain('{{context_block}}');
  });
});
