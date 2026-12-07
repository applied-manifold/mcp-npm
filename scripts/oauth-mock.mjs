#!/usr/bin/env node
// Offline check of the OAuth path + local file upload/download helpers:
// 1. initialize and tools/list answer immediately without blocking on browser sign-in
// 2. first tools/call opens the browser, exchanges the code, saves tokens (0600), and establishes session
// 3. 401 refreshes tokens and keeps the session id; revoked refresh falls back to browser sign-in
// 4. add_input(local_path) hashes locally, registers, and PUTs exact bytes to upload_url
// 5. get_job(save_dir) strips save_dir, downloads artifacts to disk, and blocks path traversal
//   node scripts/oauth-mock.mjs
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entry = join(root, 'src', 'index.js');
const work = mkdtempSync(join(tmpdir(), 'scmcp-oauth-'));
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
};

const state = {
  codes: new Map(),
  access: new Set(),
  refresh: new Set(),
  n: 0,
  authorizations: 0,
  refreshes: 0,
  registrations: 0,
  uploadedBytes: null,
  uploadedContentType: null,
  lastAddInputArgs: null,
  lastGetJobArgs: null,
};
let base;
const json = (res, status, body, headers = {}) =>
  res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
const readBodyBuf = (req) =>
  new Promise((r) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => r(Buffer.concat(chunks)));
  });

const artifactBytes = Buffer.from('FAKE_GLB_ARTIFACT_PAYLOAD');

const server = createServer(async (req, res) => {
  const url = new URL(req.url, base);
  const rawBuf = await readBodyBuf(req);
  const body = rawBuf.toString('utf8');

  if (url.pathname === '/.well-known/oauth-protected-resource') {
    return json(res, 200, { resource: base, authorization_servers: [base], scopes_supported: ['compile', 'read'] });
  }
  if (url.pathname === '/.well-known/oauth-authorization-server') {
    return json(res, 200, {
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    });
  }
  if (url.pathname === '/oauth/register') {
    state.registrations++;
    return json(res, 201, { ...JSON.parse(body), client_id: `client_${state.registrations}` });
  }
  if (url.pathname === '/authorize') {
    state.authorizations++;
    const q = url.searchParams;
    const ok = q.get('code_challenge_method') === 'S256' && q.get('resource') === base && q.get('scope') === 'compile read';
    const code = `code_${++state.n}`;
    state.codes.set(code, q.get('redirect_uri'));
    const to = new URL(q.get('redirect_uri'));
    if (ok) to.searchParams.set('code', code);
    else to.searchParams.set('error', 'invalid_request');
    to.searchParams.set('state', q.get('state'));
    return res.writeHead(302, { location: to.toString() }).end();
  }
  if (url.pathname === '/oauth/token') {
    const p = new URLSearchParams(body);
    const issue = () => {
      const t = { access_token: `at_${++state.n}`, refresh_token: `rt_${state.n}`, token_type: 'Bearer', expires_in: 3600 };
      state.access.add(t.access_token);
      state.refresh.add(t.refresh_token);
      return t;
    };
    if (p.get('grant_type') === 'authorization_code' && state.codes.get(p.get('code')) === p.get('redirect_uri') && p.get('code_verifier')) {
      state.codes.delete(p.get('code'));
      return json(res, 200, issue());
    }
    if (p.get('grant_type') === 'refresh_token' && state.refresh.delete(p.get('refresh_token'))) {
      state.refreshes++;
      return json(res, 200, issue());
    }
    return json(res, 400, { error: 'invalid_grant' });
  }
  if (url.pathname === '/upload/in_1' && req.method === 'PUT') {
    state.uploadedBytes = rawBuf;
    state.uploadedContentType = req.headers['content-type'];
    return res.writeHead(200).end('ok');
  }
  const mpPart = url.pathname.match(/^\/upload\/in_mp\/parts\/(\d+)$/);
  if (mpPart && req.method === 'PUT') {
    state.mpParts = state.mpParts || new Map();
    state.mpParts.set(Number(mpPart[1]), rawBuf);
    return json(res, 200, { part_number: Number(mpPart[1]), etag: `e-${mpPart[1]}`, bytes: rawBuf.length });
  }
  if (url.pathname === '/upload/in_mp/complete' && req.method === 'POST') {
    state.mpCompleted = true;
    return json(res, 200, { input_id: 'in_mp', status: 'ready' });
  }
  if (url.pathname === '/dl/job_1/mesh.glb' && url.searchParams.get('tok') === 'abc') {
    return res.writeHead(200, { 'content-type': 'model/gltf-binary' }).end(artifactBytes);
  }
  if (url.pathname === '/') {
    if (req.method === 'GET') return res.writeHead(405).end();
    if (req.method === 'DELETE') return res.writeHead(200).end();
    const token = (req.headers.authorization || '').replace(/^Bearer /, '');
    if (!state.access.has(token)) {
      return json(res, 401, { error: { code: 'UNAUTHORIZED' } }, {
        'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`,
      });
    }
    const msg = JSON.parse(body);
    if (!('id' in msg)) return res.writeHead(202).end();
    if (msg.method === 'initialize') {
      return json(
        res,
        200,
        { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '0' } } },
        { 'mcp-session-id': 'sess_1' },
      );
    }
    if (msg.method === 'tools/list') {
      const sid = req.headers['mcp-session-id'];
      return json(res, 200, {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          tools: [
            { name: 'add_input', description: 'Register an input', inputSchema: { type: 'object', properties: { filename: { type: 'string' } }, required: ['filename'] } },
            { name: 'estimate', description: 'Estimate', inputSchema: { type: 'object', properties: {} } },
            { name: 'get_job', description: 'Get job', inputSchema: { type: 'object', properties: { job_id: { type: 'string' } } } },
          ],
          sid,
        },
      });
    }
    if (msg.method === 'tools/call') {
      const sid = req.headers['mcp-session-id'];
      const name = msg.params?.name;
      const args = msg.params?.arguments || {};
      if (name === 'discover') {
        const payload = { modules: ['pyrofx', 'meshfx', 'geofx'], sid };
        return json(res, 200, {
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload },
        });
      }
      if (name === 'add_input') {
        state.lastAddInputArgs = args;
        const payload = args.filename === 'huge.glb'
          ? {
              input_id: 'in_mp',
              status: 'awaiting_upload',
              upload_mode: 'multipart',
              part_size_bytes: 10,
              part_count: Math.ceil(args.bytes / 10),
              upload_part_url_template: `${base}/upload/in_mp/parts/{part_number}`,
              upload_complete_url: `${base}/upload/in_mp/complete`,
              upload_abort_url: `${base}/upload/in_mp/abort`,
              filename: args.filename,
              bytes: args.bytes,
              sha256: args.sha256,
            }
          : {
              input_id: 'in_1',
              status: 'pending_upload',
              upload_url: `${base}/upload/in_1`,
              filename: args.filename,
              bytes: args.bytes,
              sha256: args.sha256,
            };
        return json(res, 200, {
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload },
        });
      }
      if (name === 'get_job') {
        state.lastGetJobArgs = args;
        const payload = {
          job_id: 'job_1',
          state: 'succeeded',
          download: { base: `${base}/dl/job_1/`, token: 'tok=abc' },
          files: [
            { path: 'mesh.glb', bytes: artifactBytes.byteLength },
            { path: '../escape.txt', bytes: 5 },
          ],
        };
        return json(res, 200, {
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload },
        });
      }
    }
    return json(res, 200, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'nope' } });
  }
  res.writeHead(404).end();
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
base = `http://127.0.0.1:${server.address().port}`;

