/**
 * Registers the list/get tool pair for each content collection.
 *
 * All four collections answer the same two questions ("what is there" and
 * "give me one"), so they share an implementation and differ only in the
 * descriptive copy defined in COLLECTION_DOCS.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { PHASES, SLUG_PATTERN } from "../constants.js";
import type { Library } from "../content.js";
import {
  ResponseFormat,
  errorResult,
  formatField,
  paginate,
  paginationFields,
  paginatedOutputShape,
  renderSummaries,
  summaryOutputShape,
  toolResult,
} from "../format.js";
import type { ContentKind, ContentSummary } from "../types.js";

interface CollectionDoc {
  /** Plural noun used in tool names: agent_skills_list_<plural>. */
  plural: string;
  listTitle: string;
  getTitle: string;
  /** What this collection is, in one or two sentences. */
  what: string;
  /** Concrete "use when" lines for the tool description. */
  examples: string[];
}

const COLLECTION_DOCS: Record<ContentKind, CollectionDoc> = {
  skill: {
    plural: "skills",
    listTitle: "List Agent Skills",
    getTitle: "Get Agent Skill",
    what:
      "Skills are process documents that tell a coding agent how to carry out one engineering activity — " +
      "test-driven development, code review, debugging, shipping. Each has an Overview, When to Use, Process, " +
      "Common Rationalizations, Red Flags, and Verification section.",
    examples: [
      '"How should I approach fixing this bug?" -> list skills with phase="build", then get test-driven-development',
      '"What does the review process look like?" -> get code-review-and-quality',
      '"Which skills apply before writing code?" -> list skills with phase="define"',
    ],
  },
  agent: {
    plural: "agents",
    listTitle: "List Agent Personas",
    getTitle: "Get Agent Persona",
    what:
      "Agent personas are system prompts for a specialist reviewer that plays a single role — code reviewer, " +
      "security auditor, test engineer, web performance auditor. Fetch one to use as the system prompt for a subagent.",
    examples: [
      '"Review this diff for security problems" -> get security-auditor and use it as a system prompt',
      '"What specialist reviewers are available?" -> list agents',
    ],
  },
  reference: {
    plural: "references",
    listTitle: "List Reference Checklists",
    getTitle: "Get Reference Checklist",
    what:
      "References are supplementary checklists and pattern catalogs (testing, performance, security, " +
      "accessibility, orchestration) that skills link to instead of inlining.",
    examples: [
      '"What should I check for accessibility?" -> get accessibility-checklist',
      '"Show me common testing patterns" -> get testing-patterns',
    ],
  },
  command: {
    plural: "commands",
    listTitle: "List Slash Commands",
    getTitle: "Get Slash Command",
    what:
      "Commands are the slash-command definitions the library installs (/spec, /plan, /build, /test, /review, " +
      "/ship, /code-simplify, /webperf). The body is the prompt the command expands into.",
    examples: [
      '"What does /ship actually do?" -> get ship',
      '"Which slash commands does this library provide?" -> list commands',
    ],
  },
};

/** Strict slug schema, shared by every get_* tool. */
const nameField = (kind: ContentKind, doc: CollectionDoc) => ({
  name: z
    .string()
    .min(1)
    .max(100)
    .regex(SLUG_PATTERN, "Name must be lowercase letters, digits and dashes (e.g. 'test-driven-development')")
    .describe(`Slug of the ${kind} to fetch, as returned by agent_skills_list_${doc.plural}`),
});

function summaryText(item: ContentSummary): string {
  return item.phase ? `${item.name} (${item.phase})` : item.name;
}

export function registerCollectionTools(server: McpServer, library: Library): void {
  for (const kind of Object.keys(COLLECTION_DOCS) as ContentKind[]) {
    const doc = COLLECTION_DOCS[kind];
    registerList(server, library, kind, doc);
    registerGet(server, library, kind, doc);
  }
}

// ── list ─────────────────────────────────────────────────────────────────────

