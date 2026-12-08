import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { LAZY_OAUTH_INSTRUCTIONS, PROMPTS, buildTools } from './catalog.js';
import { KEY_URL, USER_AGENT, VERSION, log } from './config.js';
import {
  augmentTools,
  completeLocalUpload,
  downloadJobArtifacts,
  prepareLocalAddInput,
  toolErrorResult,
} from './local-files.js';
import { FileOAuthProvider, signIn } from './oauth.js';

const isRequest = (m) => m && typeof m === 'object' && 'method' in m && 'id' in m;

const POST_PREFIX = 'Error POSTing to endpoint: ';

/** Turn a transport error into one readable line, using the hosted error body when present. */
function describe(err, usingKey) {
  const raw = err?.message || String(err);
  const at = raw.indexOf(POST_PREFIX);
  if (!(err instanceof StreamableHTTPError) || at < 0) return raw;
  let text = raw.slice(at + POST_PREFIX.length);
  try {
    const body = JSON.parse(text).error || {};
    text = [`HTTP ${body.http_status || err.code}`, body.code, body.message, body.fix_hint && `Fix: ${body.fix_hint}`]
      .filter(Boolean)
      .join(' ');
  } catch {
    text = `HTTP ${err.code} ${text}`.trim();
  }
  if (err.code === 401 && usingKey) text += ` Check SPATIAL_API_KEY (get a key at ${KEY_URL}).`;
  return text;
}

const isPostError = (err) => err instanceof StreamableHTTPError && String(err.message).includes(POST_PREFIX);

function isAuthError(err) {
  return err instanceof UnauthorizedError || (err instanceof StreamableHTTPError && err.code === 401);
}

/**
 * Bridge a local stdio MCP stream to the hosted Streamable HTTP MCP server.
 *
 * When `signInFirst` is true (interactive OAuth with no saved tokens yet),
 * `initialize` and `tools/list` are answered locally right away so MCP clients
 * never time out waiting for a browser login. The first tool call triggers the
 * browser sign-in, initializes the remote session transparently, and runs.
 *
 * Also adds local-connector helpers:
 * - `add_input` with `local_path`: hashes and uploads the file automatically.
 * - `submit` / `get_job` with `save_dir`: downloads succeeded artifacts to disk.
 *
 * auth: { type: 'key', key } or { type: 'oauth' }
 */
