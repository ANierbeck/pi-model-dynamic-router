# pi-model-dynamic-router

Route model group names (`simple`, `standard`, `code_complex`, `design`, `planning`, plus `bulk_reader`, `code_writer` and **dynamic**) to concrete provider/model pairs. Auto-discovers models and pricing. Balances intelligence, cost, and availability.

## Dynamic Routing

The **dynamic routing** feature introduces a new model group (`dynamic`) that automatically classifies user prompts and selects the optimal model group based on the task type. This enables **context-aware model selection** without manual intervention.

### How It Works

1. **Prompt Classification**: Each user prompt is classified into one of the predefined categories by a classifier chain — a local Ollama chain first, derived from the models you have pulled and verified by a probe, and the cloud chain (`classifier.cloud.enabled`) as the fallback. Keys: [docs/config-reference.md](docs/config-reference.md).
2. **Group Mapping**: The category is mapped to the model group of the same name via the shipped `CATEGORY_TO_GROUP` table (`simple`, `standard`, `code_complex`, `design`, `planning`); `code_simple` shares `simple`, and `continue` inherits the previous category (or `standard` when there is none).
3. **Model Resolution**: The system resolves the best model for the selected group using the existing `resolve_model_group` logic.

### Categories and Mappings

| Category | Model Group | Description |
|----------|-------------|-------------|
| `simple` | simple | Short real tasks — free or subscription models, cheap |
| `code_simple` | simple | Small code changes (1–10 lines, syntax fixes, typos) |
| `standard` | standard | Everyday tasks |
| `continue` | standard | Continuation or confirmation without a self-contained task |
| `code_complex` | code_complex | Substantial code changes (>50 lines), code analysis and review |
| `design` | design | Architecture, system design, API design — upper band, best first |
| `planning` | planning | Project planning, roadmaps, task breakdown — top tier only |

### Implementation

The dynamic routing is implemented in **`src/content-classifier.ts`** and run inline by the `dynamic` group's `groupStream` (`src/group-registration.ts`).

### Requirements

The shipped chain is local first, then cloud. **A local setup is recommended:** without a local model, classification falls back to price-capped cloud models, which then receive the prompt text (see the README section "Data handling & privacy" to turn this off):

- **Recommended, for local classification**: **Ollama** installed and running (`ollama serve`), with at least one chat model pulled (the classifier chain is derived and probed from what Ollama reports)
- If every classifier hop fails, the classifier falls back to the `continue` category (routed to `standard`)
- **Optional, recommended once installed**: the local Laya classifier answers the category on your machine (ONNX sidecar, 322M-parameter encoder) before any chain model is asked. It is off until you run `/router laya install`; an installed Laya leads the chain. See the README section "Local Laya classifier stage"

## Architecture

### Auto-Discovery Pipeline

```
startup → load config + cache → scan() → register local Ollama + groups
```

1. **Key resolution (ADR-0022)**: the router resolves NO keys itself — Pi owns credential resolution end-to-end (auth.json incl. `!` secret commands, models.json, env vars, CLI OAuth) and answers `getApiKeyForProvider` on demand
2. **Model scan** (async, non-blocking): local daemons (Ollama /api/show, LM Studio), OpenRouter pricing catalog
3. **GDPval + capability scrape**: quality scores from artificialanalysis.ai — one page fetch yields GDPval plus the per-task capability columns (AA-Briefcase Elo, SciCode, Terminal-Bench); cached with builtin fallbacks
4. **Pricing**: per-provider/model from APIs, OpenRouter backfill for providers without pricing endpoints
5. **Provider registration (ADR-0021)**: cloud inventory comes from Pi's registry — the router registers only local Ollama (real capabilities from /api/show), explicitly configured `free_models`, and its own virtual group providers
6. **Group registration**: virtual providers for each group that route through resolved models

### Key Components

