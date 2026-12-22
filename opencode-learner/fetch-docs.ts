#!/usr/bin/env bun
// Downloads the OpenCode v2 documentation as Markdown into references/opencode-docs/,
// so the learner can read it locally while producing a report.
// Source of truth: https://opencode.ai/docs/llms.txt
//
// Usage:
//   bun fetch-docs.ts            # download missing pages only
//   bun fetch-docs.ts --refresh  # re-download everything

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, "references", "opencode-docs");
const REFRESH = process.argv.includes("--refresh");

if (!existsSync(OUT) || REFRESH) mkdirSync(OUT, { recursive: true });

const res = await fetch("https://opencode.ai/docs/llms.txt");
if (!res.ok) throw new Error(`docs llms.txt fetch failed: HTTP ${res.status}`);
const llms = await res.text();
writeFileSync(join(OUT, "index.md"), llms);

const urls = new Set<string>();
for (const m of llms.matchAll(/\((https:\/\/opencode\.ai\/docs[^\s)]*)\)/g)) {
  let url = m[1].replace(/\/$/, "");
  if (url === "https://opencode.ai/docs") url = "https://opencode.ai/docs/index.md";
  else url = `${url}.md`;
  urls.add(url);
}

if (urls.size === 0) throw new Error("no doc links parsed from llms.txt — layout changed?");

let ok = 0;
let skip = 0;
let fail = 0;
for (const url of urls) {
  const rel = url.replace("https://opencode.ai/", "");
  const file = join(OUT, rel);
  if (!REFRESH && existsSync(file)) {
    skip++;
    continue;
  }
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const text = await r.text();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    ok++;
  } catch (e) {
    console.error(`FAILED ${url}: ${e}`);
    fail++;
  }
}
console.log(`docs: ${ok} downloaded, ${skip} up to date, ${fail} failed → ${OUT}`);
if (fail > 0) process.exitCode = 1;
