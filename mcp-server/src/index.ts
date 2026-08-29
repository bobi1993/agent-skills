#!/usr/bin/env node
/**
 * MCP server for the agent-skills library.
 *
 * Exposes the library's skills, agent personas, reference checklists and slash
 * commands over MCP, so clients other than Claude Code can discover and read
 * them. Read-only: the server never writes to the library.
 *
 * Transport is stdio by default (the library is local files, so a subprocess
 * is the natural shape). Set TRANSPORT=http to serve over streamable HTTP.
 *
 * Configuration:
 *   AGENT_SKILLS_ROOT  path to the agent-skills checkout (auto-detected when
 *                      the server lives inside the repo)
 *   TRANSPORT          'stdio' (default) or 'http'
 *   PORT               HTTP port (default 3000); HTTP binds 127.0.0.1 only
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SERVER_NAME, SERVER_VERSION } from "./constants.js";
import { Library, LibraryError, findLibraryRoot } from "./content.js";
import { registerCollectionTools } from "./tools/collections.js";
import { registerSearchTool } from "./tools/search.js";

function usage(): string {
  return `${SERVER_NAME} v${SERVER_VERSION}

MCP server exposing the agent-skills library: skills, agent personas,
reference checklists, and slash commands.

Usage:
  agent-skills-mcp-server [--help] [--version]

Environment:
  AGENT_SKILLS_ROOT   Path to the agent-skills checkout. Auto-detected by
                      walking up from this file when unset.
  TRANSPORT           'stdio' (default) or 'http'.
  PORT                Port for TRANSPORT=http (default 3000, bound to 127.0.0.1).

Tools:
  agent_skills_search              Search all content, ranked, with excerpts
  agent_skills_list_skills         List skills (filterable by lifecycle phase)
  agent_skills_get_skill           Read one skill
  agent_skills_list_agents         List agent personas
  agent_skills_get_agent           Read one persona
  agent_skills_list_references     List reference checklists
  agent_skills_get_reference       Read one checklist
  agent_skills_list_commands       List slash commands
  agent_skills_get_command         Read one command
`;
}

function buildServer(library: Library): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerSearchTool(server, library);
  registerCollectionTools(server, library);
  return server;
}

async function runStdio(server: McpServer): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stdout is the JSON-RPC channel; diagnostics must go to stderr.
  console.error(`${SERVER_NAME} v${SERVER_VERSION} ready on stdio`);
}

async function runHttp(server: McpServer): Promise<void> {
  const { default: express } = await import("express");
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  app.post("/mcp", async (req, res) => {
    // A fresh stateless transport per request: no session state to leak
    // between clients, and no request-id collisions.
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => void transport.close());
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  const port = Number.parseInt(process.env["PORT"] ?? "3000", 10);
  // Bind loopback only — this server exposes local files and has no auth.
  app.listen(port, "127.0.0.1", () => {
    console.error(`${SERVER_NAME} v${SERVER_VERSION} ready on http://127.0.0.1:${port}/mcp`);
  });
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(usage());
    return;
  }
  if (argv.includes("--version") || argv.includes("-v")) {
    process.stdout.write(`${SERVER_VERSION}\n`);
    return;
  }

  let library: Library;
  try {
    library = new Library(findLibraryRoot());
  } catch (error) {
    if (error instanceof LibraryError) {
      console.error(`ERROR: ${error.message}`);
      process.exit(1);
    }
    throw error;
  }

  console.error(
    `Loaded ${library.list("skill").length} skills, ${library.list("agent").length} agents, ` +
      `${library.list("reference").length} references, ${library.list("command").length} commands ` +
      `from ${library.root}`,
  );

  const server = buildServer(library);
  if ((process.env["TRANSPORT"] ?? "stdio") === "http") {
    await runHttp(server);
  } else {
    await runStdio(server);
  }
}

main().catch((error: unknown) => {
  console.error("Fatal:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
