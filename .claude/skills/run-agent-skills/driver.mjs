#!/usr/bin/env node
// driver.mjs — exercise the agent-skills plugin the way Claude Code does.
//
// This repo ships no server and no binary. Its runtime surface is:
//   1. scripts/validate-skills.js  — content validator over skills/*/SKILL.md
//   2. .claude-plugin/*.json       — manifests consumed by `claude plugin`
//   3. hooks/*.sh                  — stdin-JSON hook programs Claude Code spawns
//
// Nothing about (3) is exercised by the test suite in a lifecycle-accurate way,
// so this driver feeds the hooks real hook payloads in a throwaway project and
// asserts on what they do to the filesystem and to their exit codes.
//
// Usage:
//   node .claude/skills/run-agent-skills/driver.mjs <command>
//
//   validate   node validator + claude plugin validate
//   hooks      all four hook scripts, full lifecycles          (default)
//   install    marketplace add -> install -> uninstall -> remove
//   all        validate + hooks + install
//
// Flags:
//   --keep     do not delete the sandbox project on exit (for poking at state)
//   --verbose  echo every hook payload and raw hook output
//
// Exit code is 0 only if every check passed.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Skill lives at <repo>/.claude/skills/run-agent-skills/, so repo root is ../../..
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const HOOKS = join(REPO, "hooks");

const argv = process.argv.slice(2);
const cmd = argv.find((a) => !a.startsWith("-")) ?? "hooks";
const KEEP = argv.includes("--keep");
const VERBOSE = argv.includes("--verbose");

let pass = 0;
let fail = 0;
const failures = [];

const g = (s) => `\x1b[32m${s}\x1b[0m`;
const r = (s) => `\x1b[31m${s}\x1b[0m`;
const dim = (s) => `\x1b[2m${s}\x1b[0m`;

function check(label, ok, detail = "") {
  if (ok) {
    pass++;
    console.log(`  ${g("PASS")}  ${label}`);
  } else {
    fail++;
    failures.push(label);
    console.log(`  ${r("FAIL")}  ${label}`);
    if (detail) console.log(dim(`        ${String(detail).split("\n").join("\n        ")}`));
  }
}

function section(title) {
  console.log(`\n\x1b[1m${title}\x1b[0m`);
}

// Run a hook script with a JSON payload on stdin, exactly as Claude Code does.
// Returns { code, stdout, stderr }. Never throws on non-zero exit — several of
// these hooks use exit codes as their signalling channel (sdd-cache-pre exits 2
// on a cache hit), so a non-zero exit is data, not an error.
function hook(script, payload, { projectDir, env = {} } = {}) {
  const input = typeof payload === "string" ? payload : JSON.stringify(payload);
  if (VERBOSE) console.log(dim(`    -> ${script} <<< ${input.slice(0, 160)}`));
  const res = spawnSync("bash", [join(HOOKS, script)], {
    input,
    encoding: "utf8",
    env: { ...process.env, ...(projectDir ? { CLAUDE_PROJECT_DIR: projectDir } : {}), ...env },
    timeout: 30_000,
  });
  const out = { code: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
  if (VERBOSE) console.log(dim(`    <- exit=${out.code} stdout=${out.stdout.length}b stderr=${out.stderr.length}b`));
  return out;
}

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "agent-skills-drv-"));
  mkdirSync(join(dir, ".claude"), { recursive: true });
  return dir;
}

// ─────────────────────────────────────────────────────────────── validate ────
function runValidate() {
  section("validate: skill content + plugin manifests");

  const v = spawnSync("node", [join(REPO, "scripts", "validate-skills.js")], {
    encoding: "utf8",
    cwd: REPO,
    timeout: 120_000,
  });
  check("scripts/validate-skills.js exits 0", v.status === 0, v.stdout + v.stderr);
  const tail = (v.stdout || "").trim().split("\n").pop() ?? "";
  check("validator reports PASSED", /PASSED/.test(tail), tail);
  console.log(dim(`        ${tail}`));

  // `claude plugin validate .` only validates the MARKETPLACE manifest; it does
  // not read .claude-plugin/plugin.json. Parse that one ourselves so a broken
  // agents[]/skills path is still caught here.
  const cv = spawnSync("claude", ["plugin", "validate", "."], {
    encoding: "utf8",
    cwd: REPO,
    timeout: 240_000,
  });
  if (cv.error && cv.error.code === "ENOENT") {
    console.log(dim("        claude CLI not on PATH — skipping manifest validation"));
  } else {
    check("claude plugin validate . exits 0", cv.status === 0, cv.stdout + cv.stderr);
  }

  const pj = join(REPO, ".claude-plugin", "plugin.json");
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(pj, "utf8"));
    check(".claude-plugin/plugin.json parses", true);
  } catch (e) {
    check(".claude-plugin/plugin.json parses", false, e.message);
    return;
  }
  for (const rel of manifest.agents ?? []) {
    check(`agent path exists: ${rel}`, existsSync(join(REPO, rel)));
  }
  for (const key of ["commands", "skills"]) {
    if (manifest[key]) {
      check(`${key} path exists: ${manifest[key]}`, existsSync(join(REPO, manifest[key])));
    }
  }
}

