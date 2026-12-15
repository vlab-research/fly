'use strict';

/*
 * Transport wiring for the MCP endpoint.
 *
 * Mounted at /api/v1/mcp, inside the auth middleware applied to the whole
 * /api/v1 tree in server.js. That middleware decides who the caller is, and
 * req.user.email is the identity every tool scopes on, as every REST
 * controller does. This file never verifies a credential itself: a second way
 * to say who you are is a second way to get it wrong.
 *
 * What it does decide is which kind of caller it serves: only fly_ API keys,
 * the one credential that carries the scope list TOOL_SCOPES is checked
 * against. The middleware also admits the dashboard's Auth0 login and
 * internal service JWTs, and those carry no scopes, so they are refused here.
 *
 * Stateless mode, one transport per request. Sessions would pin a client to the
 * pod that issued the session id, which is wrong behind a load balancer with
 * more than one replica.
 */

const router = require('express').Router();
const {
  StreamableHTTPServerTransport,
} = require('@modelcontextprotocol/sdk/server/streamableHttp.js');

const { buildServer } = require('./mcp.server');
const { API_KEY_REQUIRED, API_KEY_REQUIRED_MESSAGE, hasScopeList } = require('./mcp.core');
const { log } = require('../../lib/log');

const jsonRpcError = (code, message, data) => ({
  jsonrpc: '2.0',
  error: data === undefined ? { code, message } : { code, message, data },
  id: null,
});

async function handlePost(req, res) {
  const email = req.user && req.user.email;

  // The middleware should have made this impossible; failing loudly beats
  // running a tool with an undefined owner, which would scope queries to
  // "everyone".
  if (!email) {
    return res.status(401).json(jsonRpcError(-32001, 'Unauthorized: no user on request'));
  }

  // 403, not 401: the credential is valid, just the wrong kind for this
  // endpoint. MCP clients answer a 401 by starting a sign-in flow, which
  // cannot produce an API key and would only send the same token back.
  if (!hasScopeList(req.apiScopes)) {
    return res
      .status(403)
      .json(jsonRpcError(-32001, API_KEY_REQUIRED_MESSAGE, { reason: API_KEY_REQUIRED }));
  }

  // The dispatcher enforces the per-tool scope because this path is delegated.
  const server = buildServer({ email, scopes: req.apiScopes });

  // `sessionIdGenerator: undefined` is what selects stateless mode.
  // `enableJsonResponse` makes a tool call answer as one application/json
  // response instead of an SSE stream: nothing here streams partial results,
  // and a long-lived event stream through an ingress that buffers responses is
  // a hang rather than an error.
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  res.on('close', () => {
    Promise.resolve(transport.close()).catch(() => {});
    Promise.resolve(server.close()).catch(() => {});
  });

  try {
    await server.connect(transport);
    // express.json() (server.js) has already drained the body, so it is handed
    // over explicitly — the transport would otherwise wait forever on a stream
    // that has already ended.
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    log.error({ err }, 'mcp request failed');
    if (!res.headersSent) {
      res.status(500).json(jsonRpcError(-32603, 'Internal server error'));
    }
  }
}

// Stateless servers have nothing to stream unprompted and no session to delete.
function methodNotAllowed(req, res) {
  res
    .status(405)
    .set('Allow', 'POST')
    .json(
      jsonRpcError(
        -32000,
        `Method not allowed: this MCP endpoint is stateless, so only POST is supported ` +
          `(got ${req.method}).`,
      ),
    );
}

router.post('/', handlePost);
router.get('/', methodNotAllowed);
router.delete('/', methodNotAllowed);

module.exports = router;
