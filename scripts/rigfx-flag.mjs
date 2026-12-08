#!/usr/bin/env node
// Tests for SPATIAL_ENABLE_RIGFX feature flag and rigfx input MIME types.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { INSTRUCTIONS, LAZY_OAUTH_INSTRUCTIONS, buildTools } from '../src/catalog.js';
import { rigfxEnabled } from '../src/config.js';
import { inferContentType, prepareLocalAddInput } from '../src/local-files.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entry = join(root, 'src', 'index.js');

const BASE_MODULES = ['pyrofx', 'pyro', 'meshfx', 'geofx'];
const RIGFX_MODULES = ['pyrofx', 'pyro', 'meshfx', 'geofx', 'rigfx'];
const MODULE_TOOLS = ['starter', 'bake', 'discover', 'estimate', 'submit'];
const DESCRIBED_MODULE_TOOLS = ['bake', 'discover', 'estimate', 'submit'];
const NON_MODULE_TOOLS = ['analyze', 'add_input', 'get_job', 'cancel_job', 'share_job'];
const RIGFX_DESC_NOTE = 'rigfx takes a character model (.glb/.gltf/.fbx) and optional skeleton JSON.';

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
      clientInfo: { name: 'rigfx-flag-test', version: '0.0.0' },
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

// 1. Unit tests for rigfxEnabled()
const prevFlag = process.env.SPATIAL_ENABLE_RIGFX;
try {
  delete process.env.SPATIAL_ENABLE_RIGFX;
  check('rigfxEnabled() is false when unset', rigfxEnabled() === false);

  for (const val of ['', '0', 'false', 'true', 'yes', '2']) {
    process.env.SPATIAL_ENABLE_RIGFX = val;
    check(`rigfxEnabled() is false for "${val}"`, rigfxEnabled() === false);
  }

  process.env.SPATIAL_ENABLE_RIGFX = '1';
  check('rigfxEnabled() is true for "1"', rigfxEnabled() === true);

  // 2. Unit tests for buildTools()
  delete process.env.SPATIAL_ENABLE_RIGFX;
  const toolsOff = buildTools();
  process.env.SPATIAL_ENABLE_RIGFX = '1';
  const toolsOn = buildTools();

  const byName = (arr) => Object.fromEntries(arr.map((t) => [t.name, t]));
  const offMap = byName(toolsOff);
  const onMap = byName(toolsOn);

  check('default catalog contains no rigfx mentions anywhere', !JSON.stringify(toolsOff).includes('rigfx'));

  for (const name of MODULE_TOOLS) {
    const offEnum = offMap[name]?.inputSchema?.properties?.module?.enum;
    const onEnum = onMap[name]?.inputSchema?.properties?.module?.enum;
    check(`buildTools(off) ${name}.module.enum is base modules`, JSON.stringify(offEnum) === JSON.stringify(BASE_MODULES), JSON.stringify(offEnum));
    check(`buildTools(on) ${name}.module.enum includes rigfx`, JSON.stringify(onEnum) === JSON.stringify(RIGFX_MODULES), JSON.stringify(onEnum));
  }

  for (const name of ['bake', 'estimate', 'submit']) {
    const desc = onMap[name]?.inputSchema?.properties?.module?.description || '';
    check(
      `buildTools(on) ${name}.module.description preserves existing module text and adds rigfx note`,
      desc.includes('pyro and pyrofx are the same fire, smoke, dust and explosion module. meshfx takes one GLB. geofx takes a .geo.toml terrain spec and up to four inputs.') &&
        desc.includes(RIGFX_DESC_NOTE) &&
        desc.includes('Optional when spec_name ends in a module extension.'),
      desc,
    );
  }

  const discoverOnDesc = onMap.discover?.inputSchema?.properties?.module?.description || '';
  check(
    'buildTools(on) discover.module.description preserves pyro sentence and adds rigfx note',
    discoverOnDesc.startsWith('Module id. pyro and pyrofx are the same fire, smoke, dust and explosion module.') &&
      discoverOnDesc.includes(RIGFX_DESC_NOTE),
    discoverOnDesc,
  );

  check('starter tool description unchanged between flag off and on', offMap.starter.description === onMap.starter.description);
  check(
    'starter.module.description unchanged between flag off and on',
    offMap.starter.inputSchema.properties.module.description === onMap.starter.inputSchema.properties.module.description,
  );

  for (const name of NON_MODULE_TOOLS) {
    check(`non-module tool ${name} unchanged between flag off and on`, JSON.stringify(offMap[name]) === JSON.stringify(onMap[name]));
  }
} finally {
  if (prevFlag === undefined) delete process.env.SPATIAL_ENABLE_RIGFX;
  else process.env.SPATIAL_ENABLE_RIGFX = prevFlag;
}

