#!/usr/bin/env node
// Tests for rigfx-0.1.0 local input handling, flagless unauthenticated catalog
// fallback, and authenticated proxy pass-through of hosted rigfx tool schemas.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as catalog from '../src/catalog.js';
import * as config from '../src/config.js';
import { inferContentType, prepareLocalAddInput } from '../src/local-files.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entry = join(root, 'src', 'index.js');

const LIVE_MODULES = ['pyrofx', 'pyro', 'meshfx', 'geofx'];
const HOSTED_MODULES = ['pyrofx', 'pyro', 'meshfx', 'geofx', 'rigfx'];
const MODULE_TOOLS = ['starter', 'bake', 'discover', 'estimate', 'submit'];
const RIG_WORD_RE = /\brig(?:fx)?\b/i;

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
}

function rpc(child, id, method, params) {
  return new Promise((resolveReq, reject) => {
    let buf = '';
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onError);
    };
    const onExit = (code, signal) => {
      cleanup();
      reject(new Error(`child exited before ${method} response (code=${code}, signal=${signal})`));
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onData = (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === id) {
          cleanup();
          resolveReq(msg);
          return;
        }
      }
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timeout waiting for ${method}`));
    }, 8000);
    child.stdout.on('data', onData);
    child.once('exit', onExit);
    child.once('error', onError);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

async function listToolsOverStdio(envOverrides) {
  const env = { ...process.env };
  delete env.SPATIAL_API_KEY;
  delete env.SPATIAL_COMPILER_API_KEY;
  delete env.SPATIAL_ENABLE_RIGFX;
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  delete env.BROWSER;
  Object.assign(env, envOverrides);
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
  }

  const child = spawn(process.execPath, [entry], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  const exitPromise = new Promise((res) => child.once('exit', (code) => res(code)));

  try {
    const init = await rpc(child, 1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'rigfx-inputs-test', version: '0.0.0' },
    });
    if (init.error) throw new Error(`initialize failed: ${JSON.stringify(init.error)}`);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const listed = await rpc(child, 2, 'tools/list', {});
    if (listed.error) throw new Error(`tools/list failed: ${JSON.stringify(listed.error)}`);
    child.stdin.end();
    let exitTimer;
    let code;
    try {
      code = await Promise.race([
        exitPromise,
        new Promise((res) => {
          exitTimer = setTimeout(() => res('timeout'), 5000);
        }),
      ]);
    } finally {
      clearTimeout(exitTimer);
    }
    if (code !== 0) {
      child.kill('SIGTERM');
      throw new Error(`unexpected exit=${code}; stderr=${stderr}`);
    }
    return {
      tools: listed.result?.tools || [],
      instructions: String(init.result?.instructions || ''),
    };
  } catch (err) {
    child.kill('SIGTERM');
    throw err;
  }
}

const readBody = (req) =>
  new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rejectBody);
  });

// 1. Flag plumbing is removed from config.js and catalog.js
check('config.js does not export rigfxEnabled', !('rigfxEnabled' in config));
check('catalog.js does not export buildTools', !('buildTools' in catalog));

// 2. Unauthenticated local catalog stays strictly on live modules with zero public rig copy
const catalogByName = Object.fromEntries(catalog.TOOLS.map((t) => [t.name, t]));
for (const name of MODULE_TOOLS) {
  const modEnum = catalogByName[name]?.inputSchema?.properties?.module?.enum;
  check(`catalog.TOOLS ${name}.module.enum is live modules`, JSON.stringify(modEnum) === JSON.stringify(LIVE_MODULES), JSON.stringify(modEnum));
}
for (const [label, value] of [
  ['catalog.TOOLS', JSON.stringify(catalog.TOOLS)],
  ['catalog.INSTRUCTIONS', catalog.INSTRUCTIONS],
  ['catalog.LAZY_OAUTH_INSTRUCTIONS', catalog.LAZY_OAUTH_INSTRUCTIONS],
  ['catalog.PROMPTS', JSON.stringify(catalog.PROMPTS)],
]) {
  check(`${label} has no rig/rigfx copy`, !RIG_WORD_RE.test(value) && !value.toLowerCase().includes('rigfx'));
}

const work = mkdtempSync(join(tmpdir(), 'scmcp-rigfx-inputs-'));
let mockServer;
try {
  // 3. MIME type resolution and local upload preparation for all rigfx-0.1.0 input_slots
  const mimeCases = [
    ['character.glb', 'model/gltf-binary'],
    ['character.gltf', 'model/gltf+json'],
    ['character.fbx', 'application/octet-stream'],
    ['skeleton.json', 'application/json'],
    ['CHARACTER.GLB', 'model/gltf-binary'],
    ['CHARACTER.GLTF', 'model/gltf+json'],
    ['CHARACTER.FBX', 'application/octet-stream'],
    ['SKELETON.JSON', 'application/json'],
  ];
  for (const [filename, expected] of mimeCases) {
    const actual = inferContentType(filename);
    check(`inferContentType("${filename}") === "${expected}"`, actual === expected, actual);
  }

  const slotFiles = [
    ['character.glb', Buffer.from('glTF\x02\x00\x00\x00MOCK_GLB_BYTES'), 'model/gltf-binary'],
    ['character.gltf', Buffer.from(JSON.stringify({ asset: { version: '2.0' }, nodes: [{ name: 'Root' }] })), 'model/gltf+json'],
    ['hero.fbx', Buffer.from('Kaydara FBX Binary  \x00\x1a\x00'), 'application/octet-stream'],
    ['skeleton.json', Buffer.from(JSON.stringify({ joints: [{ name: 'Hips', parent: -1, position: [0, 1, 0] }] })), 'application/json'],
  ];
  for (const [filename, bytes, expectedType] of slotFiles) {
    const filePath = join(work, filename);
    writeFileSync(filePath, bytes);
    const prep = await prepareLocalAddInput({ local_path: filePath });
    const expectedHash = createHash('sha256').update(bytes).digest('hex');
    check(
      `prepareLocalAddInput handles ${filename} (${expectedType})`,
      prep.args.filename === filename &&
        prep.args.bytes === bytes.byteLength &&
        prep.args.sha256 === expectedHash &&
        prep.args.content_type === expectedType &&
        !('local_path' in prep.args) &&
        prep.prepared?.localPath === filePath &&
        prep.prepared?.contentType === expectedType,
      JSON.stringify(prep.args),
    );
  }

  // 4. Unauthenticated stdio and lazy-OAuth pre-signin ignore SPATIAL_ENABLE_RIGFX
  const unauthEnvBase = {
    CI: '1',
    XDG_CONFIG_HOME: work,
    SPATIAL_COMPILER_MCP_URL: 'http://127.0.0.1:1',
  };
  const unauthUnset = await listToolsOverStdio({ ...unauthEnvBase, SPATIAL_ENABLE_RIGFX: undefined });
  const unauthFlagSet = await listToolsOverStdio({ ...unauthEnvBase, SPATIAL_ENABLE_RIGFX: '1' });

  check('unauth stdio exercises unauth.js', unauthUnset.instructions === catalog.INSTRUCTIONS && unauthFlagSet.instructions === catalog.INSTRUCTIONS);
  check('unauth stdio tools/list ignores SPATIAL_ENABLE_RIGFX=1', JSON.stringify(unauthUnset.tools) === JSON.stringify(unauthFlagSet.tools));
  check('unauth stdio tools/list has no rig/rigfx copy', !RIG_WORD_RE.test(JSON.stringify(unauthFlagSet.tools)));
  for (const name of MODULE_TOOLS) {
    const modEnum = unauthFlagSet.tools.find((t) => t.name === name)?.inputSchema?.properties?.module?.enum;
    check(`unauth stdio ${name}.module.enum stays live modules`, JSON.stringify(modEnum) === JSON.stringify(LIVE_MODULES), JSON.stringify(modEnum));
  }

  const browser = join(work, 'noop-browser.mjs');
  writeFileSync(browser, '#!/usr/bin/env node\n');
  chmodSync(browser, 0o755);

  const lazyEnvBase = {
    CI: '',
    XDG_CONFIG_HOME: work,
    BROWSER: browser,
    SPATIAL_COMPILER_MCP_URL: 'http://127.0.0.1:1',
  };
  const lazyUnset = await listToolsOverStdio({ ...lazyEnvBase, SPATIAL_ENABLE_RIGFX: undefined });
  const lazyFlagSet = await listToolsOverStdio({ ...lazyEnvBase, SPATIAL_ENABLE_RIGFX: '1' });

  check(
    'lazy-oauth pre-signin exercises proxy.js',
    lazyUnset.instructions === catalog.LAZY_OAUTH_INSTRUCTIONS && lazyFlagSet.instructions === catalog.LAZY_OAUTH_INSTRUCTIONS,
  );
  check('lazy-oauth pre-signin tools/list ignores SPATIAL_ENABLE_RIGFX=1', JSON.stringify(lazyUnset.tools) === JSON.stringify(lazyFlagSet.tools));
  check('lazy-oauth pre-signin tools/list has no rig/rigfx copy', !RIG_WORD_RE.test(JSON.stringify(lazyFlagSet.tools)));
  for (const name of MODULE_TOOLS) {
    const modEnum = lazyFlagSet.tools.find((t) => t.name === name)?.inputSchema?.properties?.module?.enum;
    check(`lazy-oauth pre-signin ${name}.module.enum stays live modules`, JSON.stringify(modEnum) === JSON.stringify(LIVE_MODULES), JSON.stringify(modEnum));
  }

  // 5. Authenticated proxy.js forwards hosted rigfx tool schemas verbatim with zero client flags
  const hostedRigfxNote = 'rigfx takes a character model (.glb/.gltf/.fbx) and optional skeleton JSON.';
  const hostedTools = [
    {
      name: 'discover',
      title: 'Discover modules, schemas and recipes',
      description: 'Lists hosted modules, operations, status, and prices.',
      inputSchema: {
        type: 'object',
        properties: {
          module: {
            type: 'string',
            enum: HOSTED_MODULES,
            description: `Module id. ${hostedRigfxNote}`,
          },
        },
      },
    },
    {
      name: 'bake',
      title: 'Bake: run a job and get the result in one call',
      description: 'Run a hosted bake.',
      inputSchema: {
        type: 'object',
        properties: {
          module: {
            type: 'string',
            enum: HOSTED_MODULES,
            description: `Module id. ${hostedRigfxNote}`,
          },
          spec: { type: ['string', 'object'] },
        },
        required: ['spec'],
      },
    },
    {
      name: 'submit',
      title: 'Run an operation',
      description: 'Run check, inspect, bake, or sweep.',
      inputSchema: {
        type: 'object',
        properties: {
          module: {
            type: 'string',
            enum: HOSTED_MODULES,
            description: `Module id. ${hostedRigfxNote}`,
          },
          spec: { type: ['string', 'object'] },
        },
        required: ['spec'],
      },
    },
    {
      name: 'add_input',
      title: 'Register an input file',
      description: 'Registers an input file.',
      inputSchema: {
        type: 'object',
        properties: {
          filename: { type: 'string' },
          content_type: { type: 'string' },
        },
        required: ['filename'],
      },
    },
    {
      name: 'rigfx_inspect',
      title: 'Inspect a rigfx character rig',
      description: 'Returns joint hierarchy and skinning weights for a rigfx job.',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string' },
          include_weights: { type: 'boolean', default: false },
        },
        required: ['job_id'],
      },
    },
  ];

  const expectedApiKey = 'spck_test_rigfx_passthrough';
  let sawAuthHeader = '';
  mockServer = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname !== '/') {
      res.writeHead(404).end();
      return;
    }
    if (req.method === 'GET') {
      res.writeHead(405).end();
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(200).end();
      return;
    }
    sawAuthHeader = String(req.headers.authorization || '');
    if (sawAuthHeader !== `Bearer ${expectedApiKey}`) {
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'UNAUTHORIZED' } }));
      return;
    }
    const raw = await readBody(req);
    const msg = JSON.parse(raw);
    if (!('id' in msg)) {
      res.writeHead(202).end();
      return;
    }
    if (msg.method === 'initialize') {
      res
        .writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess_rigfx_1' })
        .end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'mock-hosted-mcp', version: '0.0.0' },
              instructions: 'Hosted MCP with rigfx enabled.',
            },
          }),
        );
      return;
    }
    if (msg.method === 'tools/list') {
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: hostedTools } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown' } }));
  });

  await new Promise((res) => mockServer.listen(0, '127.0.0.1', res));
  const mockUrl = `http://127.0.0.1:${mockServer.address().port}`;

  const authRes = await listToolsOverStdio({
    CI: '1',
    XDG_CONFIG_HOME: work,
    SPATIAL_API_KEY: expectedApiKey,
    SPATIAL_COMPILER_MCP_URL: mockUrl,
    SPATIAL_ENABLE_RIGFX: undefined,
  });

  check('authenticated proxy sent Bearer API key to hosted MCP', sawAuthHeader === `Bearer ${expectedApiKey}`, sawAuthHeader);
  check('authenticated proxy forwarded hosted instructions', authRes.instructions === 'Hosted MCP with rigfx enabled.', authRes.instructions);

  const authByName = Object.fromEntries(authRes.tools.map((t) => [t.name, t]));
  const hostedByName = Object.fromEntries(hostedTools.map((t) => [t.name, t]));

  for (const name of ['discover', 'bake', 'rigfx_inspect']) {
    check(
      `authenticated proxy forwards hosted ${name} schema verbatim without any client flag`,
      JSON.stringify(authByName[name]) === JSON.stringify(hostedByName[name]),
      JSON.stringify(authByName[name]),
    );
  }

  check(
    'authenticated proxy preserves hosted submit rigfx module schema while adding save_dir',
    JSON.stringify(authByName.submit?.inputSchema?.properties?.module) === JSON.stringify(hostedByName.submit.inputSchema.properties.module) &&
      Boolean(authByName.submit?.inputSchema?.properties?.save_dir),
    JSON.stringify(authByName.submit?.inputSchema?.properties),
  );
  check(
    'authenticated proxy augments hosted add_input with local_path',
    Boolean(authByName.add_input?.inputSchema?.properties?.local_path) &&
      !(authByName.add_input?.inputSchema?.required || []).includes('filename'),
    JSON.stringify(authByName.add_input?.inputSchema),
  );
} finally {
  if (mockServer) {
    mockServer.closeAllConnections?.();
    await new Promise((res) => mockServer.close(res));
  }
  rmSync(work, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
