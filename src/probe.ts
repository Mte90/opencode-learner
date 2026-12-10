#!/usr/bin/env bun
// opencode-learner — P0 probe. See docs/design.md.
//
// Reads the local OpenCode session database READ-ONLY and writes a Markdown
// metrics report: data coverage, incident-vs-model error classification,
// per-agent/per-model boards, mid-session model switches, correction and
// thrash proxies, outcome coverage, and a rating appendix of recent root
// sessions.
//
// Privacy: the report contains no message text, prompts, code, or project
// paths — only ids, counts, model/provider ids, agent names, error type
// names, and session titles in the rating appendix. The reports directory is
// for the database owner only; do not publish this repository.
//
// Usage:
//   bun src/probe.ts [output.md] [--smoke]
// Environment:
//   OPENCODE_DB  override the database path (default ~/.local/share/opencode/opencode.db)

import { Database } from "bun:sqlite";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";

const SMOKE = process.argv.includes("--smoke");
const DB_PATH = process.env.OPENCODE_DB ?? `${homedir()}/.local/share/opencode/opencode.db`;
const OUT =
  process.argv.slice(2).find((a) => a.endsWith(".md")) ??
  `reports/p0-${new Date().toISOString().slice(0, 10)}.md`;

type ErrClass =
  | "incident"
  | "config"
  | "model"
  | "user-abort"
  | "context"
  | "v1-unsplit"
  | "tool-exec"
  | "unknown";
const ERR_CLASSES: ErrClass[] = [
  "incident", "config", "model", "user-abort", "context", "v1-unsplit", "tool-exec", "unknown",
];

