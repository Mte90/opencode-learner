# opencode-learner — design

Status: P0 (validation slice) · 2026-12-10

## Purpose

Turn the local OpenCode session history (both schema generations) into two recurring artifacts:

1. a **model board** — an honest, incident-filtered "which model is better at which agent role" ranking, and
2. a **capped lesson list** — behavior lessons for the human operator, each with evidence and a metric that must move.

Cost dashboards, session viewers, and memory injection already exist elsewhere; this project does none of those (see Prior art).

## The database

`~/.local/share/opencode/opencode.db` → symlink to `/media/mte90/Doh-cker/opencode/opencode.db` (14.19 GB, live WAL). One database holds both generations:

| Generation | Tables | Rows |
|---|---|---|
| v1 | session / message / part | 1,130 / 68,438 / 312,459 |
| v2 | session_v2 / session_message / session_part / event | 1,481 / 94,488 / 71,969 / 830,707 |

Facts that shape the design:

- Session ids join across generations, but the v2 projection is **lossy** (November: 43,034 of 48,378 v1 messages projected) → read v1 tables for 1.x sessions and v2 tables for 2.x sessions; never trust one table to cover everything.
- History starts 2026-08-11 (earlier rows purged; 39 Jan–Feb 2026 JSON file sessions under `storage/session/` are not in the DB).
- Full-table JSON scans take ~20+ minutes on this storage → the extractor must be **incremental** (cursor on `time_updated` per session, using the existing `(session_id, seq)` indexes).
- v2 error types are namespaced (`provider.*`, `tool.*`, `aborted`) → provider incidents are separable from model failures. HTTP status codes exist only inside `error.message` text; v1 `APIError` is one undifferentiated bucket.
- **No outcome label exists.** Proxies: `session_v2.idle_outcome` (sparse: 42 succeeded / 3 failed / 1 interrupted on root sessions), user corrections (consecutive user messages), mid-session model switches (159 in root sessions; 122 after a user message, 34 after an error), aborts, reverts. P0 measures how good these proxies are.
- The v2 `session.retry` plugin hook sees `error.status` at failure time — the forward-capture fix for the status-code gap (P2).

## Prior art (verified 2026-12-10 via npm / PyPI / GitHub APIs)

| Tool | Does | Lessons | Model quality |
|---|---|---|---|
| @tim_hilde/opencode-insights | `/insights` plugin → LLM-generated HTML report | LLM-only, no outcome labels | no |
| opencode-usage-insights (hugobatista) | per-turn cost, latency p50/90/99 by model | no | latency only |
| ccusage / opencode-usage / opencode-db | cost analytics, browsing, export | no | no |
| claude-mem | observation capture → context injection | no outcome signal | no |

Gap: no tool does outcome-grounded lessons, per-model quality comparison from personal history, provider-incident filtering, or a write-back loop with re-measurement. (A research lane's claim of a tool named `rchardx/opencode-usage` was checked and does not exist — 404 on PyPI and GitHub.)

## Architecture

```mermaid
flowchart LR
  A[("opencode.db 14 GB<br/>v1+v2, readonly URI")] -->|incremental cursor| B[extractor]
  B --> C[("learner.db<br/>facts · events · switch pairs · labels")]
  D["your ratings<br/>/learn rate"] --> C
  C --> E["metrics per role×model<br/>incident filter · BT on switches"]
  C --> F["contrast sets<br/>fail vs success · switch pairs"]
  E --> G["distiller: candidate lessons<br/>claim + evidence + change + metric"]
  F --> G
  G --> H["curation: dedupe vs AGENTS.md<br/>+ Magic Context, cap-aware"]
  H --> I["review queue → you approve"]
  I --> J["write-back: AGENTS.md /<br/>routing / skill"]
  J --> K["re-measure after N sessions<br/>metric moved? keep : retire"]
  K -.-> C
```

## Components (P1)

- **extractor** (bun + `bun:sqlite`, readonly): dual-generation reader with an incremental cursor → `learner.db`.
- **learner.db**: compact derived store (session facts, turn events, switch pairs, labels). No transcript copies.
- **incident filter**: `provider.error` / `provider.transport` / `provider.no-route` excluded from model scoring and from lesson mining; 429/5xx parsed from v1 `error.message` locally, never printed.
- **model board**: per (agent role, model) metrics + Bradley-Terry on deliberate switches + bootstrap CIs + "insufficient data" verdicts below ~20 pairs.
- **distiller**: LLM over contrast sets (same role, different outcome; switch pairs; correction clusters) → candidate lessons.
- **curation**: dedupe against the global AGENTS.md and Magic Context memories; cap-aware — each lesson names the rule it merges or replaces.
- **review queue → write-back** (AGENTS.md / routing / skill) → re-measure after N sessions; a lesson whose metric did not move is retired.

## Lesson format

`claim · evidence (counts, effect size, session ids) · proposed change · metric that must move · expiry`

## Metric definitions

- **correction**: a user message immediately following another user message; attributed to the model of the assistant message being answered.
- **complaint-after-error**: a user message immediately following an assistant message that ended in an error.
- **switch**: model change between consecutive assistant messages of one session; context = after-error / after-user / other.
- **thrash**: the same tool failing twice or more in a row within a session.
- **error classes**: incident / config / model / user-abort / context-overflow / v1-unsplit / tool-exec / unknown.

## Phases

- **P0 (this)**: probe + report + rating appendix; go/no-go = proxy precision on ≥15 hand-rated root sessions (≥ 0.7 → P1).
- **P1**: skill + extractor + `learner.db` + `/learn` report + retrospective rating.
- **P2**: plugin hooks (`session.retry`, `permission.evaluate`, `experimental.push.send`, `session.prompt`).
- **P3 (optional)**: publish the dual-generation DB reader as a library.

## Risks

- Proxies mismeasure (switches can be cost-driven; aborts can mean "done") → P0 labels decide.
- Small per-cell samples → role-level aggregation, confidence intervals, insufficient-data verdicts.
- Schema churn (15 drizzle migrations since June) → version probe with loud degradation.
- Lesson bloat → cap-aware curation, metric-or-retire.
- Privacy → readonly URI; no transcript copies; reports carry counts and ids — plus session titles in the rating appendix, so keep this repository private.