export async function runProxy({ url, auth, signInFirst = false }) {
  const serverUrl = new URL(url);
  const local = new StdioServerTransport();
  const provider = auth.type === 'oauth' ? new FileOAuthProvider(url) : undefined;

  let remote;
  let protocolVersion;
  const initIds = new Set();
  const pendingIntercepts = new Map();
  let pendingInternalInit = null;
  let closing = false;

  let needsAuth = Boolean(signInFirst && auth.type === 'oauth');
  let savedInitParams = {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'spatial-compiler-mcp', version: VERSION },
  };

  const makeRemote = (sessionId) => {
    const headers = { 'User-Agent': USER_AGENT };
    if (auth.type === 'key') headers.Authorization = `Bearer ${auth.key}`;
    const transport = new StreamableHTTPClientTransport(serverUrl, {
      requestInit: { headers },
      authProvider: provider,
      sessionId,
    });
    if (protocolVersion) transport.setProtocolVersion(protocolVersion);
    transport.onmessage = (message) => {
      if (pendingInternalInit && 'id' in message && message.id === pendingInternalInit.id && !('method' in message)) {
        const { resolve, reject } = pendingInternalInit;
        pendingInternalInit = null;
        if (message.error) {
          reject(new Error(message.error.message || 'Remote initialize failed'));
          return;
        }
        if (message.result?.protocolVersion) {
          protocolVersion = message.result.protocolVersion;
          transport.setProtocolVersion(protocolVersion);
        }
        resolve(message.result);
        return;
      }

      if ('id' in message && initIds.has(message.id) && !('method' in message)) {
        initIds.delete(message.id);
        if (message.result?.protocolVersion) {
          protocolVersion = message.result.protocolVersion;
          transport.setProtocolVersion(protocolVersion);
        }
      }

      if ('id' in message && pendingIntercepts.has(message.id) && !('method' in message)) {
        const entry = pendingIntercepts.get(message.id);
        pendingIntercepts.delete(message.id);
        (async () => {
          let outbound = message;
          if (entry.kind === 'tools/list' && message.result && Array.isArray(message.result.tools)) {
            outbound = { ...message, result: { ...message.result, tools: augmentTools(message.result.tools) } };
          } else if (entry.kind === 'add_input' && message.result) {
            const nextResult = await completeLocalUpload(message.result, entry.prepared);
            outbound = { ...message, result: nextResult };
          } else if (entry.kind === 'save_dir' && message.result) {
            const nextResult = await downloadJobArtifacts(message.result, entry.saveDir);
            outbound = { ...message, result: nextResult };
          }
          await local.send(outbound);
        })().catch((err) => {
          log(`response post-processing failed: ${err.message}`);
          local
            .send({
              jsonrpc: '2.0',
              id: message.id,
              result: toolErrorResult(`Spatial Compiler connector error: ${err.message}`),
            })
            .catch(() => {});
        });
        return;
      }

      local.send(message).catch((err) => log(`stdout write failed: ${err.message}`));
    };
    transport.onerror = (err) => {
      // POST failures are reported once by the request handler below.
      if (!closing && !isPostError(err) && !(err instanceof UnauthorizedError)) log(`remote stream: ${err.message}`);
    };
    return transport;
  };

  // Only one interactive sign in at a time; concurrent 401s wait on the same one.
  let signingIn;
  const reauthorize = () => {
    if (!signingIn) {
      signingIn = signIn(url, provider).finally(() => {
        signingIn = undefined;
      });
    }
    return signingIn;
  };

  let authReadyPromise;
  const ensureRemoteReady = () => {
    if (!needsAuth) return Promise.resolve();
    if (!authReadyPromise) {
      authReadyPromise = (async () => {
        await reauthorize();
        if (remote) {
          remote.onerror = undefined;
          await remote.close().catch(() => {});
        }
        remote = makeRemote();
        await remote.start();
        const internalId = `__scmcp_init_${Date.now()}`;
        await new Promise((resolveInit, rejectInit) => {
          const timer = setTimeout(() => {
            pendingInternalInit = null;
            rejectInit(new Error('Timed out initializing hosted MCP session after sign in'));
          }, 15000);
          pendingInternalInit = {
            id: internalId,
            resolve: (v) => {
              clearTimeout(timer);
              resolveInit(v);
            },
            reject: (e) => {
              clearTimeout(timer);
              rejectInit(e);
            },
          };
          remote
            .send({ jsonrpc: '2.0', id: internalId, method: 'initialize', params: savedInitParams })
            .catch((err) => {
              clearTimeout(timer);
              pendingInternalInit = null;
              rejectInit(err);
            });
        });
        await remote.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        needsAuth = false;
      })().finally(() => {
        authReadyPromise = undefined;
      });
    }
    return authReadyPromise;
  };

  // Messages after `initialize` wait for it so they carry the session id.
  let gate = Promise.resolve();

  const forward = async (message) => {
    try {
      await remote.send(message);
    } catch (err) {
      if (!provider || !isAuthError(err)) throw err;
      log('Session needs a new sign in.');
      await reauthorize();
      const sessionId = remote.sessionId;
      remote.onerror = undefined;
      await remote.close().catch(() => {});
      remote = makeRemote(sessionId);
      await remote.start();
      await remote.send(message);
    }
  };

  const handle = async (message) => {
    if (needsAuth) {
      if (isRequest(message) && message.method === 'initialize') {
        if (message.params && typeof message.params === 'object') savedInitParams = message.params;
        await local.send({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: message.params?.protocolVersion || '2025-06-18',
            capabilities: { tools: {}, prompts: { listChanged: false } },
            serverInfo: { name: 'spatial-compiler', title: 'Spatial Compiler', version: VERSION },
            instructions: LAZY_OAUTH_INSTRUCTIONS,
          },
        });
        return;
      }
      if (message?.method === 'notifications/initialized') {
        return;
      }
      if (isRequest(message) && message.method === 'prompts/list') {
        await local.send({ jsonrpc: '2.0', id: message.id, result: { prompts: PROMPTS } });
        return;
      }
      if (isRequest(message) && message.method === 'tools/list') {
        await local.send({
          jsonrpc: '2.0',
          id: message.id,
          result: { tools: augmentTools(buildTools()) },
        });
        return;
      }
      if (isRequest(message) && message.method === 'ping') {
        await local.send({ jsonrpc: '2.0', id: message.id, result: {} });
        return;
      }
      await ensureRemoteReady();
    } else if (signingIn) {
      await signingIn.catch(() => {});
    }

    let outbound = message;
    if (isRequest(message) && message.method === 'tools/list') {
      pendingIntercepts.set(message.id, { kind: 'tools/list' });
    } else if (isRequest(message) && message.method === 'tools/call') {
      const toolName = message.params?.name;
      const rawArgs = message.params?.arguments;
      if (toolName === 'add_input' && rawArgs && typeof rawArgs === 'object' && rawArgs.local_path) {
        let preparedResult;
        try {
          preparedResult = await prepareLocalAddInput(rawArgs);
        } catch (err) {
          await local.send({
            jsonrpc: '2.0',
            id: message.id,
            result: toolErrorResult(err.message),
          });
          return;
        }
        outbound = {
          ...message,
          params: { ...message.params, arguments: preparedResult.args },
        };
        pendingIntercepts.set(message.id, { kind: 'add_input', prepared: preparedResult.prepared });
      } else if (
        (toolName === 'get_job' || toolName === 'submit') &&
        rawArgs &&
        typeof rawArgs === 'object' &&
        typeof rawArgs.save_dir === 'string' &&
        rawArgs.save_dir.trim()
      ) {
        const saveDir = rawArgs.save_dir.trim();
        const nextArgs = { ...rawArgs };
        delete nextArgs.save_dir;
        outbound = {
          ...message,
          params: { ...message.params, arguments: nextArgs },
        };
        pendingIntercepts.set(message.id, { kind: 'save_dir', saveDir });
      }
    }

    if (isRequest(outbound) && outbound.method === 'initialize') {
      initIds.add(outbound.id);
      const run = gate.then(() => forward(outbound));
      gate = run.catch(() => {});
      return run;
    }
    await gate;
    try {
      return await forward(outbound);
    } catch (err) {
      if (isRequest(outbound)) pendingIntercepts.delete(outbound.id);
      throw err;
    }
  };

  local.onmessage = (message) => {
    handle(message).catch((err) => {
      const text = describe(err, auth.type === 'key');
      log(`request failed: ${text}`);
      if (isRequest(message)) {
        const suffix =
          needsAuth && auth.type === 'oauth'
            ? ` Sign in at ${KEY_URL}, set SPATIAL_API_KEY, or run \`npx -y @applied-manifold/spatial-compiler login\` in a terminal.`
            : '';
        local
          .send({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32000, message: `Spatial Compiler MCP: ${text}${suffix}` },
          })
          .catch(() => {});
      }
    });
  };
  local.onerror = (err) => log(`stdin: ${err.message}`);

  const shutdown = async (code = 0) => {
    if (closing) return;
    closing = true;
    const timer = setTimeout(() => process.exit(code), 3000);
    timer.unref();
    try {
      if (remote?.sessionId) await remote.terminateSession();
    } catch {
      // Best effort.
    }
    await remote?.close().catch(() => {});
    process.exit(code);
  };

  process.stdin.on('end', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));

  if (!needsAuth) {
    remote = makeRemote();
    await remote.start();
  }
  await local.start();
}