function registerList(server: McpServer, library: Library, kind: ContentKind, doc: CollectionDoc): void {
  const isSkill = kind === "skill";

  const inputSchema = z
    .object({
      ...paginationFields,
      ...(isSkill
        ? {
            phase: z
              .enum(PHASES)
              .optional()
              .describe(
                `Only return skills from this lifecycle phase. One of: ${PHASES.join(", ")}. Omit for all phases.`,
              ),
          }
        : {}),
    })
    .strict();

  server.registerTool(
    `agent_skills_list_${doc.plural}`,
    {
      title: doc.listTitle,
      description: `List the ${doc.plural} published by the agent-skills library, with their descriptions.

${doc.what}

Returns metadata only — call agent_skills_get_${kind} to read a full body.

Args:
  ${isSkill ? `- phase ('${PHASES.join("' | '")}'): optional lifecycle filter\n  ` : ""}- limit (number): max items, 1-100 (default 25)
  - offset (number): items to skip for paging (default 0)
  - response_format ('markdown' | 'json'): output format (default 'markdown')

Returns (json):
  {
    "total": number,        // matching ${doc.plural} before paging
    "count": number,        // ${doc.plural} in this response
    "offset": number,
    "items": [{ "name": string, "kind": "${kind}", "description": string, "path": string${isSkill ? ', "phase": string' : ""} }],
    "has_more": boolean,
    "next_offset": number   // present only when has_more
  }

Examples:
${doc.examples.map((e) => `  - ${e}`).join("\n")}

Errors:
  - Returns an empty list (total 0) if a filter matches nothing; this is not an error.`,
      inputSchema,
      outputSchema: {
        ...paginatedOutputShape,
        items: z.array(z.object(summaryOutputShape)),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        // The library is local files, not a remote service.
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const params = inputSchema.parse(args);
        let items = library.list(kind);

        const phase = "phase" in params ? params.phase : undefined;
        if (phase) items = items.filter((i) => i.phase === phase);

        const page = paginate(items, params.offset, params.limit);

        if (page.total === 0) {
          const detail = phase ? ` in phase '${phase}'` : "";
          return toolResult(`No ${doc.plural} found${detail}.`, { ...page }, "");
        }

        const title = phase ? `${doc.listTitle}: ${phase}` : doc.listTitle;
        const text =
          params.response_format === ResponseFormat.MARKDOWN
            ? renderSummaries(title, page)
            : JSON.stringify(page, null, 2);

        return toolResult(
          text,
          { ...page },
          `Use limit/offset to page, or response_format='json' for a compact form.`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}

// ── get ──────────────────────────────────────────────────────────────────────

function registerGet(server: McpServer, library: Library, kind: ContentKind, doc: CollectionDoc): void {
  const inputSchema = z.object({ ...nameField(kind, doc), ...formatField }).strict();

  server.registerTool(
    `agent_skills_get_${kind}`,
    {
      title: doc.getTitle,
      description: `Fetch the full markdown body of one ${kind} from the agent-skills library.

${doc.what}

Args:
  - name (string): the ${kind}'s slug, e.g. '${library.names(kind)[0] ?? "example"}'
  - response_format ('markdown' | 'json'): 'markdown' returns the document itself; 'json' wraps it with metadata (default 'markdown')

Returns (json):
  {
    "name": string,
    "kind": "${kind}",
    "description": string,     // from frontmatter
    "path": string,            // path within the library, for provenance
    ${kind === "skill" ? '"phase": string,           // lifecycle phase\n    ' : ""}"length": number,          // body length in characters
    "body": string             // the full markdown
  }

Examples:
${doc.examples.map((e) => `  - ${e}`).join("\n")}

Errors:
  - Returns "Error: no ${kind} named '<name>'" with close matches and a pointer to agent_skills_list_${doc.plural}.
  - Long bodies are truncated at 25000 characters with an explicit marker.`,
      inputSchema,
      outputSchema: {
        ...summaryOutputShape,
        length: z.number(),
        body: z.string(),
        truncated: z.boolean().optional(),
        truncation_message: z.string().optional(),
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
        const item = library.get(kind, params.name);

        const text =
          params.response_format === ResponseFormat.MARKDOWN
            ? `# ${summaryText(item)}\n\n> ${item.description}\n>\n> Source: \`${item.path}\`\n\n---\n\n${item.body}`
            : JSON.stringify(item, null, 2);

        return toolResult(
          text,
          { ...item },
          `Read '${item.path}' directly for the complete document.`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