// ──────────────────────────────────────────────────────────────── hooks ──────
function runSessionStart() {
  section("hook: session-start.sh (SessionStart)");

  const ok = hook("session-start.sh", "", {});
  check("exits 0", ok.code === 0, ok.stderr);

  let payload;
  try {
    payload = JSON.parse(ok.stdout);
    check("stdout is valid JSON", true);
  } catch (e) {
    check("stdout is valid JSON", false, `${e.message}\n${ok.stdout.slice(0, 300)}`);
    return;
  }
  check("priority is IMPORTANT", payload.priority === "IMPORTANT", payload.priority);
  check("message carries the startup preface", payload.message?.includes("agent-skills loaded."));
  check("message inlines using-agent-skills", payload.message?.includes("# Using Agent Skills"));
  console.log(dim(`        injected ${payload.message?.length ?? 0} bytes`));

  // Degradation path: no jq on PATH must still emit valid JSON, at INFO.
  const nojq = mkdtempSync(join(tmpdir(), "nojq-"));
  for (const t of ["bash", "cat", "dirname", "command", "printf", "pwd", "cd"]) {
    const p = spawnSync("command", ["-v", t], { shell: true, encoding: "utf8" }).stdout?.trim();
    if (p && existsSync(p)) {
      try {
        execFileSync("ln", ["-sf", p, join(nojq, t)]);
      } catch {}
    }
  }
  const degraded = spawnSync("bash", [join(HOOKS, "session-start.sh")], {
    encoding: "utf8",
    env: { PATH: nojq, HOME: process.env.HOME },
    timeout: 30_000,
  });
  try {
    const dp = JSON.parse(degraded.stdout);
    check("jq-less fallback emits valid JSON at INFO", dp.priority === "INFO", degraded.stdout);
    check("jq-less fallback explains the missing dep", /jq is required/.test(dp.message));
  } catch (e) {
    check("jq-less fallback emits valid JSON at INFO", false, degraded.stdout || e.message);
  }
  rmSync(nojq, { recursive: true, force: true });
}

const FIXTURE = `export function greet(n) { return \`hi \${n}\`; }

// simplify-ignore-start: hand-tuned hot path
function fastPath(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}
// simplify-ignore-end

export function total(x) { return x.reduce((a, b) => a + b, 0); }
`;