| Component | Purpose | Implementation |
|-----------|---------|----------------|
| **DiscoveryManager** | Model/pricing discovery (keys are Pi's business — ADR-0022) | `src/discovery.ts` |
| **RateLimitManager** | Rate limit handling | `src/rate-limit.ts` |
| **Metrics** | GDPval, cost, latency tracking | `src/metrics.ts` |
| **CacheManager** | Persistent caching | `src/cache.ts` |
| **Router** | Model group resolution | `src/routing.ts` |
| **ContentClassifier** | Prompt classification | `src/content-classifier.ts` |
| **LayaClassifier** | Local classifier stage (optional, leads the chain once installed) | `src/laya-classifier.ts` |

## Rate Limits & Failover

### Rate Limit Strategy

| Attempt | Delay | Action |
|---------|-------|--------|
| 1 | 1m | Try current key |
| 2 | 2m | **Exponential backoff** — the group falls over to its next-ranked candidate (ADR-0022: exactly one key per provider, owned by Pi — there is no key rotation) |
| 3 | 4m | **Exponential backoff** — double previous delay |
| 4 | 8m | **Exponential backoff + costMux** — double previous delay, on 4th consecutive 429 provider gets permanent cost penalty |
| 5 | 16m | **Exponential backoff** — double previous delay |
| 6 | 32m | **Exponential backoff** — double previous delay |
| 7 | 64m | **Exponential backoff** — double previous delay |
| 8 | 90m | **Exponential backoff** — would be 128m if doubled, but capped at 90m |

### Cost Multiplier

```
effectiveCost = (baseCost || 0.01) × subDiscount(0.5) × costMux[provider]
```

- **subDiscount**: 0.5 for subscription providers (lower rate limit pressure)
- **costMux**: Permanent multiplier (max 1/day, never decays) for providers with 4+ consecutive 429 errors

## Billing Preference

**Order**: free → subscription (lowest rate-limit pressure) → local → pay-per-token (by cost)

- **Free models**: Always preferred (cost = 0)
- **Subscription models**: Lower cost multiplier (0.5)
- **Local models**: No cost multiplier (1.0)
- **Pay-per-token models**: Full cost (1.0)

## Startup Sequence

```
session_start → load config + cache, async scan, register providers + groups, set footer
```

1. **Load configuration**: Load `router-config.json` and cache
2. **Async scan**: Scan for models and GDPval scores in background
3. **Register providers**: Only local Ollama, explicitly configured `free_models`, and the router's own virtual group providers (ADR-0021 — Pi's registry owns the cloud inventory)
4. **Register groups**: Register virtual providers for each model group
5. **Set footer**: Display current model and group in pi's footer

## Configuration

### `router-config.json`

The actual configuration file contains provider definitions and model groups. Below is a simplified example based on the real configuration:

```json
{
  "providers": {
    "openrouter": {
      "billing": "pay_per_token",
      "free_models": ["<provider>/<model>:free"]
    }
  },
  "model_groups": {
    "simple": {
      "description": "Simple tasks and short real work",
      "method": "tiered",
      "billing_preference": "local_before_payg",
      "max_cost": 0,
      "fallback_groups": ["standard"]
    },
    "standard": {
      "description": "Standard tasks - GDPval >= 300, mid price band",
      "method": "tiered",
      "min_gdpval": 300,
      "max_cost": 2.0,
      "fallback_groups": ["simple"]
    },
    "code_complex": {
      "description": "Complex coding - best-first in the 1630..1700 GDPval band",
      "method": "best",
      "min_gdpval": 1630,
      "max_gdpval": 1700,
      "score_by": "coding",
      "fallback_groups": ["planning", "standard", "simple"]
    },
    "design": {
      "description": "Design work - best-first, GDPval >= 1600",
      "method": "best",
      "min_gdpval": 1600,
      "score_by": "briefcase",
      "fallback_groups": ["planning", "code_complex", "standard", "simple"]
    },
    "planning": {
      "description": "Planning and architecture - top tier only",
      "method": "best",
      "min_gdpval": 1700,
      "score_by": "reasoning",
      "require_score_column": true,
      "min_score": 35,
      "fallback_groups": ["code_complex", "standard", "simple"]
    },
    "dynamic": {
      "description": "Classifies each prompt and routes to the appropriate group",
      "method": "dynamic"
    }
  }
}
```

Note: The actual configuration may contain additional fields and values. See `router-config.json` for the complete and up-to-date configuration.

### New Configuration Options

#### Provider Configuration

**Important (ADR-0021, 2026-10-02):** The router **never registers models
Pi does not already know**. Pi's registry (builtin catalog + `models.json` +
extensions) is the single source of truth for the cloud model inventory; the
router only enriches and uses what Pi already resolves (GDPval, pricing,
capabilities). New provider models become routable when Pi ships them (or via
`models.json`), not before; provider keys must live where Pi resolves them
(`auth.json` / `models.json`) — for scan-discovered models, router-config keys
alone no longer make a provider routable (the configured-`free_models` row
below is the explicit exception: on-demand registration resolves its key
from the provider config).

What the router still registers (ADR-0021 out-of-scope decisions):

| Registration | Notes |
|--------------|-------|
| **Local Ollama** | The only local registration — Pi has no live local-discovery mechanism; `num_ctx` comes from real capabilities the scan captured from `/api/show` |
| **Configured free models** | On demand (`free_models` in the provider config) — explicit user intent, not scan discovery; never overwrites a provider Pi knows |
| **Virtual group providers** | The router's own product surface (`simple`, `standard`, `code_complex`, `design`, `planning`, `bulk_reader`, `code_writer`, `dynamic`) |

A `SKIP_REGISTRATION` set used to guard the (removed) scan-union registration;
it was deleted together with it in commit `ff81300`.

#### Fallback Groups

Define a **cascade chain** for automatic fallback when all models in a group fail:

```json
{
  "design": {
    "method": "best",
    "min_gdpval": 1600,
    "fallback_groups": ["planning", "code_complex", "standard", "simple"]
  }
}
```

**Cascade order (shipped):** `design → planning → code_complex → standard → simple`;
`planning → code_complex → standard → simple`; `code_complex → planning → standard → simple`;
`standard ↔ simple`; `bulk_reader`/`code_writer → standard → simple`.

