/**
 * Content loading for the agent-skills library.
 *
 * The library is a directory of markdown on disk, so this module is the whole
 * "API client": it locates the library root, indexes the four content
 * collections, and reads item bodies. Everything is cached after first read —
 * the library does not change under a running server.
 */

import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { dirname, join, resolve, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { PHASES, SLUG_PATTERN, type Phase } from "./constants.js";
import type { ContentItem, ContentKind, ContentSummary } from "./types.js";

/**
 * Raised when a request names an item that does not exist.
 *
 * The requested slug is `itemName`, not `name` — `name` is taken by Error and
 * shadowing it would break instanceof-style error reporting.
 */
export class NotFoundError extends Error {
  constructor(
    readonly kind: ContentKind,
    readonly itemName: string,
    readonly available: string[],
  ) {
    super(`No ${kind} named '${itemName}'`);
    this.name = "NotFoundError";
  }
}

/** Raised when the library root cannot be located or is missing content. */
export class LibraryError extends Error {}

// ── locating the library ─────────────────────────────────────────────────────

/**
 * Resolve the agent-skills library root.
 *
 * Order: AGENT_SKILLS_ROOT if set, else walk up from this file looking for the
 * `skills/` + `agents/` pair that identifies the repo. The walk is what lets
 * the server work when installed inside the repo without any configuration.
 */
export function findLibraryRoot(explicit?: string): string {
  const candidates: string[] = [];

  const fromEnv = explicit ?? process.env["AGENT_SKILLS_ROOT"];
  if (fromEnv) {
    const root = resolve(fromEnv);
    if (!isLibraryRoot(root)) {
      throw new LibraryError(
        `AGENT_SKILLS_ROOT points at '${root}', which is not an agent-skills checkout ` +
          `(expected 'skills/' and 'agents/' directories inside it). ` +
          `Set AGENT_SKILLS_ROOT to the repository root.`,
      );
    }
    return root;
  }

  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 10; i++) {
    candidates.push(dir);
    if (isLibraryRoot(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  throw new LibraryError(
    `Could not locate the agent-skills library. Looked in: ${candidates.join(", ")}. ` +
      `Set AGENT_SKILLS_ROOT to the repository root (the directory containing 'skills/' and 'agents/').`,
  );
}

function isLibraryRoot(dir: string): boolean {
  return isDir(join(dir, "skills")) && isDir(join(dir, "agents"));
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Join `segments` onto `root` and refuse the result if it escapes `root`.
 *
 * Item names arrive from tool callers. They are already constrained by a Zod
 * slug pattern, but path construction is the one place where a bypass would be
 * severe, so it is checked again here rather than trusted from the schema.
 */
export function resolveWithin(root: string, ...segments: string[]): string {
  const target = resolve(root, ...segments);
  const rel = relative(root, target);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new LibraryError(`Refusing to read outside the library root: ${segments.join("/")}`);
  }
  return target;
}

// ── frontmatter ──────────────────────────────────────────────────────────────

interface Parsed {
  frontmatter: Record<string, string>;
  body: string;
}

/**
 * Split leading `---` delimited YAML frontmatter from the body.
 *
 * Deliberately not a YAML parser: these files use flat `key: value` pairs, and
 * a description routinely contains ':' and '#', which a naive YAML pass would
 * mangle. Everything after the first colon is taken verbatim as the value.
 */
export function parseFrontmatter(raw: string): Parsed {
  const text = raw.startsWith("﻿") ? raw.slice(1) : raw;
  if (!text.startsWith("---")) return { frontmatter: {}, body: text };

  const lines = text.split("\n");
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]?.trim() === "---") {
      end = i;
      break;
    }
  }
  if (end === -1) return { frontmatter: {}, body: text };

  const frontmatter: Record<string, string> = {};
  let currentKey: string | null = null;
  for (const line of lines.slice(1, end)) {
    const match = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (match?.[1] !== undefined) {
      currentKey = match[1];
      frontmatter[currentKey] = stripQuotes((match[2] ?? "").trim());
    } else if (currentKey && line.trim()) {
      // Continuation of a wrapped value.
      frontmatter[currentKey] = `${frontmatter[currentKey]} ${line.trim()}`.trim();
    }
  }

  return { frontmatter, body: lines.slice(end + 1).join("\n").replace(/^\n+/, "") };
}

function stripQuotes(v: string): string {
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    return v.slice(1, -1);
  }
  return v;
}

/** First markdown heading, used as a description for files without frontmatter. */
function firstHeading(body: string): string {
  for (const line of body.split("\n")) {
    const m = /^#{1,3}\s+(.+?)\s*$/.exec(line);
    if (m?.[1]) return m[1];
  }
  return "";
}

/** First non-empty prose line after the heading, for a fuller description. */
function firstProse(body: string): string {
  const lines = body.split("\n");
  let seenHeading = false;
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith("#")) {
      seenHeading = true;
      continue;
    }
    if (seenHeading && !t.startsWith("```") && !t.startsWith("|") && !t.startsWith("-")) {
      return t.length > 300 ? `${t.slice(0, 297)}...` : t;
    }
  }
  return "";
}

// ── phase mapping ────────────────────────────────────────────────────────────

/**
 * Parse the "Skills by Phase" table out of CLAUDE.md.
 *
 * Read from the file rather than hardcoded so the mapping cannot drift from
 * the library. A skill missing from the table is reported as "uncategorized".
 */
