#!/usr/bin/env node
/**
 * Smoke test: launches the built server over stdio as a real MCP client and
 * exercises every tool, asserting on both the text and structured payloads.
 *
 *   npm run build && node test/smoke.mjs [--verbose]
 *
 * Exits 0 only if every assertion passes.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, "..", "dist", "index.js");
const VERBOSE = process.argv.includes("--verbose");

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
    if (detail) console.log(dim(`        ${String(detail).slice(0, 400)}`));
  }
}

const section = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);

/** Call a tool and return { text, structured, isError }. */
async function call(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content ?? []).map((c) => c.text ?? "").join("\n");
  if (VERBOSE) console.log(dim(`    ${name}(${JSON.stringify(args)}) -> ${text.slice(0, 200)}`));
  return { text, structured: res.structuredContent, isError: res.isError === true };
}

const client = new Client({ name: "smoke-test", version: "1.0.0" });
const transport = new StdioClientTransport({ command: "node", args: [SERVER] });

await client.connect(transport);

try {
  // ── discovery ──────────────────────────────────────────────────────────────
  section("tool discovery");
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  check("server exposes 9 tools", tools.length === 9, names.join(", "));

  const expected = [
    "agent_skills_get_agent",
    "agent_skills_get_command",
    "agent_skills_get_reference",
    "agent_skills_get_skill",
    "agent_skills_list_agents",
    "agent_skills_list_commands",
    "agent_skills_list_references",
    "agent_skills_list_skills",
    "agent_skills_search",
  ];
  check("tool names match expected set", JSON.stringify(names) === JSON.stringify(expected), names.join(", "));
  check(
    "every tool declares a description",
    tools.every((t) => typeof t.description === "string" && t.description.length > 100),
  );
  check(
    "every tool is annotated read-only and closed-world",
    tools.every((t) => t.annotations?.readOnlyHint === true && t.annotations?.openWorldHint === false),
    JSON.stringify(tools.map((t) => [t.name, t.annotations])),
  );
  check(
    "every tool declares an outputSchema",
    tools.every((t) => t.outputSchema && typeof t.outputSchema === "object"),
  );

  // ── skills ─────────────────────────────────────────────────────────────────
  section("skills");
  const skills = await call(client, "agent_skills_list_skills", { limit: 100 });
  check("lists all 24 skills", skills.structured?.total === 24, `total=${skills.structured?.total}`);
  check("markdown is the default rendering", skills.text.startsWith("# List Agent Skills"), skills.text.slice(0, 60));
  check(
    "every skill carries a phase",
    skills.structured.items.every((s) => typeof s.phase === "string" && s.phase.length > 0),
  );
  // using-agent-skills is the meta-skill governing discovery, so it is
  // deliberately absent from the "Skills by Phase" table in CLAUDE.md. It is
  // the only skill that should fall through to "uncategorized".
  const uncategorized = skills.structured.items.filter((s) => s.phase === "uncategorized").map((s) => s.name);
  check(
    "only the meta-skill is uncategorized",
    uncategorized.length === 1 && uncategorized[0] === "using-agent-skills",
    uncategorized.join(", "),
  );

  const build = await call(client, "agent_skills_list_skills", { phase: "build", limit: 100 });
  check("phase filter narrows to 7 build skills", build.structured?.total === 7, `total=${build.structured?.total}`);
  check(
    "phase filter returns only build skills",
    build.structured.items.every((s) => s.phase === "build"),
  );

  const ship = await call(client, "agent_skills_list_skills", { phase: "ship", limit: 100 });
  check("ship phase has 6 skills", ship.structured?.total === 6, `total=${ship.structured?.total}`);

  const json = await call(client, "agent_skills_list_skills", { response_format: "json", limit: 3 });
  check("json format returns parseable JSON", (() => {
    try {
      JSON.parse(json.text);
      return true;
    } catch {
      return false;
    }
  })(), json.text.slice(0, 120));

  // ── pagination ─────────────────────────────────────────────────────────────
  section("pagination");
  const p1 = await call(client, "agent_skills_list_skills", { limit: 10, offset: 0 });
  const p2 = await call(client, "agent_skills_list_skills", { limit: 10, offset: 10 });
  check("first page returns 10 of 24", p1.structured?.count === 10 && p1.structured?.total === 24);
  check("has_more is set on a partial page", p1.structured?.has_more === true);
  check("next_offset points past the page", p1.structured?.next_offset === 10);
  check(
    "pages do not overlap",
    !p1.structured.items.some((a) => p2.structured.items.some((b) => a.name === b.name)),
  );
  const last = await call(client, "agent_skills_list_skills", { limit: 10, offset: 20 });
  check("final page reports has_more=false", last.structured?.has_more === false && last.structured?.count === 4);

  // ── get skill ──────────────────────────────────────────────────────────────
  section("get skill");
  const tdd = await call(client, "agent_skills_get_skill", { name: "test-driven-development" });
  check("returns the body", tdd.structured?.body?.includes("# Test-Driven Development"), tdd.text.slice(0, 120));
  check("frontmatter is stripped from the body", !tdd.structured.body.startsWith("---"));
  check("description comes from frontmatter", tdd.structured?.description?.startsWith("Drives development with tests"));
  check("phase is build", tdd.structured?.phase === "build", tdd.structured?.phase);
  check("path is repo-relative", tdd.structured?.path === "skills/test-driven-development/SKILL.md", tdd.structured?.path);
  check("length matches the body", tdd.structured?.length === tdd.structured?.body?.length);

  // ── agents / references / commands ─────────────────────────────────────────
  section("other collections");
  const agents = await call(client, "agent_skills_list_agents", { limit: 100 });
  check("lists 4 agent personas", agents.structured?.total === 4, `total=${agents.structured?.total}`);
  check(
    "agents README is excluded from the index",
    !agents.structured.items.some((a) => a.name.toLowerCase() === "readme"),
    agents.structured.items.map((a) => a.name).join(", "),
  );

  const auditor = await call(client, "agent_skills_get_agent", { name: "security-auditor" });
  check("agent body loads", auditor.structured?.body?.length > 500, `len=${auditor.structured?.body?.length}`);

  const refs = await call(client, "agent_skills_list_references", { limit: 100 });
  check("lists 5 references", refs.structured?.total === 5, `total=${refs.structured?.total}`);
  check(
    "references without frontmatter still get a description",
    refs.structured.items.every((x) => x.description && x.description !== "(no description)"),
    JSON.stringify(refs.structured.items.map((x) => [x.name, x.description.slice(0, 40)])),
  );

  const testing = await call(client, "agent_skills_get_reference", { name: "testing-patterns" });
  check("reference body loads", testing.structured?.body?.includes("Testing Patterns Reference"));

  const cmds = await call(client, "agent_skills_list_commands", { limit: 100 });
  check("lists 8 commands", cmds.structured?.total === 8, `total=${cmds.structured?.total}`);
  const shipCmd = await call(client, "agent_skills_get_command", { name: "ship" });
  check("command body loads", shipCmd.structured?.body?.length > 100);
  check("command description comes from frontmatter", shipCmd.structured?.description?.length > 10, shipCmd.structured?.description);

  // ── search ─────────────────────────────────────────────────────────────────
  section("search");
  const flaky = await call(client, "agent_skills_search", { query: "flaky", limit: 50 });
  check("finds matches for 'flaky'", flaky.structured?.total > 0, `total=${flaky.structured?.total}`);
  check("hits carry excerpts", flaky.structured.items.every((h) => Array.isArray(h.excerpts)));
  check("hits carry a match count", flaky.structured.items.every((h) => h.matches > 0));

  const tddSearch = await call(client, "agent_skills_search", { query: "test-driven-development", limit: 5 });
  check(
    "a name match ranks first",
    tddSearch.structured?.items?.[0]?.name === "test-driven-development",
    tddSearch.structured?.items?.[0]?.name,
  );

  const scoped = await call(client, "agent_skills_search", { query: "security", kinds: ["agent"], limit: 50 });
  check(
    "kinds filter restricts results",
    scoped.structured.items.every((h) => h.kind === "agent"),
    scoped.structured.items.map((h) => h.kind).join(","),
  );

  const meta = await call(client, "agent_skills_search", { query: "review", search_bodies: false, limit: 50 });
  const full = await call(client, "agent_skills_search", { query: "review", search_bodies: true, limit: 50 });
  check(
    "search_bodies=false narrows the result set",
    meta.structured.total < full.structured.total,
    `meta=${meta.structured.total} full=${full.structured.total}`,
  );

  const none = await call(client, "agent_skills_search", { query: "zzzznotpresentzzzz" });
  check("no-match is a normal result, not an error", none.isError === false && none.structured?.total === 0);
  check("no-match suggests a next step", /Try a shorter or more general query/.test(none.text), none.text.slice(0, 160));

  // ── errors ─────────────────────────────────────────────────────────────────
  section("error handling");
  const missing = await call(client, "agent_skills_get_skill", { name: "test-driven-develpment" });
  check("unknown name is flagged isError", missing.isError === true);
  check("unknown name suggests a close match", /Did you mean:.*test-driven-development/.test(missing.text), missing.text);

  const traversal = await call(client, "agent_skills_get_skill", { name: "../../etc/passwd" });
  check("path traversal is rejected", traversal.isError === true, traversal.text.slice(0, 200));
  check("traversal error does not leak file contents", !/root:/.test(traversal.text), traversal.text.slice(0, 200));

  const badPhase = await call(client, "agent_skills_list_skills", { phase: "nonsense" });
  check("invalid enum is rejected", badPhase.isError === true, badPhase.text.slice(0, 160));

  const badLimit = await call(client, "agent_skills_list_skills", { limit: 5000 });
  check("out-of-range limit is rejected", badLimit.isError === true, badLimit.text.slice(0, 160));

  const extraKey = await call(client, "agent_skills_list_skills", { bogus: true });
  check("unknown argument is rejected (strict schema)", extraKey.isError === true, extraKey.text.slice(0, 160));
} finally {
  await client.close();
}

console.log(`\n${fail === 0 ? g("PASSED") : r("FAILED")}  ${pass} passed, ${fail} failed`);
if (fail) {
  console.log(failures.map((f) => `  - ${f}`).join("\n"));
  process.exit(1);
}
