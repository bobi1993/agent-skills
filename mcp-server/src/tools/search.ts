/**
 * Cross-content search.
 *
 * The discovery tool: an agent that knows what problem it has but not which
 * skill covers it searches here first, then fetches the winner. Matches are
 * scored so that a hit in a name or description outranks a passing mention in
 * a body.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Library } from "../content.js";
import {
  ResponseFormat,
  errorResult,
  paginate,
  paginationFields,
  paginatedOutputShape,
  summaryOutputShape,
  toolResult,
} from "../format.js";
import type { ContentKind, SearchHit } from "../types.js";

const KINDS = ["skill", "agent", "reference", "command"] as const;

/** Excerpt lines per hit — enough to judge relevance, not enough to bloat. */
const MAX_EXCERPTS = 3;
const EXCERPT_WIDTH = 240;

const inputSchema = z
  .object({
    query: z
      .string()
      .min(2, "Query must be at least 2 characters")
      .max(200, "Query must not exceed 200 characters")
      .describe("Text to search for. Case-insensitive substring match, e.g. 'flaky test' or 'rollback'"),
    kinds: z
      .array(z.enum(KINDS))
      .optional()
      .describe(`Restrict the search to these content kinds. Omit to search all of: ${KINDS.join(", ")}`),
    search_bodies: z
      .boolean()
      .default(true)
      .describe("Search full document bodies as well as names and descriptions. Set false for a fast metadata-only search"),
    ...paginationFields,
  })
  .strict();

/** Count non-overlapping case-insensitive occurrences of `needle` in `hay`. */
function countMatches(hay: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = hay.toLowerCase().indexOf(needle);
  while (idx !== -1) {
    count++;
    idx = hay.toLowerCase().indexOf(needle, idx + needle.length);
  }
  return count;
}

/** Lines containing the query, trimmed to a readable width. */
function excerptsFor(body: string, needle: string): string[] {
  const out: string[] = [];
  for (const line of body.split("\n")) {
    if (out.length >= MAX_EXCERPTS) break;
    const trimmed = line.trim();
    if (!trimmed || !trimmed.toLowerCase().includes(needle)) continue;
    out.push(trimmed.length > EXCERPT_WIDTH ? `${trimmed.slice(0, EXCERPT_WIDTH - 3)}...` : trimmed);
  }
  return out;
}

export function registerSearchTool(server: McpServer, library: Library): void {
  server.registerTool(
    "agent_skills_search",
    {
      title: "Search Agent Skills Library",
      description: `Search across every document in the agent-skills library — skills, agent personas, reference checklists, and slash commands — and return ranked matches with excerpts.

Use this first when you know the problem but not which document covers it. Results are ranked by where the match occurred: a hit in a name or description outranks a passing mention in a body.

Args:
  - query (string): case-insensitive text to find, 2-200 characters
  - kinds (array of 'skill' | 'agent' | 'reference' | 'command'): optional filter (default: all)
  - search_bodies (boolean): scan full documents, not just metadata (default true)
  - limit (number): max results, 1-100 (default 25)
  - offset (number): results to skip for paging (default 0)
  - response_format ('markdown' | 'json'): output format (default 'markdown')

Returns (json):
  {
    "total": number,
    "count": number,
    "offset": number,
    "items": [
      {
        "name": string,        // slug to pass to agent_skills_get_<kind>
        "kind": string,        // 'skill' | 'agent' | 'reference' | 'command'
        "description": string,
        "path": string,
        "phase": string,       // skills only
        "matches": number,     // occurrences in this document
        "excerpts": [string]   // up to 3 matching lines
      }
    ],
    "has_more": boolean,
    "next_offset": number
  }

Examples:
  - Use when: "my tests keep flaking" -> query="flaky", then get the top skill
  - Use when: "how do I roll back a bad release?" -> query="rollback", kinds=["skill","reference"]
  - Use when: "which docs mention ADRs?" -> query="ADR"
  - Don't use when: you already know the slug (call agent_skills_get_skill directly)

Errors:
  - Returns "No matches for '<query>'" with a suggestion to broaden the search; this is not an error.`,
      inputSchema,
      outputSchema: {
        ...paginatedOutputShape,
        query: z.string(),
        items: z.array(
          z.object({
            ...summaryOutputShape,
            matches: z.number(),
            excerpts: z.array(z.string()),
          }),
        ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const params = inputSchema.parse(args);
        const needle = params.query.toLowerCase().trim();
        const wanted = new Set<ContentKind>(params.kinds ?? KINDS);

        const scored: { hit: SearchHit; score: number }[] = [];

        for (const summary of library.all()) {
          if (!wanted.has(summary.kind)) continue;

          const nameHits = countMatches(summary.name, needle);
          const descHits = countMatches(summary.description, needle);

          let bodyHits = 0;
          let excerpts: string[] = [];
          if (params.search_bodies) {
            const item = library.get(summary.kind, summary.name);
            bodyHits = countMatches(item.body, needle);
            if (bodyHits > 0) excerpts = excerptsFor(item.body, needle);
          }

          const total = nameHits + descHits + bodyHits;
          if (total === 0) continue;

          // Weighting: a name match is a strong signal of topical relevance,
          // a description match a moderate one, body mentions weakest.
          const score = nameHits * 100 + descHits * 25 + bodyHits;

          if (excerpts.length === 0 && descHits > 0) excerpts = [summary.description];

          scored.push({ hit: { ...summary, matches: total, excerpts }, score });
        }

        scored.sort((a, b) => b.score - a.score || a.hit.name.localeCompare(b.hit.name));
        const page = paginate(
          scored.map((s) => s.hit),
          params.offset,
          params.limit,
        );

        if (page.total === 0) {
          const scope = params.kinds ? ` in ${params.kinds.join(", ")}` : "";
          return toolResult(
            `No matches for '${params.query}'${scope}. Try a shorter or more general query, ` +
              `drop the 'kinds' filter, or call agent_skills_list_skills to browse what exists.`,
            { ...page, query: params.query },
            "",
          );
        }

        let text: string;
        if (params.response_format === ResponseFormat.MARKDOWN) {
          const lines = [
            `# Search: '${params.query}'`,
            "",
            `${page.total} document${page.total === 1 ? "" : "s"} matched (showing ${page.count}).`,
            "",
          ];
          for (const hit of page.items) {
            lines.push(`## ${hit.name} — ${hit.kind}${hit.phase ? ` (${hit.phase})` : ""}`);
            lines.push(`${hit.matches} match${hit.matches === 1 ? "" : "es"} · \`${hit.path}\``);
            lines.push("", hit.description, "");
            for (const ex of hit.excerpts) lines.push(`> ${ex}`);
            lines.push("");
          }
          if (page.has_more) lines.push(`More available — call again with offset=${page.next_offset}.`);
          text = lines.join("\n");
        } else {
          text = JSON.stringify({ ...page, query: params.query }, null, 2);
        }

        return toolResult(
          text,
          { ...page, query: params.query },
          `Narrow with 'kinds', set search_bodies=false for metadata only, or page with offset.`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
