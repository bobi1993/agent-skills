# agent-skills-mcp-server

An MCP server that exposes the [agent-skills](../README.md) library — 24 skills,
4 agent personas, 5 reference checklists, and 8 slash commands — to any MCP
client.

The library ships as a Claude Code plugin, which means only Claude Code can read
it. This server makes the same content available to Cursor, Zed, a custom agent,
or anything else that speaks MCP.

Read-only: the server never writes to the library.

## Install

```bash
cd mcp-server
npm install
npm run build
```

## Configure

The server locates the library by walking up from its own location, so no
configuration is needed when it runs from inside the repo. Point it elsewhere
with `AGENT_SKILLS_ROOT`:

| Variable | Default | Meaning |
|---|---|---|
| `AGENT_SKILLS_ROOT` | auto-detected | Path to the agent-skills checkout |
| `TRANSPORT` | `stdio` | `stdio` or `http` |
| `PORT` | `3000` | Port for `TRANSPORT=http` (binds `127.0.0.1` only) |

Claude Code / Claude Desktop:

```json
{
  "mcpServers": {
    "agent-skills": {
      "command": "node",
      "args": ["/absolute/path/to/agent-skills/mcp-server/dist/index.js"]
    }
  }
}
```

## Tools

All nine are read-only, idempotent, and closed-world (local files, no network).

| Tool | Purpose |
|---|---|
| `agent_skills_search` | Ranked full-text search across every document, with excerpts |
| `agent_skills_list_skills` | List skills, filterable by lifecycle phase |
| `agent_skills_get_skill` | Read one skill |
| `agent_skills_list_agents` | List agent personas |
| `agent_skills_get_agent` | Read one persona |
| `agent_skills_list_references` | List reference checklists |
| `agent_skills_get_reference` | Read one checklist |
| `agent_skills_list_commands` | List slash commands |
| `agent_skills_get_command` | Read one command |

Every list tool takes `limit` / `offset` and returns `total`, `count`,
`has_more`, and `next_offset`. Every tool takes `response_format`
(`markdown`, the default, or `json`) and returns `structuredContent` alongside
the text rendering.

### Typical flow

An agent that knows its problem but not which document covers it searches
first, then fetches the winner:

```
agent_skills_search { query: "my tests keep flaking" }
  -> debugging-and-error-recovery (skill, 3 matches)
agent_skills_get_skill { name: "debugging-and-error-recovery" }
  -> the full process document
```

Browsing by phase works when the task is known but the skill is not:

```
agent_skills_list_skills { phase: "ship" }   -> the 6 ship-phase skills
```

### Lifecycle phases

`define`, `plan`, `build`, `verify`, `review`, `ship`, `uncategorized`.

Phases are parsed from the "Skills by Phase" section of the repo's `CLAUDE.md`
rather than hardcoded, so the mapping cannot drift from the library. The one
skill that lands in `uncategorized` is `using-agent-skills`, the meta-skill,
which is deliberately absent from that table.

## Test

```bash
npm test          # builds, then runs the smoke test
```

`test/smoke.mjs` launches the built server as a real MCP client over stdio and
runs 48 assertions covering tool discovery and annotations, phase filtering,
pagination boundaries, frontmatter stripping, search ranking, and the error
paths (unknown names, path traversal, out-of-range and unknown arguments).

```
PASSED  48 passed, 0 failed
```

Verify the HTTP transport separately:

```bash
TRANSPORT=http PORT=3111 node dist/index.js &
curl -s -X POST http://127.0.0.1:3111/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | jq '.result.tools | length'
# => 9
```

## Evaluation

`evaluation.xml` holds 10 read-only questions that each require several tool
calls to answer (list then filter then get, or search then rank then get).
Every answer was verified against the running server.

## Design notes

- **Comprehensive coverage over workflow shortcuts.** Nine small composable
  tools rather than a few opinionated ones, so an agent can combine them
  freely. Search exists because discovery is the one thing that is genuinely
  hard to compose from list/get.

- **Search ranking is weighted by field.** A hit in a name scores 100, in a
  description 25, in a body 1. A passing mention of "review" in a body should
  not outrank the `code-review-and-quality` skill.

- **Bodies load lazily.** Listing 24 skills returns metadata only; bodies are
  read and memoized on first `get`. Listing does not pull ~250KB of markdown
  into memory.

- **Frontmatter is parsed, not YAML-parsed.** Descriptions in this library
  routinely contain `:`, `#`, and em-dashes, which a naive YAML pass mangles.
  Everything after the first colon is taken verbatim.

- **Path traversal is checked twice.** Item names are constrained by a Zod slug
  pattern *and* every resolved path is verified to stay inside the library
  root. The schema alone would be enough today; the second check is what keeps
  it safe if the schema is ever loosened.

- **HTTP binds loopback only.** The server exposes local files and has no
  authentication, so it must not listen on a public interface.

## Limitations

- Search is case-insensitive substring matching, not stemming or fuzzy
  matching. `flaky` finds `flaky` but not `flake`.
- The library is indexed once at startup. Edits to skill files require a
  restart.
- `references/` and `commands/` files have no `name` frontmatter, so their
  slugs come from the filename.
