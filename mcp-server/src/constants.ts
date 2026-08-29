/** Shared constants for the agent-skills MCP server. */

export const SERVER_NAME = "agent-skills-mcp-server";
export const SERVER_VERSION = "1.0.0";

/**
 * Maximum characters in a single tool response. Full SKILL.md bodies run to
 * ~10-25KB, so `get_*` tools can legitimately approach this; responses over
 * the limit are truncated with an explicit marker rather than silently cut.
 */
export const CHARACTER_LIMIT = 25_000;

export const DEFAULT_LIMIT = 25;
export const MAX_LIMIT = 100;

/**
 * Lifecycle phases, in the order the library presents them. Sourced from the
 * "Skills by Phase" section of CLAUDE.md; a skill not listed there is
 * reported as "uncategorized" rather than being dropped.
 */
export const PHASES = ["define", "plan", "build", "verify", "review", "ship", "uncategorized"] as const;

export type Phase = (typeof PHASES)[number];

/**
 * Slug of a content item: lowercase alphanumerics and dashes. Every filename
 * in the library conforms to this, and constraining it here is what makes
 * path construction safe (see resolveWithin in content.ts).
 */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
