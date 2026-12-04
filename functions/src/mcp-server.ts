/**
 * Remote MCP server — Streamable HTTP, stateless, OAuth-protected.
 *
 * Reachable at https://app.exit1.dev/mcp/v1 (Hosting rewrite → this function).
 *
 * Stateless is the right shape for Cloud Functions: every request builds its own
 * Server + transport, handles one JSON-RPC message and exits. No session state
 * survives between invocations, which matters because instances come and go and
 * there is no sticky routing.
 *
 * Auth: a Bearer access token minted by mcp-oauth.ts. A missing or bad token
 * gets a 401 carrying WWW-Authenticate with the resource-metadata pointer — that
 * header is what makes a client discover our authorization server and start the
 * browser flow, so it must be present on every unauthenticated response.
 */

import { onRequest } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { resolveBearerToken, isBearerTokenCached, buildWwwAuthenticate } from "./mcp-oauth";
import { CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV } from "./env";
import { AGENT_SIGNUP_HINT } from "./agent-signup-policy";
import { InvalidTokenGuard, MCP_ALLOWED_METHODS, isMcpTransportMethod } from "./mcp-http-policy";
import { FixedWindowRateLimiter, getClientIp } from "./rate-limit";
import {
  MCP_TOOLS,
  MCP_TOOLS_BY_NAME,
  MCP_PROMPTS,
  PublicApiClient,
  ToolError,
} from "./mcp-tools";
import { hasScope } from "./api-scopes";

// 20 bad tokens a minute per address, then 429 until the minute is up.
const invalidTokenGuard = new InvalidTokenGuard(20, 60_000);
// A blocked address is often shared (an office, a CI provider), so a valid
// token must still get through. Tokens validated in the last minute pass with
// no lookup; anything else from a blocked address gets this many lookups a
// minute, which keeps the guard's point (bounded Firestore reads for junk).
const BLOCKED_LOOKUPS_PER_MINUTE = 60;
const blockedLookupLimiter = new FixedWindowRateLimiter({ windowMs: 60_000, maxKeys: 10_000 });

const SERVER_NAME = "exit1";
const SERVER_VERSION = "1.0.0";

const SERVER_INSTRUCTIONS = `Exit1 is uptime monitoring for websites, APIs, domains and cron jobs.

When a user asks you to set up monitoring, start with get_account to learn their
plan limits, then read their repository to find what should actually be monitored
rather than asking them to type URLs. Finish by calling send_test_alert so they
see a real alert arrive — a channel that was never tested is the most common way
monitoring silently fails.

The setup_monitoring prompt contains the full playbook.`;

function buildServer(accessToken: string, scopes: string[]): Server {
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: { tools: {}, prompts: {} },
      instructions: SERVER_INSTRUCTIONS,
    }
  );

  const api = new PublicApiClient(accessToken);

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: MCP_TOOLS.map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: {
        title: tool.title,
        readOnlyHint: tool.readOnly,
        destructiveHint: tool.name === "delete_check",
        idempotentHint: tool.readOnly || tool.name === "update_check" || tool.name === "toggle_check",
        openWorldHint: true,
      },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const tool = MCP_TOOLS_BY_NAME.get(name);

    if (!tool) {
      return {
        content: [{ type: "text" as const, text: `Unknown tool: ${name}` }],
        isError: true,
      };
    }

    const needed = tool.scope;
    if (!hasScope(scopes, needed)) {
      return {
        content: [
          {
            type: "text" as const,
            text: `This connection was not granted the "${needed}" scope, so ${name} is unavailable. Reconnect at https://app.exit1.dev/mcp to grant it.`,
          },
        ],
        isError: true,
      };
    }

    try {
      const result = await tool.handler((args || {}) as Record<string, unknown>, api);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        structuredContent: result && typeof result === "object" ? (result as Record<string, unknown>) : undefined,
      };
    } catch (error) {
      // Tool errors go back as isError content, not protocol errors — the model
      // should see the message and correct itself (wrong interval, plan limit
      // reached, duplicate URL) rather than have the call blow up.
      const message = error instanceof ToolError ? error.message : error instanceof Error ? error.message : String(error);
      logger.warn("MCP tool call failed", { tool: name, message });
      return {
        content: [{ type: "text" as const, text: message }],
        isError: true,
      };
    }
  });

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: MCP_PROMPTS.map((prompt) => ({
      name: prompt.name,
      title: prompt.title,
      description: prompt.description,
    })),
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const prompt = MCP_PROMPTS.find((p) => p.name === request.params.name);
    if (!prompt) {
      throw new Error(`Unknown prompt: ${request.params.name}`);
    }
    return {
      description: prompt.description,
      messages: [
        {
          role: "user" as const,
          content: { type: "text" as const, text: prompt.text },
        },
      ],
    };
  });

  return server;
}

