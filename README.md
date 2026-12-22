# opencode-learner
[![License](https://img.shields.io/badge/License-GPL%20v3-blue.svg)](http://www.gnu.org/licenses/gpl-3.0)   

Reads the local OpenCode session database — both the v1 and v2 schema generations — and turns your own history into: an honest per-role model ranking (provider incidents filtered out), human-readable lessons on how to drive the agents better, oh-my-opencode-slim configuration suggestions with specific subagent proposals, and OpenCode next steps grounded in the official docs — including the exact AGENTS.md edits to adopt.

## What it does

`opencode-learner/probe.ts` opens the OpenCode database read-only and computes, per agent role and model: correction and complaint rates, error classes (provider incidents separated from model failures and user aborts), mid-session model switches (deliberate vs automated), tool-failure taxonomies, thrash (same tool failing twice in a row), and outcome coverage. `opencode-learner/fetch-docs.ts` downloads the official OpenCode docs as Markdown into `opencode-learner/references/opencode-docs/` (source of truth: `opencode.ai/docs/llms.txt`), so the report's OpenCode suggestions are grounded in the current documentation, read locally. The lessons report distills all of it into recommendations — which model for which role, how to brief agents, what to change in configuration — each backed by evidence from the mined sessions.

Both schema generations live in one database: v1 tables (`session`/`message`/`part`) and v2 tables (`session_v2`/`session_message`/`session_part`). Session ids join across generations, but the v2 projection is lossy, so readers must take v1 rows for 1.x sessions and v2 rows for 2.x sessions. Recorded history starts 2026-08-11.

## Setup

Requires [bun](https://bun.sh) (any recent 1.x). No other dependencies — the probe uses `bun:sqlite`.

The database is expected at `~/.local/share/opencode/opencode.db` (the default OpenCode location; on this machine it symlinks to external storage). Override with the `OPENCODE_DB` environment variable if needed.

## Usage

```
bun opencode-learner/probe.ts               # full scan → reports/p0-<date>.md
bun opencode-learner/probe.ts out.md --smoke # quick partial run (first 5000 rows per scan)
bun opencode-learner/fetch-docs.ts          # download / refresh the local OpenCode docs copy
```

A full run over a 13 GB database takes roughly 10–15 minutes; the smoke mode finishes in seconds and is enough to sanity-check changes to the script. Every access is read-only (`readonly: true`, URI `mode=ro`) — the probe never writes to the OpenCode database, never runs VACUUM or checkpoints, and stores no transcript copies.

Reports land in `reports/` (local-only, git-ignored). The metrics report is generated; the lessons report is hand-curated from it, with required sections in order: what to change, model ranking per role, agent rules, AGENTS.md edits, oh-my-opencode-slim configuration with subagent proposals, brief habits, and OpenCode next steps. Style rules: readable prose for the owner, no provenance or process meta, at most two tables, and cost kept as background evidence rather than its own section.

## Conventions

The reports contain session titles, ids, and short fragments from your own history — treat this repository as private and do not publish it as-is.

The skill is deployed as a real copy (not a link) at `~/.config/opencode/skills/opencode-learner/`; after editing anything under `opencode-learner/`, copy it over: `cp -r opencode-learner/. ~/.config/opencode/skills/opencode-learner/`.

Metric definitions, report style rules, and data facts live in the skill itself (`opencode-learner/SKILL.md`), so the deployed copy carries everything it needs. Everything is committed locally; nothing leaves the machine.