function runSimplifyIgnore(dir) {
  section("hook: simplify-ignore.sh (Read -> Edit -> Stop lifecycle)");

  const file = join(dir, "app.js");
  writeFileSync(file, FIXTURE);

  // PreToolUse Read — rewrites the file IN PLACE, hiding the guarded block.
  const pre = hook("simplify-ignore.sh", { tool_name: "Read", tool_input: { file_path: file } }, { projectDir: dir });
  check("Read hook exits 0", pre.code === 0, pre.stderr);

  const filtered = readFileSync(file, "utf8");
  check("guarded block is gone from disk", !filtered.includes("fastPath"), filtered);
  check("placeholder was substituted", /BLOCK_[0-9a-f]{8}/.test(filtered), filtered);
  check("ignore reason survives into the placeholder", filtered.includes("hand-tuned hot path"), filtered);
  check("unguarded code is untouched", filtered.includes("export function total"), filtered);
  const placeholders = filtered.match(/BLOCK_[0-9a-f]{8}/g) ?? [];
  check("exactly one placeholder for one block", placeholders.length === 1, `saw ${placeholders.length}`);

  // The model now edits the FILTERED file, outside the guarded region.
  writeFileSync(file, filtered.replace("`hi ${n}`", "`hello ${n}`"));

  const post = hook("simplify-ignore.sh", { tool_name: "Edit", tool_input: { file_path: file } }, { projectDir: dir });
  check("Edit hook exits 0", post.code === 0, post.stderr);
  const stillHidden = readFileSync(file, "utf8");
  check("block stays hidden after Edit", !stillHidden.includes("fastPath"), stillHidden);

  // Stop is signalled by the ABSENCE of tool_name, not by hook_event_name.
  const stop = hook("simplify-ignore.sh", { hook_event_name: "Stop" }, { projectDir: dir });
  check("Stop hook exits 0", stop.code === 0, stop.stderr);

  const restored = readFileSync(file, "utf8");
  check("guarded block is restored verbatim", restored.includes("for (let i = 0; i < a.length; i++) s += a[i] * b[i];"), restored);
  check("no placeholder survives the restore", !/BLOCK_[0-9a-f]{8}/.test(restored), restored);
  check("the model's edit is preserved", restored.includes("`hello ${n}`"), restored);
  check("guard comments come back", restored.includes("// simplify-ignore-start: hand-tuned hot path"), restored);

  // A file with no guard blocks must be left strictly alone.
  const plain = join(dir, "plain.js");
  writeFileSync(plain, "export const answer = 42;\n");
  hook("simplify-ignore.sh", { tool_name: "Read", tool_input: { file_path: plain } }, { projectDir: dir });
  check("file without guards is untouched", readFileSync(plain, "utf8") === "export const answer = 42;\n");

  // Malformed stdin must not wedge the hook.
  const bad = hook("simplify-ignore.sh", "{not json", { projectDir: dir });
  check("malformed payload exits cleanly", bad.code === 0, `exit=${bad.code} ${bad.stderr}`);
  check("malformed payload warns on stderr", /failed to parse/.test(bad.stderr), bad.stderr);
}

// A URL that actually serves both ETag and Last-Modified. Overridable because
// the cache hook is only meaningful against an origin that sends validators.
const CACHE_URL = process.env.DRIVER_CACHE_URL ?? "https://registry.npmjs.org/left-pad";

function runSddCache(dir) {
  section(`hook: sdd-cache-{pre,post}.sh (WebFetch cache against ${CACHE_URL})`);

  const probe = spawnSync("curl", ["-sI", "--max-time", "12", CACHE_URL], { encoding: "utf8" });
  const headers = (probe.stdout ?? "").toLowerCase();
  const hasValidator = /^etag:/m.test(headers) || /^last-modified:/m.test(headers);
  if (!hasValidator) {
    console.log(dim("        origin sent no ETag/Last-Modified (offline or proxy-blocked) — skipping"));
    console.log(dim("        set DRIVER_CACHE_URL to a reachable URL that sends validators"));
    return;
  }

  const cacheDir = join(dir, ".claude", "sdd-cache");
  rmSync(cacheDir, { recursive: true, force: true });

  // Cold cache: the hook must get out of the way so the real fetch happens.
  const cold = hook("sdd-cache-pre.sh", { tool_input: { url: CACHE_URL, prompt: "what does left-pad do" } }, { projectDir: dir });
  check("cold pre-hook lets WebFetch through (exit 0)", cold.code === 0, cold.stderr);

  // Post-hook stores the (model-processed) response keyed by URL.
  const store = hook(
    "sdd-cache-post.sh",
    {
      tool_input: { url: CACHE_URL, prompt: "what does left-pad do" },
      tool_response: { result: "left-pad pads a string on the left." },
    },
    { projectDir: dir },
  );
  check("post-hook exits 0", store.code === 0, store.stderr);

  const entries = existsSync(cacheDir) ? readdirSync(cacheDir).filter((f) => f.endsWith(".json")) : [];
  check("post-hook wrote a cache entry", entries.length === 1, entries.join(","));
  if (entries.length !== 1) return;

  const entry = JSON.parse(readFileSync(join(cacheDir, entries[0]), "utf8"));
  check("entry records the url", entry.url === CACHE_URL, entry.url);
  check("entry captured a validator", Boolean(entry.etag || entry.last_modified), JSON.stringify(entry).slice(0, 200));
  check("entry stored the content", entry.content?.includes("left-pad pads"), entry.content);

  // Warm cache: revalidates upstream, and on 304 blocks the fetch with exit 2,
  // handing the cached body back on stderr.
  const warm = hook("sdd-cache-pre.sh", { tool_input: { url: CACHE_URL, prompt: "is left-pad deprecated" } }, { projectDir: dir });
  check("warm pre-hook blocks the fetch (exit 2)", warm.code === 2, `exit=${warm.code} ${warm.stderr.slice(0, 200)}`);
  check("cache hit is announced", /\[sdd-cache\] Cache hit/.test(warm.stderr), warm.stderr.slice(0, 200));
  check("cached body is delivered on stderr", /BEGIN CACHED CONTENT[\s\S]*left-pad pads/.test(warm.stderr), warm.stderr.slice(0, 300));
  check("the original prompt is surfaced", /Original WebFetch prompt/.test(warm.stderr), warm.stderr.slice(0, 300));

  // An unknown URL must miss even with a warm cache dir.
  const other = hook("sdd-cache-pre.sh", { tool_input: { url: CACHE_URL + "?v=2", prompt: "x" } }, { projectDir: dir });
  check("different URL misses the cache", other.code === 0, `exit=${other.code}`);
}

