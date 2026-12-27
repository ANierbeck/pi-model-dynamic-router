# Open CodeQL alerts on main

**Status:** fixes merged in PR #269 (`d6949f5`, 2026-12-27). Dismissals of #2, #6, #7, #8, #9 await the owner's go; #10 (PR scan of the same flow as #9) reported on PR #269.
done with red-first tests; dismissals of five alerts await the owner's go.

## Problem

Nine CodeQL alerts (`security-extended`, the `CodeQL` workflow) have been
open on `main` since 2026-12-11 and were never evaluated. AGENTS §10 named only
Dependabot and `npm audit`, and CodeQL is not a required check, so nothing
forced a read. Code-scanning is now part of §10 (commit `9a0f42d`).

## Solution

Each alert is read against the code and classified as a real defect, a real
but unreachable flow, or an intended flow. Real defects are fixed with a test
that fails first (§4). Intended and unreachable flows are proposed for
dismissal, and nothing is dismissed without the owner's go.

| # | Rule | Location (at `2cdac99`) | Verdict | Action |
| --- | --- | --- | --- | --- |
| 1 | stack-trace-exposure, medium | `laya-sidecar/src/server.ts` (`/classify` catch) | Real. The sidecar answered any failure with the internal error text, which can name local model paths. Localhost-only. | Fixed: `classifyFailure()`; detail to stderr, fixed string to the client. |
| 3 | file-system-race, high | `src/bulk-read.ts:261` | Real TOCTOU in the read guard: size decided from `stat(path)`, text read from `readFileSync(path)`. Low impact (a cost guard, not a security boundary). | Fixed: one descriptor (`openSync` with `O_NONBLOCK`, `fstatSync`, `readFileSync(fd)`). |
| 4 | file-system-race, high | `src/logger.ts:103` | Real. Another Pi session rotating the same log between `existsSync` and `statSync` threw and could lose the line. | Fixed: `currentSize()` treats ENOENT as 0; rotation renames ignore ENOENT. |
| 5 | file-system-race, high | `src/logger.ts:111` | Same sink as #4 and the same race in `rotate()`. | Fixed with #4. |
| 9 | http-to-file-access, medium | `src/logger.ts:111` (now `:136`; PR scan also reported it as #10) | Provider error text reaches the log. Real impact: a line break in that text forged a second log record. The write itself is intended. | Fixed: line breaks escaped before the write. The alert stays open until dismissed, because the flow is intended. |
| 2 | file-system-race, high | `laya-sidecar/src/laya/providers.ts:519` (vendored) | Unreachable. The digest branch runs only when `expectedSha256` is passed; the sidecar never passes it (`classify.ts` calls `Agent.load(dir, {localDir})`). | Dismissal proposed. Vendored file not edited (AGENTS §10). |
| 7 | http-to-file-access, medium | `laya-sidecar/src/laya/providers.ts:379` (vendored) | Unreachable. The download loop runs only when the model directory does not exist; `openClassifier` refuses an incomplete directory before loading. `no-network.test.mjs` pins the sidecar's own sources. | Dismissal proposed. |
| 6 | file-access-to-http, medium | `src/laya-model-install.ts:426` | Intended. The installer fetches the asset URLs of the manifest it was given (shipped, or `--manifest`); `baseUrlProblem` allows only https, file: and loopback http. | Dismissal proposed. |
| 8 | http-to-file-access, medium | `src/laya-model-install.ts:354` | Intended. The install record is written inside the install directory (`inside()` guards paths) from manifest data. | Dismissal proposed. |

## Open decisions

1. **Dismiss #2, #6, #7, #8** as unreachable or intended, with the reasons
   above (owner's go required, AGENTS §10).
2. **Dismiss #9** after the line-break fix, as an intended write (owner's go).
3. **Vendored code:** #2 and #7 stay in `laya-sidecar/src/laya/`. If the owner
   prefers to remove the unreachable branches, that is an edit to upstream code
   and belongs in its own plan.

## Verified against

- Main `2cdac99`; alert list read from the code-scanning API on 2026-12-27.
- Reachability of #2 and #7 read from `laya-sidecar/src/classify.ts`,
  `laya-sidecar/src/laya/agent.ts` (`loadNodeBundle` / `createNodeProvider`
  call sites) and `laya-sidecar/src/laya/providers.ts` (`loadNodeBundle`
  download branch).
- Not checked: whether CodeQL closes #1, #3, #4 and #5 on the scan of main
  after the merge. Re-check after the next scan.