When a model fails (API error, rate limit, empty response), the router automatically tries the next model in the same group, then descends to the fallback groups in order. See `docs/routing-flow.md` for the full flow.

#### Model Metrics

Override cost per million tokens for specific models:

```json
{
  "model_metrics": {
    "<provider>/<model>": { "cost_per_m": 0.0000015 }
  }
}
```

**Purpose:** Provide cost estimates for models not in the OpenRouter pricing database.

#### GDPval Builtins

Override GDPval scores for new or unranked models:

```json
{
  "gdpval_builtin": {
    "<model-slug>": 1603
  }
}
```

**Purpose:** Give a model Pi reports without a GDPval score a value, so it can be ranked. Keys are model slugs (the id without the provider prefix).

#### Exclude Providers/Models

Filter out specific providers or models from selection:

```json
{
  "model_groups": {
    "standard": {
      "exclude_providers": ["<provider>"],
      "exclude_models": ["<provider>/<model>"]
    }
  }
}
```

Each `exclude_models` entry is an exact ref, or a glob where `*` matches any run of characters and every other character is literal (case-insensitive, the same matcher as `exclude.models`). `"*:free"` drops every `:free` tier in that group. `["*"]` drops every model in the group; `[""]` drops nothing.

**Note:** Currently not actively used in the default config, but available for custom configurations.

### Files

| File | Purpose | Description |
|------|---------|-------------|
| `router-config.json` | Providers, groups, optional metric overrides | Main configuration file |
| `.cache/scan-cache.json` | GDPval scores, model lists, pricing, costMux | Persistent cache |
| `skills/router-login/` | Guided provider onboarding skill | Interactive setup |

### Features

- Auto-discovery of models and pricing
- Dynamic routing based on content
- Rate limit handling with model backoff and provider cooldowns
- Cost optimization with billing preferences
- **Cascading fallback groups** for automatic recovery
- **Group-based cost/quality routing** — cost-quality tradeoffs encoded directly in each group's `min_gdpval`/`max_cost` thresholds (no separate tier overlay)
- **Model momentum** for consistency after compaction
- **Status line integration** for accurate model display
- Modular architecture for easy extension

### Limitations

- No curated model lists (auto-discover everything plus explicit models)
- No token budget tracking (providers don't expose limits)
- Without Laya or a local Ollama model, classification falls to price-capped cloud models, which receive the prompt text; with the cloud leg off and no local answer, a prompt that no earlier step decides (HINT, saved correction, compaction, short follow-up, cache) gets the `continue` category (routed to `standard`)

## Commands

| Command | Description |
|---------|-------------|
| `/router` | Show status of all model groups |
| `/router <group>` | Details for a specific group (e.g., `/router planning`) |
| `/router scan` | Re-scan models and GDPval scores |
| `/router classifier [days]` | Classifier summary from the decision log (stage mix, failures, latency) |
| `/router levels [filter]` | GDPval and capability scores per effort level that AA measured, by slug |
| `/router fresh [next step]` | Hand over to a fresh linked session with a handover summary (user-invoked) |
| `/router laya` | Laya status; `/router laya install` is the guided install, `serve` / `stop` start and end the sidecar |
| `/router corrections [list\|clear]` | Saved `HINT: category` corrections |
| `/router cost` | Audit-depth cost report from the router's own token accounting |
| `/router errors [n]` | Last n session errors (default 15, max 50) |
| `/router cooldowns [clear]` | Active rate-limit cooldowns; `clear` also resets model-health streaks |
| `/router config` | Guided settings menu in TUI mode; print/RPC mode has no dialogs, so it prints the overview and says why |
| `/router config show` | Config overview in every mode: sources, classifier chain, integrations, exclude rules, compaction state |
| `/router config set <path> <value>` | Write one classifier setting to the user layer (validated, applies now) |
| `/router config unset <path>` | Remove one classifier setting from the user layer |
| `/router config classifier` | Classifier settings in effect and the chain they produce |
| `/router config integrations` | Integration settings in effect and the command that switches each |
| `/router config exclude\|unexclude\|integration\|compaction` | Edit exclusions, integrations and the compaction flag in the user layer |
| `/router blocklist` | Models blocked after a permanent provider failure (reason, since, re-probe time) |
| `/router blocklist clear [ref]` | Unblock one model, or all (e.g. after fixing an API key) |

## Tools

| Tool | Description |
|------|-------------|
| `set_model_from_group` | Switch to the best model from a group |
| `resolve_model_group` | Preview what a group resolves to |
| `update_model_metrics` | Manually override model metrics |
| `bulk_read` | Answer a question about files via a cheap reader model without loading them into the session context |

## Additional Documentation

- **CLAUDE.md**: Specific information about Claude model support and claude-bridge integration
- **docs/how-routing-works.md** (GitHub: `docs/` in the repository): how models are found, filed into groups, how a prompt is classified and why one model is picked — start here
- **README.md**: Complete documentation with architecture, features, and configuration details
- **docs/architecture.md**: Detailed architecture documentation
- **docs/config-override.md**: Guide for custom configuration overrides
