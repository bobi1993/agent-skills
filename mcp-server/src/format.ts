/**
 * Shared response construction: pagination, truncation, and the
 * markdown/JSON split. Every tool routes its output through here so the
 * envelope shape stays identical across the server.
 */

import { z } from "zod";
import { CHARACTER_LIMIT, DEFAULT_LIMIT, MAX_LIMIT } from "./constants.js";
import { NotFoundError, LibraryError } from "./content.js";
import type { ContentSummary, Paginated } from "./types.js";

export enum ResponseFormat {
  MARKDOWN = "markdown",
  JSON = "json",
}

/** Pagination + format fields shared by every list-style tool. */
export const paginationFields = {
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_LIMIT)
    .default(DEFAULT_LIMIT)
    .describe(`Maximum items to return (1-${MAX_LIMIT}, default ${DEFAULT_LIMIT})`),
  offset: z.number().int().min(0).default(0).describe("Items to skip, for paging through results"),
  response_format: z
    .nativeEnum(ResponseFormat)
    .default(ResponseFormat.MARKDOWN)
    .describe("'markdown' for human-readable output, 'json' for machine-readable"),
};

/** The `response_format` field alone, for tools that return a single item. */
export const formatField = {
  response_format: paginationFields.response_format,
};

/** Shape of a paginated envelope, for tool `outputSchema` declarations. */
export const paginatedOutputShape = {
  total: z.number().describe("Total items matching the request, before paging"),
  count: z.number().describe("Items in this response"),
  offset: z.number().describe("Offset this page started at"),
  has_more: z.boolean().describe("Whether more items remain"),
  next_offset: z.number().optional().describe("Offset to pass to fetch the next page"),
  truncated: z.boolean().optional().describe("Whether the response was shortened to fit the size limit"),
  truncation_message: z.string().optional().describe("How to retrieve what was cut"),
};

/** Metadata fields common to every content item, for `outputSchema`. */
export const summaryOutputShape = {
  name: z.string(),
  kind: z.string(),
  description: z.string(),
  path: z.string(),
  phase: z.string().optional(),
};

/** Slice `items` into a pagination envelope. */
export function paginate<T>(items: T[], offset: number, limit: number): Paginated<T> {
  const page = items.slice(offset, offset + limit);
  const consumed = offset + page.length;
  const result: Paginated<T> = {
    total: items.length,
    count: page.length,
    offset,
    items: page,
    has_more: items.length > consumed,
  };
  if (result.has_more) result.next_offset = consumed;
  return result;
}

/**
 * A tool result carrying both a text rendering and structured data.
 *
 * The index signature is required by the SDK's CallToolResult type, which
 * permits arbitrary extra keys.
 */
export interface ToolResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/**
 * Build a tool result, enforcing CHARACTER_LIMIT on the text rendering.
 *
 * Truncation is reported in both the text and the structured payload so an
 * agent can tell that it is looking at a partial answer and knows how to get
 * the rest.
 */
export function toolResult(text: string, structured: Record<string, unknown>, hint: string): ToolResult {
  if (text.length <= CHARACTER_LIMIT) {
    return { content: [{ type: "text", text }], structuredContent: structured };
  }
  const message = `Response truncated at ${CHARACTER_LIMIT} characters (full length ${text.length}). ${hint}`;
  return {
    content: [{ type: "text", text: `${text.slice(0, CHARACTER_LIMIT)}\n\n[...] ${message}` }],
    structuredContent: { ...structured, truncated: true, truncation_message: message },
  };
}

/** Render an error as a tool-level failure with an actionable next step. */
export function errorResult(error: unknown): ToolResult {
  let text: string;
  if (error instanceof NotFoundError) {
    const suggestions = suggest(error.itemName, error.available);
    text =
      `Error: no ${error.kind} named '${error.itemName}'.` +
      (suggestions.length ? ` Did you mean: ${suggestions.join(", ")}?` : "") +
      ` Call agent_skills_list_${error.kind}s to see all ${error.available.length} available.`;
  } else if (error instanceof LibraryError) {
    text = `Error: ${error.message}`;
  } else if (error instanceof z.ZodError) {
    text = `Error: invalid arguments. ${error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`;
  } else {
    text = `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
  return { content: [{ type: "text", text }], isError: true };
}

/** Closest names by shared-prefix and substring, for "did you mean". */
function suggest(query: string, available: string[]): string[] {
  const q = query.toLowerCase();
  return available
    .map((name) => {
      const n = name.toLowerCase();
      let score = 0;
      if (n === q) score = 100;
      else if (n.includes(q) || q.includes(n)) score = 50;
      else {
        let i = 0;
        while (i < n.length && i < q.length && n[i] === q[i]) i++;
        score = i;
      }
      return { name, score };
    })
    .filter((c) => c.score >= 3)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((c) => c.name);
}

/** Render a list of item summaries as markdown. */
export function renderSummaries(title: string, page: Paginated<ContentSummary>): string {
  const lines = [`# ${title}`, "", `Showing ${page.count} of ${page.total}.`, ""];
  for (const item of page.items) {
    lines.push(`## ${item.name}`);
    if (item.phase) lines.push(`*Phase: ${item.phase}*`);
    lines.push("", item.description, "", `\`${item.path}\``, "");
  }
  if (page.has_more) {
    lines.push(`More available — call again with offset=${page.next_offset}.`);
  }
  return lines.join("\n");
}