function runRepoTests() {
  section("repo's own hook tests");
  for (const t of ["session-start-test.sh", "simplify-ignore-test.sh"]) {
    const res = spawnSync("bash", [join("hooks", t)], { cwd: REPO, encoding: "utf8", timeout: 120_000 });
    check(`${t} passes`, res.status === 0, (res.stdout + res.stderr).slice(-600));
    const summary = (res.stdout || "").trim().split("\n").filter((l) => /Results:|OK/.test(l)).pop();
    if (summary) console.log(dim(`        ${summary}`));
  }
}

// ────────────────────────────────────────────────────────────── install ──────
function runInstall() {
  section("plugin install round-trip (mutates ~/.claude — cleans up after)");

  const has = spawnSync("claude", ["--version"], { encoding: "utf8" });
  if (has.error) {
    console.log(dim("        claude CLI not on PATH — skipping"));
    return;
  }

  const claude = (args, timeout = 300_000) =>
    spawnSync("claude", args, { cwd: REPO, encoding: "utf8", timeout });

  const add = claude(["plugin", "marketplace", "add", "./"]);
  check("marketplace add succeeds", add.status === 0, add.stdout + add.stderr);

  const list = claude(["plugin", "marketplace", "list"], 120_000);
  check("marketplace is listed", /addy-agent-skills/.test(list.stdout), list.stdout);

  const inst = claude(["plugin", "install", "agent-skills@addy-agent-skills", "--scope", "user"]);
  check("plugin install succeeds", inst.status === 0, inst.stdout + inst.stderr);

  // NOTE: this installs from the GitHub source declared in marketplace.json,
  // NOT from the working tree. Surface the divergence rather than pretend the
  // install proved anything about local edits.
  const reg = join(process.env.HOME ?? "/root", ".claude", "plugins", "installed_plugins.json");
  if (existsSync(reg)) {
    const meta = JSON.parse(readFileSync(reg, "utf8"))?.plugins?.["agent-skills@addy-agent-skills"]?.[0];
    if (meta) {
      const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8" }).stdout.trim();
      console.log(dim(`        installed ${meta.version} @ ${meta.gitCommitSha?.slice(0, 7)} (from GitHub)`));
      console.log(dim(`        local HEAD ${head.slice(0, 7)} — install does NOT test local changes`));
    }
  }

  const un = claude(["plugin", "uninstall", "agent-skills@addy-agent-skills", "--scope", "user"]);
  check("plugin uninstall succeeds", un.status === 0, un.stdout + un.stderr);

  const rm = claude(["plugin", "marketplace", "remove", "addy-agent-skills"], 120_000);
  check("marketplace remove succeeds", rm.status === 0, rm.stdout + rm.stderr);
}

// ───────────────────────────────────────────────────────────────── main ──────
const dir = sandbox();
console.log(dim(`sandbox: ${dir}`));

try {
  if (cmd === "validate" || cmd === "all") runValidate();
  if (cmd === "hooks" || cmd === "all") {
    runSessionStart();
    runSimplifyIgnore(dir);
    runSddCache(dir);
    runRepoTests();
  }
  if (cmd === "install" || cmd === "all") runInstall();
  if (!["validate", "hooks", "install", "all"].includes(cmd)) {
    console.error(`unknown command: ${cmd}\nexpected one of: validate | hooks | install | all`);
    process.exit(64);
  }
} finally {
  if (KEEP) console.log(dim(`\nsandbox kept at ${dir}`));
  else rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? g("PASSED") : r("FAILED")}  ${pass} passed, ${fail} failed`);
if (fail) console.log(failures.map((f) => `  - ${f}`).join("\n"));
process.exit(fail === 0 ? 0 : 1);
