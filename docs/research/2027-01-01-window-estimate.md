# What the window estimate does not count (2027-01-01)

## Function level

Run against `9e01927` with pi-ai 1.12.0, `estimateInputTokens(context, context.tools)`:

| Context | Real content (chars/4) | Estimate |
|---|---|---|
| Leading system message, `content: ''`, one 40 000-character section | 10 000 | 0 |
| `normalizeContext({ systemPrompt, tools })`, 40 000 characters each | about 20 000 | 10 000 |

## Size in real sessions

The last twelve session files of this repository with system messages, sections
and tool declarations replayed in order, sizes as characters/4:

| Part | Range |
|---|---|
| system message `content` | 0 |
| system message `sections` | 7 554 to 11 089 tokens |
| tool declarations (JSON) | 5 693 to 8 291 tokens (28 to 39 tools) |

So about 13 000 to 19 000 tokens per request were not counted.

## Not measured

- No live request was captured at the router's entry. The shape follows from
  `models.js` in pi-ai, which calls `normalizeContext()` before
  `provider.streamSimple()`.
- Characters/4 is the router's own estimate, not a provider token count.
- `router.log*` contains no `tool_markup_as_text` detection. That fits the
  guard being off, but does not prove it.