function loadPhaseMap(root: string): Map<string, Phase> {
  const map = new Map<string, Phase>();
  const claudeMd = join(root, "CLAUDE.md");
  if (!existsSync(claudeMd)) return map;

  const text = readFileSync(claudeMd, "utf8");
  for (const line of text.split("\n")) {
    const m = /^\*\*([A-Za-z]+):\*\*\s*(.+)$/.exec(line.trim());
    if (!m?.[1] || !m[2]) continue;
    const phase = m[1].toLowerCase() as Phase;
    if (!PHASES.includes(phase)) continue;
    for (const slug of m[2].split(",")) {
      const s = slug.trim();
      if (s) map.set(s, phase);
    }
  }
  return map;
}

// ── collections ──────────────────────────────────────────────────────────────

interface CollectionSpec {
  kind: ContentKind;
  /** Directory relative to the library root. */
  dir: string;
  /** How item files are laid out inside that directory. */
  layout: "dir-per-item" | "file-per-item";
  /** Basenames to skip (indexes, not content). */
  exclude?: string[];
}

const COLLECTIONS: Record<ContentKind, CollectionSpec> = {
  skill: { kind: "skill", dir: "skills", layout: "dir-per-item" },
  agent: { kind: "agent", dir: "agents", layout: "file-per-item", exclude: ["README"] },
  reference: { kind: "reference", dir: "references", layout: "file-per-item" },
  command: { kind: "command", dir: join(".claude", "commands"), layout: "file-per-item" },
};

/** Absolute path to an item's markdown file. */
function itemPath(root: string, spec: CollectionSpec, name: string): string {
  return spec.layout === "dir-per-item"
    ? resolveWithin(root, spec.dir, name, "SKILL.md")
    : resolveWithin(root, spec.dir, `${name}.md`);
}

/**
 * The library, indexed once at construction.
 *
 * Holds only metadata up front; bodies are read on demand and memoized, so
 * listing 24 skills does not pull 250KB of markdown into memory.
 */
export class Library {
  private readonly phases: Map<string, Phase>;
  private readonly index = new Map<ContentKind, ContentSummary[]>();
  private readonly bodies = new Map<string, ContentItem>();

  constructor(readonly root: string) {
    this.phases = loadPhaseMap(root);
    for (const spec of Object.values(COLLECTIONS)) {
      this.index.set(spec.kind, this.indexCollection(spec));
    }
    if ((this.index.get("skill") ?? []).length === 0) {
      throw new LibraryError(
        `Found no skills under '${join(root, "skills")}'. ` +
          `Check that AGENT_SKILLS_ROOT points at a complete agent-skills checkout.`,
      );
    }
  }

  private indexCollection(spec: CollectionSpec): ContentSummary[] {
    const dir = join(this.root, spec.dir);
    if (!isDir(dir)) return [];

    const names: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (spec.layout === "dir-per-item") {
        if (entry.isDirectory() && existsSync(join(dir, entry.name, "SKILL.md"))) names.push(entry.name);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        const base = entry.name.slice(0, -3);
        if (!spec.exclude?.includes(base)) names.push(base);
      }
    }

    return names
      .filter((n) => SLUG_PATTERN.test(n))
      .sort()
      .map((name) => this.summarize(spec, name))
      .filter((s): s is ContentSummary => s !== null);
  }

  private summarize(spec: CollectionSpec, name: string): ContentSummary | null {
    let raw: string;
    try {
      raw = readFileSync(itemPath(this.root, spec, name), "utf8");
    } catch {
      return null;
    }
    const { frontmatter, body } = parseFrontmatter(raw);
    const description = frontmatter["description"] ?? firstProse(body) ?? firstHeading(body);

    const summary: ContentSummary = {
      name: frontmatter["name"] ?? name,
      kind: spec.kind,
      description: description || `(no description)`,
      path: relative(this.root, itemPath(this.root, spec, name)),
    };
    if (spec.kind === "skill") summary.phase = this.phases.get(name) ?? "uncategorized";
    return summary;
  }

  /** All items of a kind, sorted by name. */
  list(kind: ContentKind): ContentSummary[] {
    return this.index.get(kind) ?? [];
  }

  /** Every item across every kind. */
  all(): ContentSummary[] {
    return (Object.keys(COLLECTIONS) as ContentKind[]).flatMap((k) => this.list(k));
  }

  /** Valid names for a kind, for use in error messages. */
  names(kind: ContentKind): string[] {
    return this.list(kind).map((s) => s.name);
  }

  /**
   * Load an item with its body.
   *
   * @throws NotFoundError when no item of that kind has that name.
   */
  get(kind: ContentKind, name: string): ContentItem {
    const cacheKey = `${kind}:${name}`;
    const cached = this.bodies.get(cacheKey);
    if (cached) return cached;

    const summary = this.list(kind).find((s) => s.name === name);
    if (!summary) throw new NotFoundError(kind, name, this.names(kind));

    const spec = COLLECTIONS[kind];
    // Index by directory/file basename, which is the slug, not the possibly
    // different `name:` field inside the frontmatter.
    const slug = summary.path.split("/").filter((p) => p !== "SKILL.md").pop()!.replace(/\.md$/, "");
    const raw = readFileSync(itemPath(this.root, spec, slug), "utf8");
    const { body } = parseFrontmatter(raw);

    const item: ContentItem = { ...summary, body, length: body.length };
    this.bodies.set(cacheKey, item);
    return item;
  }
}
