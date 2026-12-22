# How routing works — from a prompt to a model

This page explains, in the order a user usually asks, what the router does
between you pressing Enter and a model answering. It answers five questions:

1. [How are models found?](#how-models-are-found)
2. [How are they filed into groups?](#how-models-are-filed-into-groups)
3. [How is a prompt classified?](#how-a-prompt-is-classified)
4. [Why does one model win a request?](#how-one-model-is-picked-for-a-request)
5. [Why did I get *this* model?](#why-did-i-get-this-model)

A [worked example](#a-worked-example) and a [glossary](#glossary) follow.
For every config key see [`config-reference.md`](config-reference.md); for the
maintainer's decision tree see [`routing-flow.md`](routing-flow.md); for the
reasons behind individual decisions see the [ADRs](adr/).

**The short version.** You select one model, `router/dynamic`. For each
request the router (a) decides what *kind* of task your prompt is — its
**category**, (b) maps that to a **group** of models, (c) filters and ranks the
group's models by quality, price and health, and (d) streams from the first one
that works, moving to the next on any failure. Nothing in the router names a
concrete model: the pool, the quality order and the classifier choice are all
derived from what Pi knows and from measured scores.

---

## How models are found

The router never invents models. Its candidate pool is whatever **Pi itself**
can use, enriched with scores and prices the router collects.

| Source | What it contributes | When |
|---|---|---|
| **Pi's model registry** (built-in catalog + your `models.json`) | The inventory of cloud models. A model is only a candidate if Pi has working credentials for its provider. | Read live from Pi |
| **Local daemons** (Ollama, LM Studio) | Locally pulled models, with real context lengths from the daemon. The router registers Ollama models itself; the local *classifier* chain uses Ollama. | Startup scan, `/router scan` |
| **Pricing catalogs** | Per-token prices (OpenRouter's public catalog backfills providers without a price endpoint) | Startup scan, cached |
| **Artificial Analysis leaderboards** | The quality score **GDPval** plus per-task columns from the AA models leaderboard (AA-Briefcase Elo for design, an Intelligence/Omniscience/HLE blend for reasoning, Terminal-Bench/FrontierCode for coding) | Scraped once, cached; `/router scan` refreshes |
| **Probes and failures** | Which models actually answer, and which are gone | Scan-time probes (classifier models), then every failed request |

Keys never pass through the router: Pi resolves credentials (including
`!command` entries that read a secret manager), and the router only asks Pi
"does this provider have a usable key?" (ADR-0022).

Three rules keep the pool honest:

- **Only Pi's models.** The router registers just local Ollama models, any
  `free_models` you configured, and its own virtual group models. It does not
  add cloud models Pi does not know (ADR-0021).
- **Exclusions win.** `exclude` rules (a model ref, a glob such as
  `provider/*name*`, or a whole provider) remove models before any group sees
  them. Manage them with `/router config exclude` / `unexclude`.
- **Dead models leave the pool.** A model the provider has retired is blocked
  permanently; other access errors block for 7 days and then re-qualify.
  `/router blocklist` shows what is blocked and why (ADR-0008).

Scans run in the background and never block a prompt. A model without a score
yet is not admitted by a strict quality gate until a scan has measured it.

---

## How models are filed into groups

The router has five **routing groups**. A group is not a list of models — it is
a *rule*: a set of filters and a way of ordering whoever passes them. The same
rule is re-applied to the live pool on every request, so a newly pulled or
newly priced model is filed automatically. The shipped groups list no models; if you add a `models` list to a group yourself, that group is restricted to those refs.

| Group | Admits (shipped rule) | Orders the admitted models by | Typical work |
|---|---|---|---|
| `simple` | no GDPval gate (`min_gdpval: 0`, so even unscored models pass), price cap `max_cost: 0` (admits only free and local models; cloud subscription models are admitted by `standard`, not here) | billing tier, then cost (`tiered`) | Short real tasks, cheap work |
| `standard` | GDPval ≥ 300, price cap `max_cost: 2.0` (input list price per million tokens for pay-per-token models) | billing tier, then cost (`tiered`) | Everyday questions and edits |
| `code_complex` | 1630 ≤ GDPval ≤ 1700 | coding score (SciCode / Terminal-Bench), best first | Daily heavy coding |
| `design` | GDPval ≥ 1600, no `:free` models | AA-Briefcase Elo, best first | Architecture, API design, weighing options |
| `planning` | no GDPval floor; reasoning score ≥ 35 and present; no `:free` models | reasoning blend, best first | Planning, roadmaps, hard analysis |

The numbers above are the shipped defaults in `router-config.json`; a
`router-config.user.json` overrides them. Two more groups exist for tool use:
`bulk_reader` and `code_writer` (cheap models with enough context, used by
delegated sub-tasks), and `dynamic`, the group that classifies.

**Why the ranges look like this.** GDPval compresses at the top: the best
models sit within a few dozen points of each other. So the groups use a *band*
rather than "the best available":

- `code_complex` is **capped** at 1700, so your daily coding runs on a strong
  flat-fee or cheap model, while the very top models stay in `design` and
  `planning` (ADR-0023).
- `design` and `planning` order by a **task-specific** score (Briefcase,
  reasoning) because the general score hardly separates their candidates. A
  model with no value in that column ranks after every model that has one;
  for `planning` it is left out altogether.
- Inside a `best` group, models within **5 %** of the best score
  (`best_quality_window`) count as equally good, and then the cheaper one wins.
  That is how a slightly lower-scored model on a flat fee beats a pay-per-token
  leader.
- `simple` and `standard` use `tiered`: filter by the floor, then order by how
  the model is **billed** — free first, then subscription, then local, then
  pay-per-token — and by cost within a tier. `billing_preference` can change
  that order (for example `cloud_first`).

Each group lists `fallback_groups` too: the groups tried, in order, when none of
its own models can answer.

---

## How a prompt is classified

Classification decides the **category** of a prompt. The category maps to a
group. Afterwards only the session itself matters: candidates whose context
window is too small for the request are skipped, and the router may suggest or
trigger a compaction (see the README's cache-aware compaction).

| Category | Group | Meaning |
|---|---|---|
| `simple` | → `simple` | A request with a clear, short answer |
| `code_simple` | → `simple` | Small code change: a rename, a typo, a few lines |
| `standard` | → `standard` | General question or moderate task |
| `code_complex` | → `code_complex` | Refactoring, debugging, a new feature, reviewing existing code |
| `design` | → `design` | Architecture, system or API design, weighing options |
| `planning` | → `planning` | Breaking work down, roadmaps, prioritising |
| `continue` | → `standard` | Not a task of its own: a short continuation or "yes, do that" |

You can remap a category with `category_groups` (for example send
`code_complex` to `planning`).

**Order of decision.** The first step that answers wins:

1. **Your explicit `HINT:`** — a prompt starting `HINT: <group or model>` pins
   the route; `HINT: category <name> …` fixes the category for that prompt.
2. **A saved correction** — the exact prompt text you corrected with
   `HINT: category <name> <prompt>` earlier gets that category again, with no
   classifier call (`/router corrections` lists them).
3. **After a context compaction** the router reuses the previous model; if that
   model is too small, unknown or in cooldown, it routes to `code_complex`.
4. **A short follow-up** (four words or fewer, with a known earlier category) —
   "yes", "do it", "mach das" — inherits the previous category, without calling
   any classifier.
5. **A repeated prompt** that was classified before (and has no preceding
   context to vary it) is answered from the classification cache.
6. **Laya**, if installed and running (see below).
7. **The local chain** — models you have pulled in Ollama, derived from what the
   daemon reports, ordered by size (small = fast) and probed with test prompts.
   A usable answer here is final. If you pinned models with
   `classifier.local.model` / `classifier.local.fallback`, those are used
   instead of the derived list.
8. **The cloud chain** — runs when no local model answered, or, with the opt-in
   `classifier.cloud.escalate_low_confidence`, when the local answer was weak
   (below confidence 0.5). It needs `classifier.cloud.enabled` (the shipped
   default). By default it tries price-capped models from Pi's registry; a
   pinned `classifier.cloud.model` goes first, and `classifier.cloud.candidates`
   replaces the automatic list. This is the only step where the *classification*
   can send your prompt to a cloud model; switch it off with
   `/router config set classifier.cloud.enabled off`. It does not change where
   your *answer* comes from: if the routed group picks a cloud model, that model
   receives the prompt and the context.
9. **Nothing answered** → category `continue`, which means group `standard`:
   a decent model, never a free one by accident.

A classifier answer of `continue` ("carry on") with an earlier category
**inherits that category**, and then also keeps the previous model when it is
still a candidate of that group, usable right now (no cooldown, no open
breaker), the session is not escalated and the call is not a router sub-call.
So a ranking change between two turns does not switch models mid-conversation.
A short follow-up (step 4) inherits the category too, but the group is ranked
afresh, so the model can change if the ranking did.

### Laya, the local classifier

Laya is a small (322M parameter) multilingual encoder that reads the prompt on
your machine and answers with a category, typically in about a second or less. The LLM chain
needs a model call per prompt; Laya needs none and costs nothing.

- **Off until installed.** The shipped config has `integrations.laya.enabled:
  false`. `/router laya install` walks you through the download (weights), the
  ONNX runtime (about 115 MB) and the config block; each step asks first.
  `/router laya serve` starts the local sidecar, `/router laya stop` ends it,
  `/router laya` shows the status.
- **Once installed, Laya leads.** The installer writes `mode: "active"`
  (ADR-0035): every Laya answer with a valid category decides, with no
  confidence gate by default (ADR-0036). The local and cloud chains run only when
  Laya is unreachable, times out, or answers with something that is not a
  category (or, if you set a `confidence_threshold`, below it). A single timeout hands over just that prompt; three in a row mark
  Laya down.
- **`mode: "shadow"`** logs Laya's answer without acting on it — useful to
  compare it against the chain before trusting it.
- **Honest limits.** Laya is not more accurate than a large cloud model. On the
  owner's labelled held-out set it matched the group labels in about 43 % of cases,
  against about 53 % for the cloud teachers (`docs/research/`); its advantage is
  that it was measured at roughly 14 times faster than the LLM chain (median
  0.9 s against 13 s), free and private. If a
  prompt is mis-categorised, `HINT: category <name> <prompt>` corrects it and
  is remembered.

---

## How one model is picked for a request

Once the group is known, the router builds an ordered candidate list and tries
it from the top:

1. **Filters** — in a fixed order: excludes → duplicates → non-agent models →
   required score column → price cap → context window → absolute quality
   ceiling → quality floors and relative caps. A model with no score fails a
   strict floor. A floor or cap can be a fixed number (`min_gdpval`) or a
   percentage of the best model in the group's own pool (`min_gdpval_pct`,
   `max_gdpval_pct`, `min_score_pct`): the pool is what is left after all the
   steps before the floors, so a model the group would never route to cannot
   raise the bar. With fewer than three scored models the percentage gates
   stand down. Every configured gate applies.
2. **Budget filter** — a provider with a configured budget that has spent its
   window's allowance drops out (off by default).
3. **Ranking** — by the group's method (see
   [the group table](#how-models-are-filed-into-groups)). `tiered` groups: billing
   tier first; among subscription models the one under the least rate-limit
   pressure; then cost; quality (GDPval) breaks ties. `best` groups: score order
   with the 5 % window, cheaper first inside it.
4. **Health demotion** — a model with a failing health record, or a provider
   spending ahead of its budget pace, moves back *before* the list is trimmed
   (`top_k`), so an unhealthy model cannot displace a healthy one. Models in a
   rate-limit cooldown or behind an open provider breaker are skipped when the
   router walks the list.
5. **Stream on the first candidate.** If it fails — rate limit (the model backs
   off 1 min, doubling up to 90 min), empty reply, timeout, usage limit, a
   mid-stream drop — the router moves to the next candidate for the same
   request, without you resending anything. A whole provider failing across
   several models trips the provider breaker.
6. **Fallback groups** — if the group's candidates are exhausted, its
   `fallback_groups` are tried in order, so a bad hour for the top tier degrades
   quality instead of failing the request.

---

## A worked example

> The numbers and model names below are **illustrative**; your candidates depend
> on your keys, scans and config. The *steps* are what the router does.

**Prompt:** `Refactor the token-refresh code in auth.ts so a failed refresh is
retried once, and add tests.`

1. **Classification.** No `HINT:`, not a short follow-up, not seen before. Laya is
   installed and answers `code_complex` within about a second. (Without Laya, the local
   Ollama chain would answer; without it, the cloud chain.)
2. **Group.** `code_complex` → group `code_complex`.
3. **Pool and filters.** Of the 60 models Pi can use, excludes remove two, the
   quality floor (1630) removes the weak and cheap ones, the ceiling (1700)
   removes the very top models, and the context check removes one with a window
   too small. Nine candidates remain.
4. **Ranking.** Sorted by coding score. The top two are within 5 %, so they
   count as equals and the one on a flat-fee subscription ranks first.
5. **Cooldown.** The first candidate's provider returned a rate limit three
   minutes ago, so the router skips that model and the second one is tried first.
6. **Stream.** The second candidate answers. The footer shows
   `code_complex/<provider>/<model>`.
7. **Follow-up.** You type `yes, go ahead`. Four words or fewer, known previous
   category → `code_complex` is inherited with no classifier call. The group is
   ranked again, so you normally get the same model back unless the ranking or a
   cooldown changed.

---

## Why did I get this model?

| You want to know | Look here |
|---|---|
| What the router ranked and why | `/router <group>` (for example `/router code_complex`): the ranked candidates with a reason per model in `best` groups (`top score`, `−1.2 % score`, `in window, cheaper`) |
| Which model and group answered | The footer: `<group>/<provider>/<model>` |
| What was classified and by which step | `/router classifier [days]`: stage mix (`hint`, `correction`, `compaction`, `momentum`, `cache`, `laya`, `llm-local`, `llm-cloud`), failure rate, latency; every classification is also a JSON line in `~/.pi/logs/classifier-decisions.jsonl` |
| Why a model is missing | `/router blocklist` (permanent failures), `/router cooldowns` (rate limits, open breakers), `/router config show` (exclude rules and how many models each matches) |
| What happened on failures | `/router errors` |
| What it cost | `/router cost` |

To override the router for one prompt, start it with `HINT: <group>` or
`HINT: <provider>/<model>`. To stay on a group for the whole session, use the
`set_model_from_group` tool.

---

## Glossary

| Term | Meaning here |
|---|---|
| **Category** | What kind of task the *prompt* is (`simple`, `code_simple`, `standard`, `code_complex`, `design`, `planning`, `continue`). Decided by classification. |
| **Group** | A rule that admits and orders models (`simple`, `standard`, `code_complex`, `design`, `planning`). A category selects a group. |
| **Candidate** | A model that passed a group's filters and is on its ordered list for one request. |
| **Classifier / chain** | What decides the category: Laya, then the local Ollama chain, then the cloud chain. |
| **Model ref** | `provider/model-id`, as Pi names models. |
| **GDPval** | Artificial Analysis's quality score for a model. Higher is better; the router uses it for floors and ceilings, absolute or as a percentage of the pool's best. |
| **Estimated GDPval** | The Briefcase value of a model AA has not benchmarked on GDPval-AA, put through a line fitted on the models that have both; `~score` in `/router`, never overrides a measured value (ADR-0041). |
| **Score column** | A task-specific benchmark column (Briefcase, reasoning, coding) a group may rank by (`score_by`). |
| **Billing tier** | How a model is paid for: free, subscription, local, pay-per-token. Ordering by it is what makes `tiered` groups cheap. Not the same as a quality band. |
| **Quality window** | Models within 5 % of the best score count as equal; then price decides. |
| **Fallback group** | The group tried next when a group has no working candidate. |
| **Cooldown / breaker** | A model's backoff after rate limits; a provider's skip window after several of its models fail the same way. |
| **Momentum** | Two separate mechanisms: after a context compaction the previous model is reused; a very short follow-up inherits the previous category. |
| **Compaction** | Pi shrinking the session context. The router detects it (for momentum) and can also suggest or trigger it (`context_budget`). |
| **Pin** | `set_model_from_group` fixing a group for the session. |
| **HINT** | A prefix on your prompt that overrides classification for that prompt. |
| **Virtual model** | `router/dynamic`: the one model you select; Pi keeps the choice across restarts, and the router picks the real group per request. |
