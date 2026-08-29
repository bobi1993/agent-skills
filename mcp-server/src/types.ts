import type { Phase } from "./constants.js";

/** The four kinds of content the library publishes. */
export type ContentKind = "skill" | "agent" | "reference" | "command";

/** A content item's metadata, without its body. */
export interface ContentSummary {
  /** Slug, and the identifier every `get_*` tool takes. */
  name: string;
  kind: ContentKind;
  /** From frontmatter, or the first heading for files that have none. */
  description: string;
  /** Path relative to the library root, for provenance. */
  path: string;
  /** Lifecycle phase. Only meaningful for skills. */
  phase?: Phase;
}

/** A content item with its full markdown body. */
export interface ContentItem extends ContentSummary {
  /** Everything after the frontmatter block. */
  body: string;
  /** Body length in characters, before any truncation. */
  length: number;
}

/** A single hit from a cross-content search. */
export interface SearchHit extends ContentSummary {
  /** Number of times the query matched in this item. */
  matches: number;
  /** Matching lines with surrounding context, capped per item. */
  excerpts: string[];
}

/** Envelope shared by every paginated list response. */
export interface Paginated<T> {
  total: number;
  count: number;
  offset: number;
  items: T[];
  has_more: boolean;
  next_offset?: number;
  truncated?: boolean;
  truncation_message?: string;
}
