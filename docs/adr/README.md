# Architecture Decision Records

This directory holds ADRs for non-trivial design decisions in the router —
especially ones where the "why not X instead" would otherwise be lost and
someone (very possibly future us) re-litigates the same trade-off from
scratch in a few months.

## When to write one

- Before starting a multi-day feature with more than one plausible design.
- When a decision has a real, documented alternative that was rejected —
  the rejection reason is the valuable part, not the decision itself.

Small, obviously-correct fixes (bug fixes, wiring gaps, config corrections)
don't need an ADR — a good commit message covers those. See `AGENTS.md` §5
for commit conventions.

## Format

Each ADR is a numbered file: `NNNN-title-in-kebab-case.md`, containing:

- **Status** — proposed / accepted / rejected / superseded
- **Context** — what problem exists, what's already in place
- **Decision Drivers** — the constraints that matter for THIS decision
  (single-user deployment, privacy, existing failure-recovery patterns, etc.)
- **Options Considered** — each with pros/cons, not just the winner
- **Decision** — which option, and why (the "why" is the point)
- **Consequences** — what this makes easier/harder going forward

## Index

- [0001 — Multi-label classification](0001-multi-label-classification.md)
- [0002 — Learning from user feedback](0002-learning-from-user-feedback.md)
- [0003 — Reject live subscription-usage-API querying](0003-reject-live-subscription-usage-api.md)
- [0004 — Use pi's `modelRegistry` for cloud classification fallback](0004-cloud-fallback-via-pi-modelregistry.md)
- [0005 — `registerProvider` replaces (not merges) — Ü1 guard design](0005-registerprovider-replaces-not-merges.md)
- [0006 — Probe-based discovery for classifier cloud fallback](0006-probe-based-classifier-fallback-discovery.md)
- [0007 — Task decomposition and delegation](0007-task-decomposition-and-delegation.md)
- [0008 — Learned model blocklist (auto-block from observed permanent failures)](0008-learned-model-blocklist.md)
- [0009 — Union-merge for `exclude.*` arrays; bundled classifier model as source of truth (classifier half superseded by 0025)](0009-exclude-union-merge-and-config-classifier-model.md)
- [0010 — One group-filter rule set for persist, live and display](0010-two-group-filter-pipelines.md)
- [0011 — Registry-first pricing, the free definition, and unknown-cost semantics](0011-registry-first-pricing-and-cost-semantics.md)
- [0012 — Model identity: slug resolution tiers and canonical cluster dedup](0012-model-identity-slug-resolution-and-dedup.md)
- [0013 — Failure classification and failover in stream orchestration](0013-failure-classification-and-failover.md)
- [0014 — HINT is the user's channel, MHINT is the router's; narration never feeds classification](0014-hint-channel-and-narration-hygiene.md)
- [0015 — Test architecture: regression-first suite, per-file state and home isolation](0015-test-architecture.md)
- [0016 — Local-provider watchdog for a wedged Ollama daemon](0016-local-provider-watchdog.md)
- [0017 — Bounded wait-for-short-reset instead of burning the candidate chain](0017-wait-for-short-reset.md)
- [0018 — HINT mechanism repair (pending root-cause analysis)](0018-hint-mechanism-repair.md)
- [0019 — Router 0.99.1 hardening: typed-model-preserving re-registration](0019-router-0.99.1-typed-model-preservation.md)
- [0020 — Migration to Pi built-in MCP (retiring pi-mcp-adapter)](0020-built-in-mcp-migration.md)
- [0021 — The router never registers models Pi does not know (removes the scan-union registration)](0021-no-scan-discovered-model-registration.md)
- [0022 — The router never reads or writes Pi's auth.json (full credential separation)](0022-router-never-touches-auth-json.md)
- [0023 — Tier routing restored: per-group GDPval cap and quality-equivalence window](0023-tier-routing-gdpval-cap-and-quality-window.md)
- [0024 — Task-type balancing: continuations inherit, category mapping configurable (proposed)](0024-task-type-balancing.md)
- [0025 — No hardcoded models: everything derives from the models Pi uses](0025-no-hardcoded-models.md)
- [0026 — One provider circuit breaker for local and cloud providers](0026-provider-circuit-breaker.md)
- [0027 — Classifier decision log: one record per classification, replay over re-simulation](0027-classifier-decision-log.md)
- [0029 — A stream that throws is provider-breaker evidence when its text says so (extends 0026)](0029-stream-threw-is-breaker-evidence.md)
- [0030 — Feedback-driven classification correction: first step (accepted for Option 1)](0030-feedback-correction-sequencing.md)
- [0031 — Withdraw multi-label classification (ADR 0001 is not pursued)](0031-withdraw-multi-label-classification.md)
- [0032 — Local-first classifier chain: Ollama answers first, cloud is the fallback](0032-local-first-classifier-chain.md)
- [0033 — Opt-in escalation of low-confidence local replies to the cloud chain](0033-opt-in-low-confidence-escalation.md)
- [0034 — One config surface: a classifier block, a key table, validated writes, a generated reference (accepted)](0034-config-surface.md)
- [0035 — An installed Laya leads the classifier chain; without it the standard chain runs (accepted)](0035-installed-laya-leads.md)
- [0036 — Laya has no confidence gate by default (accepted)](0036-laya-no-confidence-gate.md)
- [0037 — Drop the `<group>:use-static` variant and the keyword static classifier (accepted)](0037-drop-static-classifier-and-use-static-variant.md)
- [0038 — The effort level is a scoring dimension of one model identity, and the persisted group list stays level-independent (accepted)](0038-effort-level-as-scoring-dimension.md)
- [0039 — Effort-level values live in their own stores, not next to the plain keys (accepted)](0039-effort-levels-in-separate-stores.md)
- [0040 — Group floors and caps can be relative to the scored pool (accepted)](0040-group-floors-relative-to-the-pool.md)
- [0041 — A model without a GDPval row gets an estimate from its Briefcase column (accepted)](0041-estimate-gdpval-from-the-briefcase-column.md)