function parseJson(v: unknown): any {
  if (v == null) return null;
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

function modelLabel(rawModel: unknown, rawModelID: unknown, rawProviderID: unknown): string | null {
  const m = parseJson(rawModel);
  if (m && typeof m === "object") {
    if (typeof m.id === "string") {
      const variant = typeof m.variant === "string" ? `#${m.variant}` : "";
      return `${typeof m.providerID === "string" ? m.providerID : "?"}/${m.id}${variant}`;
    }
    return null;
  }
  if (typeof m === "string" && m.length > 0) return m;
  if (typeof rawModelID === "string" && rawModelID.length > 0) {
    return `${typeof rawProviderID === "string" ? rawProviderID : "?"}/${rawModelID}`;
  }
  return null;
}

function classifyMessageError(raw: unknown): ErrClass | null {
  const e = parseJson(raw);
  if (e == null) return null;
  if (typeof e !== "object") return "unknown";
  if (typeof e.type === "string") {
    switch (e.type) {
      case "aborted":
        return "user-abort";
      case "provider.error":
      case "provider.transport":
      case "provider.no-route":
        return "incident";
      case "provider.auth":
      case "provider.invalid-request":
        return "config";
      case "provider.invalid-output":
      case "tool.input-json":
      case "tool.input-incomplete":
        return "model";
      default:
        return "unknown";
    }
  }
  if (typeof e.name === "string") {
    switch (e.name) {
      case "MessageAbortedError":
        return "user-abort";
      case "APIError":
        return "v1-unsplit";
      case "ContextOverflowError":
        return "context";
      default:
        return "unknown";
    }
  }
  return "unknown";
}

function classifyPartError(e: any): ErrClass {
  const t = typeof e?.type === "string" ? e.type : typeof e?.name === "string" ? e.name : "";
  switch (t) {
    case "tool.execution":
      return "tool-exec";
    case "tool.input-json":
    case "tool.input-incomplete":
      return "model";
    case "provider.transport":
    case "provider.error":
    case "provider.no-route":
      return "incident";
    case "aborted":
      return "user-abort";
    default:
      return "unknown";
  }
}

const esc = (s: unknown): string =>
  String(s ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();

function table(headers: string[], rows: (string | number)[][]): string {
  const head = `| ${headers.join(" | ")} |`;
  const sep = `| ${headers.map(() => "---").join(" | ")} |`;
  const body = rows.map((r) => `| ${r.map((c) => esc(c)).join(" | ")} |`).join("\n");
  return body ? [head, sep, body].join("\n") : [head, sep, "_no rows_"].join("\n");
}

const pct = (num: number, den: number): string => (den === 0 ? "—" : `${((100 * num) / den).toFixed(1)}%`);
const gb = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(2)} GB`;
const money = (n: number): string => n.toFixed(2);
const month = (ms: number): string => new Date(ms).toISOString().slice(0, 7);
const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Open the database read-only and sanity-check the schema generation.
// ---------------------------------------------------------------------------
const db = new Database(DB_PATH, { readonly: true, create: false });
const tables = new Set(
  (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[]).map((r) => r.name),
);
for (const t of ["session_v2", "session_message", "session_part"]) {
  if (!tables.has(t)) {
    throw new Error(`Expected table '${t}' is missing in ${DB_PATH} — unexpected schema generation.`);
  }
}
const count = (t: string): number => (db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as any).c as number;

console.log(`DB: ${DB_PATH} (${gb(statSync(DB_PATH).size)}), read-only`);
console.log(`rows: session_v2=${count("session_v2")} session_message=${count("session_message")} session_part=${count("session_part")}`);

// ---------------------------------------------------------------------------
// Sessions (cheap columns only; covers both eras through the v2 projection).
// ---------------------------------------------------------------------------
interface Sess {
  id: string;
  parent_id: string | null;
  agent: string;
  model: string;
  time_created: number;
  time_updated: number;
  cost: number;
  tokens: number;
  outcome: string;
  title: string | null;
}
const sessions = new Map<string, Sess>();
for (const r of db
  .prepare(
    `SELECT id, parent_id, agent, model, time_created, time_updated, cost,
            tokens_input, tokens_output, tokens_cache_read, tokens_cache_write,
            idle_outcome, title
     FROM session_v2`,
  )
  .all() as any[]) {
  sessions.set(r.id, {
    id: r.id,
    parent_id: r.parent_id,
    agent: typeof r.agent === "string" && r.agent ? r.agent : "(none)",
    model: modelLabel(r.model, null, null) ?? "(none)",
    time_created: r.time_created,
    time_updated: r.time_updated,
    cost: typeof r.cost === "number" ? r.cost : 0,
    tokens:
      (r.tokens_input || 0) + (r.tokens_output || 0) + (r.tokens_cache_read || 0) + (r.tokens_cache_write || 0),
    outcome: typeof r.idle_outcome === "string" ? r.idle_outcome : "(none)",
    title: typeof r.title === "string" ? r.title : null,
  });
}
console.log(`sessions loaded: ${sessions.size}`);

// Session-level board: agent × designated model.
interface BoardA {
  sessions: number;
  root: number;
  child: number;
  cost: number;
  tokens: number;
  out: Record<string, number>;
}
const boardA = new Map<string, BoardA>();
const boardAKey = (agent: string, model: string) => `${agent}\t${model}`;
for (const s of sessions.values()) {
  const k = boardAKey(s.agent, s.model);
  let b = boardA.get(k);
  if (!b) {
    b = { sessions: 0, root: 0, child: 0, cost: 0, tokens: 0, out: {} };
    boardA.set(k, b);
  }
  b.sessions++;
  if (s.parent_id) b.child++;
  else b.root++;
  b.cost += s.cost;
  b.tokens += s.tokens;
  b.out[s.outcome] = (b.out[s.outcome] ?? 0) + 1;
}

// ---------------------------------------------------------------------------
// Message scan (the heavy part): one pass over session_message.
// ---------------------------------------------------------------------------
interface MsgRow {
  session_id: string;
  seq: number;
  type: string;
  time: number;
  model: string | null;
  err: ErrClass | null;
}
interface ModelAgg {
  msgs: number;
  err: Record<ErrClass, number>;
  corrections: number;
  complaints: number;
}
const zeroErr = (): Record<ErrClass, number> => {
  const o = {} as Record<ErrClass, number>;
  for (const c of ERR_CLASSES) o[c] = 0;
  return o;
};
const perAgentModel = new Map<string, ModelAgg>();
const aggFor = (agent: string, model: string): ModelAgg => {
  const k = `${agent}\t${model}`;
  let a = perAgentModel.get(k);
  if (!a) {
    a = { msgs: 0, err: zeroErr(), corrections: 0, complaints: 0 };
    perAgentModel.set(k, a);
  }
  return a;
};

interface SwitchEvent {
  session: string;
  agent: string;
  isRoot: boolean;
  from: string;
  to: string;
  after: "error" | "user" | "other";
}
const switchEvents: SwitchEvent[] = [];

interface SessionStats {
  user: number;
  asst: number;
  corrections: number;
  complaints: number;
  errTotal: number;
  errExcl: number;
  models: Map<string, number>;
  dominant: string | null;
}
const sessionStats = new Map<string, SessionStats>();
const msgErrTotals = zeroErr();
const msgsPerMonth = new Map<string, { user: number; asst: number }>();
let totalUser = 0;
let totalAsst = 0;
let totalCorrections = 0;
let totalComplaints = 0;
let unlabeledAsst = 0;

{ // one pass over session_message (LIMIT only in smoke mode)
  const LIMIT = SMOKE ? " LIMIT 5000" : "";
  const stmt = db.prepare(
    `SELECT session_id, seq, type, time_created,
            json_extract(data, '$.model', '$.error', '$.modelID', '$.providerID') AS x
     FROM session_message${LIMIT}`,
  );
  const bySession = new Map<string, MsgRow[]>();
  let scanned = 0;
  for (const r of stmt.iterate() as any) {
    const x = parseJson(r.x);
    const arr = Array.isArray(x) ? x : [x, null, null, null];
    const model =
      r.type === "assistant" ? modelLabel(arr[0], arr[2], arr[3]) : null;
    const err = r.type === "assistant" ? classifyMessageError(arr[1]) : null;
    const row: MsgRow = {
      session_id: r.session_id,
      seq: r.seq,
      type: r.type,
      time: r.time_created,
      model,
      err,
    };
    let list = bySession.get(r.session_id);
    if (!list) {
      list = [];
      bySession.set(r.session_id, list);
    }
    list.push(row);
    scanned++;
    if (scanned % 20000 === 0) console.log(`  messages scanned: ${scanned}`);
  }
  console.log(`messages scanned: ${scanned}`);

  for (const [sid, rows] of bySession) {
    rows.sort((a, b) => a.seq - b.seq);
    const s = sessions.get(sid);
    const agent = s?.agent ?? "(orphan)";
    const stats: SessionStats = {
      user: 0, asst: 0, corrections: 0, complaints: 0, errTotal: 0, errExcl: 0,
      models: new Map(), dominant: null,
    };
    let lastType: string | null = null;
    let lastModel: string | null = null;
    let lastErr: ErrClass | null = null;
    let userSinceAsst = false;
    for (const m of rows) {
      const mo = month(m.time);
      let mp = msgsPerMonth.get(mo);
      if (!mp) {
        mp = { user: 0, asst: 0 };
        msgsPerMonth.set(mo, mp);
      }
      if (m.type === "assistant") {
        totalAsst++;
        stats.asst++;
        mp.asst++;
        if (m.err) msgErrTotals[m.err]++;
        stats.errTotal += m.err ? 1 : 0;
        if (m.err && m.err !== "incident" && m.err !== "user-abort") stats.errExcl++;
        if (m.model) {
          stats.models.set(m.model, (stats.models.get(m.model) ?? 0) + 1);
          const a = aggFor(agent, m.model);
          a.msgs++;
          if (m.err) a.err[m.err]++;
        } else {
          unlabeledAsst++;
        }
        if (lastModel && m.model && m.model !== lastModel) {
          switchEvents.push({
            session: sid,
            agent,
            isRoot: !s?.parent_id,
            from: lastModel,
            to: m.model,
            after: lastErr ? "error" : userSinceAsst ? "user" : "other",
          });
        }
        lastModel = m.model ?? lastModel;
        lastErr = m.err;
        userSinceAsst = false;
        lastType = "assistant";
      } else if (m.type === "user") {
        totalUser++;
        stats.user++;
        mp.user++;
        if (lastType === "user") {
          totalCorrections++;
          stats.corrections++;
          if (lastModel) aggFor(agent, lastModel).corrections++;
        }
        if (lastType === "assistant" && lastErr) {
          totalComplaints++;
          stats.complaints++;
          if (lastModel) aggFor(agent, lastModel).complaints++;
        }
        userSinceAsst = true;
        lastType = "user";
      } else {
        lastType = m.type;
      }
    }
    let best: string | null = null;
    let bestN = 0;
    for (const [m2, n2] of stats.models) {
      if (n2 > bestN) {
        best = m2;
        bestN = n2;
      }
    }
    stats.dominant = best;
    sessionStats.set(sid, stats);
  }
}

// ---------------------------------------------------------------------------
// Tool-part scan: errors, per-tool counts, thrash (repeat failures).
// ---------------------------------------------------------------------------
interface ToolRow {
  session_id: string;
  time: number;
  tool: string;
  status: string | null;
  err: ErrClass | null;
}
const toolStats = new Map<string, { calls: number; errors: number; repeat: number }>();
const thrashByAgentModel = new Map<string, number>();
const partErrTotals = zeroErr();
let toolCalls = 0;
let toolErrors = 0;
let thrashSteps = 0;
{
  const LIMIT = SMOKE ? " LIMIT 5000" : "";
  const stmt = db.prepare(
    `SELECT session_id, time_created, json_extract(data, '$.name', '$.state') AS x
     FROM session_part WHERE type='tool'${LIMIT}`,
  );
  const bySession = new Map<string, ToolRow[]>();
  for (const r of stmt.iterate() as any) {
    const x = parseJson(r.x);
    const arr = Array.isArray(x) ? x : [x, null];
    const tool = typeof arr[0] === "string" && arr[0] ? arr[0] : "(unnamed)";
    const state = arr[1] && typeof arr[1] === "object" ? arr[1] : null;
    const status = typeof state?.status === "string" ? state.status : null;
    const err = status === "error" ? classifyPartError(state?.error ?? null) : null;
    const row: ToolRow = { session_id: r.session_id, time: r.time_created, tool, status, err };
    let list = bySession.get(r.session_id);
    if (!list) {
      list = [];
      bySession.set(r.session_id, list);
    }
    list.push(row);
  }
  for (const [sid, rows] of bySession) {
    rows.sort((a, b) => a.time - b.time);
    const s = sessions.get(sid);
    const stats = sessionStats.get(sid);
    let prevTool: string | null = null;
    let prevWasError = false;
    for (const r of rows) {
      let ts = toolStats.get(r.tool);
      if (!ts) {
        ts = { calls: 0, errors: 0, repeat: 0 };
        toolStats.set(r.tool, ts);
      }
      ts.calls++;
      toolCalls++;
      const isErr = r.status === "error";
      if (isErr) {
        ts.errors++;
        toolErrors++;
        partErrTotals[r.err ?? "unknown"]++;
        if (prevWasError && prevTool === r.tool) {
          ts.repeat++;
          thrashSteps++;
          if (s && stats?.dominant) {
            const k = `${s.agent}\t${stats.dominant}`;
            thrashByAgentModel.set(k, (thrashByAgentModel.get(k) ?? 0) + 1);
          }
        }
      }
      prevTool = r.tool;
      prevWasError = isErr;
    }
  }
  console.log(`tool parts scanned: ${toolCalls} (errors: ${toolErrors}, thrash steps: ${thrashSteps})`);
}

// ---------------------------------------------------------------------------
// Report assembly.
// ---------------------------------------------------------------------------
const L: string[] = [];
L.push(`# opencode-learner — P0 metrics report`);
L.push("");
L.push(
  `Generated ${new Date().toISOString()} · mode: ${SMOKE ? "SMOKE (partial data, first 5000 rows per scan)" : "FULL"} · database \`${DB_PATH}\` (${gb(statSync(DB_PATH).size)}, read-only)`,
);
L.push("");
L.push(`> Private: contains session titles and model usage from your own history. Do not publish this file or the reports directory.`);
L.push("");
L.push(`## 1. Data coverage`);
L.push("");
L.push(
  table(
    ["fact", "value"],
    [
      ["sessions (session_v2)", count("session_v2")],
      ["messages (session_message)", count("session_message")],
      ["parts (session_part)", count("session_part")],
      ["root / child sessions", `${[...sessions.values()].filter((s) => !s.parent_id).length} / ${[...sessions.values()].filter((s) => s.parent_id).length}`],
      ["history start (session)", day(Math.min(...[...sessions.values()].map((s) => s.time_created)))],
      ["assistant messages with no model label", unlabeledAsst],
      ["user / assistant messages scanned", `${totalUser} / ${totalAsst}`],
      ["corrections (consecutive user messages)", totalCorrections],
      ["complaints right after an errored assistant message", totalComplaints],
    ],
  ),
);
L.push("");
{
  const months = [...new Set([...sessions.values()].map((s) => month(s.time_created)))]
    .filter((m) => m >= "2026")
    .sort();
  const rows = months.map((m) => {
    const ss = [...sessions.values()].filter((s) => month(s.time_created) === m);
    const mp = msgsPerMonth.get(m);
    return [
      m,
      ss.filter((s) => !s.parent_id).length,
      ss.filter((s) => s.parent_id).length,
      mp ? `${mp.user} / ${mp.asst}` : "—",
    ] as (string | number)[];
  });
  L.push(`### Sessions and messages per month`);
  L.push("");
  L.push(table(["month", "root sessions", "child sessions", "user / assistant msgs"], rows));
}
L.push("");
L.push(`## 2. Message-level errors by class (incident filter baseline)`);
L.push("");
{
  const total = ERR_CLASSES.reduce((n, c) => n + msgErrTotals[c], 0);
  const rows = ERR_CLASSES.map(
    (c) => [c, msgErrTotals[c], pct(msgErrTotals[c], total)] as (string | number)[],
  );
  rows.push(["total", total, "100.0%"]);
  L.push(table(["class", "count", "share"], rows));
}
L.push("");
L.push(
  `Classes: **incident** = provider.error/transport/no-route (excluded from model scoring) · **config** = provider.auth/invalid-request · **model** = invalid-output, tool.input-json, tool.input-incomplete · **user-abort** = aborted · **context** = ContextOverflowError · **v1-unsplit** = v1 APIError (cannot split without error text) · **unknown** = unclassified.`,
);
L.push("");
L.push(`## 3. Tool-part errors by class`);
L.push("");
{
  const total = ERR_CLASSES.reduce((n, c) => n + partErrTotals[c], 0);
  const rows = ERR_CLASSES.filter((c) => partErrTotals[c] > 0).map(
    (c) => [c, partErrTotals[c], pct(partErrTotals[c], total)] as (string | number)[],
  );
  rows.push(["total", total, "100.0%"]);
  L.push(table(["class", "count", "share"], rows));
}
L.push("");
L.push(`## 4. Session board — per agent × designated model (session-level columns)`);
L.push("");
{
  const rows = [...boardA.entries()]
    .map(([k, b]) => {
      const [agent, model] = k.split("\t");
      return { agent, model, b };
    })
    .sort((x, y) => y.b.sessions - x.b.sessions);
  L.push(
    table(
      ["agent", "model", "sessions", "root", "child", "cost Σ", "tokens Σ", "succeeded", "failed", "interrupted", "no outcome"],
      rows.map((r) => [
        r.agent,
        r.model,
        r.b.sessions,
        r.b.root,
        r.b.child,
        money(r.b.cost),
        r.b.tokens,
        r.b.out["succeeded"] ?? 0,
        r.b.out["failed"] ?? 0,
        r.b.out["interrupted"] ?? 0,
        r.b.out["(none)"] ?? 0,
      ]),
    ),
  );
}
L.push("");
L.push(`## 5. Message-level board — per agent × model of the assistant message (≥30 assistant msgs)`);
L.push("");
{
  const rows = [...perAgentModel.entries()]
    .map(([k, a]) => {
      const [agent, model] = k.split("\t");
      return { agent, model, a };
    })
    .filter((r) => r.a.msgs >= 30)
    .sort((x, y) => (x.agent === y.agent ? y.a.msgs - x.a.msgs : x.agent.localeCompare(y.agent)));
  const errCols = (a: ModelAgg) =>
    (["incident", "config", "model", "user-abort", "v1-unsplit", "unknown"] as ErrClass[]).map((c) => a.err[c]);
  L.push(
    table(
      ["agent", "model", "asst msgs", "err incident", "err config", "err model", "err abort", "err v1-unsplit", "err unknown", "corrections", "corr/100", "complaints", "fail rate/100"],
      rows.map((r) => {
        const errTotal = ERR_CLASSES.reduce((n, c) => n + r.a.err[c], 0);
        const excl = errTotal - r.a.err["incident"] - r.a.err["user-abort"];
        return [
          r.agent, r.model, r.a.msgs, ...errCols(r.a),
          r.a.corrections, pct(r.a.corrections, r.a.msgs), r.a.complaints, pct(excl, r.a.msgs),
        ];
      }),
    ),
  );
  L.push("");
  L.push(
    `fail rate/100 = (all errors − incident − user-abort) per 100 assistant messages. Corrections and complaints are attributed to the model of the assistant message being answered.`,
  );
}
L.push("");
L.push(`## 6. Mid-session model switches`);
L.push("");
{
  const afterUser = switchEvents.filter((e) => e.after === "user").length;
  const afterError = switchEvents.filter((e) => e.after === "error").length;
  const afterOther = switchEvents.filter((e) => e.after === "other").length;
  L.push(
    `Total switches: **${switchEvents.length}** in ${new Set(switchEvents.map((e) => e.session)).size} sessions — after a user message: ${afterUser}, after an error: ${afterError}, other (no user message in between): ${afterOther}.`,
  );
  L.push("");
  const pairs = new Map<string, { n: number; user: number; error: number; other: number }>();
  for (const e of switchEvents) {
    const k = `${e.from} → ${e.to}`;
    let p = pairs.get(k);
    if (!p) {
      p = { n: 0, user: 0, error: 0, other: 0 };
      pairs.set(k, p);
    }
    p.n++;
    p[e.after]++;
  }
  const topPairs = [...pairs.entries()].sort((x, y) => y[1].n - x[1].n).slice(0, 15);
  L.push(`### Top switch pairs`);
  L.push("");
  L.push(
    table(
      ["from → to", "count", "after user", "after error", "other"],
      topPairs.map(([k, p]) => [k, p.n, p.user, p.error, p.other]),
    ),
  );
  L.push("");
  const byAgent = new Map<string, { root: number; child: number }>();
  for (const e of switchEvents) {
    const a = byAgent.get(e.agent) ?? { root: 0, child: 0 };
    if (e.isRoot) a.root++;
    else a.child++;
    byAgent.set(e.agent, a);
  }
  L.push(`### Switches per agent (root / child sessions)`);
  L.push("");
  L.push(
    table(
      ["agent", "root", "child"],
      [...byAgent.entries()].sort((x, y) => y[1].root + y[1].child - (x[1].root + x[1].child)).map(([k, v]) => [k, v.root, v.child]),
    ),
  );
}
L.push("");
L.push(`## 7. Thrash — same tool failing twice or more in a row`);
L.push("");
{
  const top = [...toolStats.entries()].sort((x, y) => y[1].errors - x[1].errors).slice(0, 10);
  L.push(
    table(
      ["tool", "calls", "errors", "repeat-failure steps"],
      top.map(([k, v]) => [k, v.calls, v.errors, v.repeat]),
    ),
  );
  L.push("");
  const am = [...thrashByAgentModel.entries()].sort((x, y) => y[1] - x[1]).slice(0, 10);
  L.push(`### Repeat failures per agent × dominant model (top 10)`);
  L.push("");
  L.push(table(["agent", "model", "repeat-failure steps"], am.map(([k, v]) => [...k.split("\t"), v] as (string | number)[])));
}
L.push("");
L.push(`## 8. Outcome coverage (session_v2.idle_outcome)`);
L.push("");
{
  const outcomes = ["succeeded", "failed", "interrupted", "(none)"];
  const rows: (string | number)[][] = [];
  for (const isRoot of [true, false]) {
    const ss = [...sessions.values()].filter((s) => !s.parent_id === isRoot);
    const row: (string | number)[] = [isRoot ? "root" : "child"];
    for (const o of outcomes) row.push(ss.filter((s) => s.outcome === o).length);
    rows.push(row);
  }
  L.push(table(["session kind", ...outcomes], rows));
}
L.push("");
L.push(`## 9. Rating appendix — 15 most recent root sessions (for the P0 validation)`);
L.push("");
{
  const roots = [...sessions.values()]
    .filter((s) => !s.parent_id)
    .sort((a, b) => b.time_updated - a.time_updated)
    .slice(0, 15);
  L.push(
    table(
      ["date", "session", "title", "main model", "turns", "corr", "errs*", "outcome", "cost"],
      roots.map((s) => {
        const st = sessionStats.get(s.id);
        return [
          day(s.time_updated),
          s.id.slice(0, 14),
          (s.title ?? "").slice(0, 60),
          st?.dominant ?? s.model,
          st?.asst ?? "—",
          st?.corrections ?? "—",
          st?.errExcl ?? "—",
          s.outcome,
          money(s.cost),
        ];
      }),
    ),
  );
  L.push("");
  L.push(`errs* = errors excluding incidents and user aborts. Rate each session **good / bad / partial** (your overall judgment of how the agent work went, ignoring provider outages) — reply with the session short-id and the rating; P0 then measures how well the proxies (corrections, errs*, switches, outcome) agree with your judgment.`);
}
L.push("");
L.push(`## 10. Caveats`);
L.push("");
L.push(
  [
    "- Message-level metrics come from the v2 projection only (`session_message`); v1-only rows (≈11% of November) were not re-scanned from the v1 `message` table in P0.",
    "- Corrections and complaints are attributed to the model of the assistant message being answered; a session that used several models smears across them.",
    "- The session board's model column is the session's designated model, which may differ from per-message models after a mid-session switch.",
    "- `v1-unsplit` errors (v1 APIError) cannot be classified as incident vs model failure without parsing error text; they are counted but not excluded from fail rates.",
    "- `idle_outcome` coverage is sparse (most sessions have none) and its semantics (turn outcome vs session outcome) are not documented; treat as one proxy among several.",
    "- A switch after a user message is a *candidate* preference signal; it can also be cost-driven. The rating validation decides how much weight it deserves.",
    "- Small per-cell samples: read rates with the counts column next to them; anything under ~30 messages is noise-prone.",
  ].join("\n"),
);
L.push("");

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, L.join("\n") + "\n");
console.log(`REPORT WRITTEN: ${OUT}`);