const work = mkdtempSync(join(tmpdir(), 'scmcp-rigfx-'));
try {
  // 3. End-to-end unauth stdio MCP tools/list checks (isolated config + non-interactive CI=1)
  const unauthEnvBase = {
    CI: '1',
    XDG_CONFIG_HOME: work,
    SPATIAL_COMPILER_MCP_URL: 'http://127.0.0.1:1',
  };
  const unauthOff = await listToolsOverStdio({ ...unauthEnvBase, SPATIAL_ENABLE_RIGFX: undefined });
  const unauthZero = await listToolsOverStdio({ ...unauthEnvBase, SPATIAL_ENABLE_RIGFX: '0' });
  const unauthOn = await listToolsOverStdio({ ...unauthEnvBase, SPATIAL_ENABLE_RIGFX: '1' });

  for (const [label, res] of [['unauth unset', unauthOff], ['unauth =0', unauthZero]]) {
    check(`${label} stdio exercises unauth.js`, res.instructions === INSTRUCTIONS);
    check(`${label} stdio has no rigfx mentions anywhere`, !JSON.stringify(res.tools).includes('rigfx'));
    for (const name of MODULE_TOOLS) {
      const modEnum = res.tools.find((t) => t.name === name)?.inputSchema?.properties?.module?.enum;
      check(`${label} stdio ${name} excludes rigfx`, JSON.stringify(modEnum) === JSON.stringify(BASE_MODULES), JSON.stringify(modEnum));
    }
  }

  check('unauth =1 stdio exercises unauth.js', unauthOn.instructions === INSTRUCTIONS);
  for (const name of MODULE_TOOLS) {
    const mod = unauthOn.tools.find((t) => t.name === name)?.inputSchema?.properties?.module;
    check(`unauth =1 stdio ${name} includes rigfx`, JSON.stringify(mod?.enum) === JSON.stringify(RIGFX_MODULES), JSON.stringify(mod?.enum));
  }
  for (const name of DESCRIBED_MODULE_TOOLS) {
    const desc = String(unauthOn.tools.find((t) => t.name === name)?.inputSchema?.properties?.module?.description || '');
    check(`unauth =1 stdio ${name} module description includes rigfx note`, desc.includes(RIGFX_DESC_NOTE), desc);
  }

  // 4. End-to-end lazy-OAuth proxy pre-signin tools/list checks
  const browser = join(work, 'noop-browser.mjs');
  writeFileSync(browser, '#!/usr/bin/env node\n');
  chmodSync(browser, 0o755);

  const lazyEnvBase = {
    CI: '',
    XDG_CONFIG_HOME: work,
    BROWSER: browser,
    SPATIAL_COMPILER_MCP_URL: 'http://127.0.0.1:1',
  };
  const lazyOff = await listToolsOverStdio({ ...lazyEnvBase, SPATIAL_ENABLE_RIGFX: undefined });
  const lazyOn = await listToolsOverStdio({ ...lazyEnvBase, SPATIAL_ENABLE_RIGFX: '1' });

  check('lazy-oauth unset exercises proxy.js', lazyOff.instructions === LAZY_OAUTH_INSTRUCTIONS);
  check('lazy-oauth =1 exercises proxy.js', lazyOn.instructions === LAZY_OAUTH_INSTRUCTIONS);
  check('lazy-oauth unset has no rigfx mentions anywhere', !JSON.stringify(lazyOff.tools).includes('rigfx'));

  for (const name of MODULE_TOOLS) {
    const offEnum = lazyOff.tools.find((t) => t.name === name)?.inputSchema?.properties?.module?.enum;
    const onEnum = lazyOn.tools.find((t) => t.name === name)?.inputSchema?.properties?.module?.enum;
    check(`lazy-oauth unset ${name} excludes rigfx`, JSON.stringify(offEnum) === JSON.stringify(BASE_MODULES), JSON.stringify(offEnum));
    check(`lazy-oauth =1 ${name} includes rigfx`, JSON.stringify(onEnum) === JSON.stringify(RIGFX_MODULES), JSON.stringify(onEnum));
  }
  for (const name of DESCRIBED_MODULE_TOOLS) {
    const desc = String(lazyOn.tools.find((t) => t.name === name)?.inputSchema?.properties?.module?.description || '');
    check(`lazy-oauth =1 ${name} module description includes rigfx note`, desc.includes(RIGFX_DESC_NOTE), desc);
  }
  check(
    'lazy-oauth =1 still augments local_path and save_dir',
    Boolean(lazyOn.tools.find((t) => t.name === 'add_input')?.inputSchema?.properties?.local_path) &&
      Boolean(lazyOn.tools.find((t) => t.name === 'get_job')?.inputSchema?.properties?.save_dir),
  );

  // 5. MIME type resolution and local upload preparation for rigfx input slots
  const mimeCases = [
    ['character.glb', 'model/gltf-binary'],
    ['character.gltf', 'model/gltf+json'],
    ['character.fbx', 'application/octet-stream'],
    ['skeleton.json', 'application/json'],
    ['CHARACTER.FBX', 'application/octet-stream'],
    ['SKELETON.JSON', 'application/json'],
  ];
  for (const [filename, expected] of mimeCases) {
    const actual = inferContentType(filename);
    check(`inferContentType("${filename}") === "${expected}"`, actual === expected, actual);
  }

  const fbxPath = join(work, 'hero.fbx');
  const fbxBytes = Buffer.from('Kaydara FBX Binary  \x00\x1a\x00');
  writeFileSync(fbxPath, fbxBytes);
  const fbxPrep = await prepareLocalAddInput({ local_path: fbxPath });
  const fbxHash = createHash('sha256').update(fbxBytes).digest('hex');
  check(
    'prepareLocalAddInput handles .fbx file cleanly',
    fbxPrep.args.filename === 'hero.fbx' &&
      fbxPrep.args.bytes === fbxBytes.byteLength &&
      fbxPrep.args.sha256 === fbxHash &&
      fbxPrep.args.content_type === 'application/octet-stream',
    JSON.stringify(fbxPrep.args),
  );

  const jsonPath = join(work, 'skeleton.json');
  const jsonBytes = Buffer.from(JSON.stringify({ joints: [{ name: 'Hips', parent: -1, position: [0, 1, 0] }] }));
  writeFileSync(jsonPath, jsonBytes);
  const jsonPrep = await prepareLocalAddInput({ local_path: jsonPath });
  const jsonHash = createHash('sha256').update(jsonBytes).digest('hex');
  check(
    'prepareLocalAddInput handles .json skeleton file cleanly',
    jsonPrep.args.filename === 'skeleton.json' &&
      jsonPrep.args.bytes === jsonBytes.byteLength &&
      jsonPrep.args.sha256 === jsonHash &&
      jsonPrep.args.content_type === 'application/json',
    JSON.stringify(jsonPrep.args),
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