export const mcpServer = onRequest(
  {
    // Tool calls hop through the public API, so give them room; the default 60s
    // is tight when a test email and a webhook delivery land in the same turn.
    timeoutSeconds: 120,
    memory: "512MiB",
    maxInstances: 20,
    // resolveBearerToken asks Clerk whether an agent-signup account has been
    // signed into; without the key those tokens fail closed.
    secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
  },
  async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", MCP_ALLOWED_METHODS);
    res.set(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID"
    );
    res.set("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    const authHeader = (req.header("authorization") || req.header("Authorization") || "").trim();
    const token = /^Bearer\s+/i.test(authHeader) ? authHeader.replace(/^Bearer\s+/i, "").trim() : "";

    if (!token) {
      res.set("WWW-Authenticate", buildWwwAuthenticate());
      res.status(401).json({
        jsonrpc: "2.0",
        // OAuth-capable clients act on WWW-Authenticate and never read this;
        // an agent calling over plain HTTP does, so tell it how to get an account.
        error: { code: -32001, message: "Authorization required", data: { no_account: AGENT_SIGNUP_HINT } },
        id: null,
      });
      return;
    }

    const ip = getClientIp(req);
    const tooManyInvalid = (): void => {
      res.set("Retry-After", "60");
      res.status(429).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Too many requests with an invalid access token. Try again in a minute." },
        id: null,
      });
    };
    // The guard only ever rejects INVALID tokens. From a blocked address a
    // token is still resolved (from cache for free, otherwise by a rationed
    // lookup), and a valid one is served as normal.
    const blocked = invalidTokenGuard.isBlocked(ip);
    if (
      blocked &&
      !isBearerTokenCached(token) &&
      !blockedLookupLimiter.consume(`blocked:${ip}`, BLOCKED_LOOKUPS_PER_MINUTE).allowed
    ) {
      tooManyInvalid();
      return;
    }

    const principal = await resolveBearerToken(token);
    if (!principal) {
      invalidTokenGuard.recordFailure(ip);
      if (blocked) {
        tooManyInvalid();
        return;
      }
      res.set("WWW-Authenticate", buildWwwAuthenticate("The access token is invalid or expired"));
      res.status(401).json({
        jsonrpc: "2.0",
        error: { code: -32001, message: "Invalid or expired access token" },
        id: null,
      });
      return;
    }

    // Only POST goes to the transport. A GET would open the standalone SSE
    // stream and hold this instance until the function timeout (see
    // mcp-http-policy.ts for the bill that produced); DELETE has no session to
    // end. This sits after auth on purpose: the 401 + WWW-Authenticate above is
    // how clients discover the authorization server, and some probe with GET.
    if (!isMcpTransportMethod(req.method)) {
      res.set("Allow", MCP_ALLOWED_METHODS);
      res.status(405).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed" },
        id: null,
      });
      return;
    }

    // Stateless mode: no session id, and JSON replies to POST rather than an
    // SSE body. Note that `enableJsonResponse` says nothing about the standalone
    // GET stream; that is what the 405 above is for.
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    const server = buildServer(token, principal.scopes);

    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });

    try {
      await server.connect(transport);
      // Firebase has already consumed and parsed the body, so hand the parsed
      // value in — the transport would otherwise wait on a stream that never emits.
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      logger.error("MCP request handling failed", { userId: principal.userId, error });
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  }
);