const browser = join(work, 'browser.mjs');
writeFileSync(browser, `#!/usr/bin/env node\nfetch(process.argv[2]).then(r => r.text()).catch(() => {});\n`);
chmodSync(browser, 0o755);

const env = { ...process.env, SPATIAL_COMPILER_MCP_URL: base, XDG_CONFIG_HOME: work, BROWSER: browser };
delete env.SPATIAL_API_KEY;
delete env.SPATIAL_COMPILER_API_KEY;

const child = spawn(process.execPath, [entry], { env, stdio: ['pipe', 'pipe', 'pipe'] });
let stderr = '';
child.stderr.on('data', (d) => (stderr += d));
const waiting = new Map();
let buf = '';
child.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    waiting.get(m.id)?.(m);
  }
});
let id = 0;
const rpc = (method, params = {}) =>
  new Promise((res, rej) => {
    const n = ++id;
    const t = setTimeout(() => rej(new Error(`timeout: ${method}`)), 15000);
    waiting.set(n, (m) => {
      clearTimeout(t);
      res(m);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
  });

try {
  // 1. initialize + tools/list answer immediately without blocking on browser sign-in
  const t0 = Date.now();
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  const initMs = Date.now() - t0;
  check('initialize succeeds immediately without OAuth block', !init.error && init.result?.serverInfo?.name === 'spatial-compiler' && initMs < 2000, `${initMs}ms`);
  check('lazy OAuth instructions include the one-yes sample fire draft offer', String(init.result?.instructions || '').includes('You have $5 in starter credit. Run a sample fire draft for $0.05?'));
  check('browser sign-in not started on initialize', state.authorizations === 0, `auths=${state.authorizations}`);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const preList = await rpc('tools/list');
  const preTools = preList.result?.tools || [];
  const preAddInput = preTools.find((t) => t.name === 'add_input');
  const preGetJob = preTools.find((t) => t.name === 'get_job');
  check('tools/list succeeds immediately before sign-in', preTools.length === 10 && preTools[0]?.name === 'analyze' && preTools[1]?.name === 'starter' && preTools[2]?.name === 'bake' && preTools.some((t) => t.name === 'share_job') && state.authorizations === 0, `tools=${preTools.map((t) => t.name).join(',')}`);
  check('local catalog advertises local_path and save_dir', Boolean(preAddInput?.inputSchema?.properties?.local_path) && Boolean(preGetJob?.inputSchema?.properties?.save_dir));

  // 2. First tools/call triggers browser sign-in lazily and establishes remote session
  const disc = await rpc('tools/call', { name: 'discover', arguments: {} });
  const discBody = JSON.parse(disc.result?.content?.[0]?.text || '{}');
  check('first tools/call triggers OAuth and succeeds', state.authorizations === 1 && discBody.sid === 'sess_1', JSON.stringify(disc.error || discBody));

  const file = join(work, 'spatial-compiler', 'mcp-oauth.json');
  const mode = statSync(file).mode & 0o777;
  check('token file mode 0600', mode === 0o600, mode.toString(8));
  const saved = JSON.parse(readFileSync(file, 'utf8')).servers[base];
  check('refresh token saved', Boolean(saved?.tokens?.refresh_token));

  // 3. 401 triggers refresh + keeps session id + augments remote tools/list
  state.access.clear();
  const list = await rpc('tools/list');
  const postTools = list.result?.tools || [];
  check('401 triggers refresh and retry', postTools.some((t) => t.name === 'estimate') && state.refreshes === 1, `refreshes=${state.refreshes}`);
  check('session id kept across refresh', list.result?.sid === 'sess_1', String(list.result?.sid));
  check('remote tools/list augmented with local_path and save_dir', Boolean(postTools.find((t) => t.name === 'add_input')?.inputSchema?.properties?.local_path) && Boolean(postTools.find((t) => t.name === 'get_job')?.inputSchema?.properties?.save_dir));
  check('one client registration', state.registrations === 1, String(state.registrations));

  // 4. Revoked refresh falls back to browser sign-in
  state.access.clear();
  state.refresh.clear();
  const again = await rpc('tools/list');
  check('revoked refresh falls back to browser sign in', again.result?.tools?.some((t) => t.name === 'estimate'), JSON.stringify(again.error || ''));
  check('redirect port and client reused', state.registrations === 1, `registrations=${state.registrations}`);

  // 5. add_input(local_path) hashes locally and PUTs exact bytes to upload_url
  const localMesh = join(work, 'crate.glb');
  const meshBytes = Buffer.from('glTF_MOCK_MESH_DATA_12345');
  writeFileSync(localMesh, meshBytes);
  const expectedHash = createHash('sha256').update(meshBytes).digest('hex');
  const added = await rpc('tools/call', { name: 'add_input', arguments: { local_path: localMesh } });
  const addedBody = JSON.parse(added.result?.content?.[0]?.text || '{}');
  check('add_input(local_path) sends filename/bytes/sha256 without local_path', state.lastAddInputArgs?.filename === 'crate.glb' && state.lastAddInputArgs?.bytes === meshBytes.byteLength && state.lastAddInputArgs?.sha256 === expectedHash && !('local_path' in state.lastAddInputArgs));
  check('add_input(local_path) PUTs exact bytes and returns ready', state.uploadedBytes?.equals(meshBytes) && state.uploadedContentType === 'model/gltf-binary' && addedBody.status === 'ready' && addedBody.uploaded === true, JSON.stringify(addedBody));

  // 6. get_job(save_dir) strips save_dir, downloads artifacts, and blocks traversal
  const outDir = join(work, 'out-artifacts');
  const jobRes = await rpc('tools/call', { name: 'get_job', arguments: { job_id: 'job_1', save_dir: outDir } });
  const jobBody = JSON.parse(jobRes.result?.content?.[0]?.text || '{}');
  const downloadedPath = join(outDir, 'mesh.glb');
  check('get_job(save_dir) strips save_dir before remote', state.lastGetJobArgs?.job_id === 'job_1' && !('save_dir' in state.lastGetJobArgs));
  check('get_job(save_dir) downloads artifact bytes to disk', existsSync(downloadedPath) && readFileSync(downloadedPath).equals(artifactBytes) && jobBody.saved_files?.length === 1);
  check('get_job(save_dir) blocks path traversal', !existsSync(join(work, 'escape.txt')) && jobBody.download_errors?.some((e) => e.path === '../escape.txt'));

  // Multipart upload via local_path (25 bytes split into 10 + 10 + 5).
  const hugePath = join(work, 'huge.glb');
  const hugeBytes = Buffer.from('0123456789abcdefghij12345');
  writeFileSync(hugePath, hugeBytes);
  const mpRes = await rpc('tools/call', { name: 'add_input', arguments: { local_path: hugePath } });
  const mpBody = JSON.parse(mpRes.result?.content?.[0]?.text || '{}');
  const reassembled = state.mpParts
    ? Buffer.concat([state.mpParts.get(1) || Buffer.alloc(0), state.mpParts.get(2) || Buffer.alloc(0), state.mpParts.get(3) || Buffer.alloc(0)])
    : Buffer.alloc(0);
  check('add_input(local_path) handles multipart chunks and completes', mpBody.status === 'ready' && mpBody.uploaded === true && state.mpCompleted === true && reassembled.equals(hugeBytes), JSON.stringify(mpBody));
} catch (err) {
  check('oauth mock session', false, err.message);
  console.log(stderr);
} finally {
  child.stdin.end();
  await new Promise((r) => child.once('exit', r));
  server.close();
  rmSync(work, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
