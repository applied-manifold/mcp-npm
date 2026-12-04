#!/usr/bin/env node
// Mock gateway end-to-end test for spatial-compiler-check (single PUT, multipart, readiness & budget gates, permanent share summary).
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { meshPresetSpec, parseArgs, runAssetCheck } from '../src/asset-check.js';

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
}

const workDir = mkdtempSync(join(tmpdir(), 'sc-asset-check-'));
const smallGlb = join(workDir, 'prop.glb');
const bigGlb = join(workDir, 'big.glb');
writeFileSync(smallGlb, Buffer.from('glTF-small-prop-bytes'));
writeFileSync(bigGlb, Buffer.from('0123456789abcdefghij12345'));

let readinessMode = 'ready';
let lod0Triangles = 12_500;
let multipartParts = new Map();
let shareCalls = 0;

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  const json = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  if (req.method === 'POST' && url.pathname === '/v1/inputs') {
    const body = JSON.parse(raw.toString('utf8'));
    if (body.filename === 'big.glb') {
      return json(201, {
        input_id: 'in_mp_01',
        status: 'awaiting_upload',
        upload_mode: 'multipart',
        part_size_bytes: 10,
        part_count: 3,
        upload_part_url_template: '/uploads/in_mp_01/parts/{part_number}',
        upload_complete_url: '/uploads/in_mp_01/complete',
      });
    }
    return json(201, {
      input_id: 'in_single_01',
      status: 'awaiting_upload',
      upload_mode: 'single',
      upload_url: '/uploads/in_single_01',
    });
  }
  if (req.method === 'PUT' && url.pathname === '/uploads/in_single_01') {
    return json(200, { input_id: 'in_single_01', status: 'ready' });
  }
  if (req.method === 'PUT' && url.pathname.startsWith('/uploads/in_mp_01/parts/')) {
    const part = Number(url.pathname.split('/').pop());
    multipartParts.set(part, raw);
    return json(200, { part_number: part, etag: `etag-${part}` });
  }
  if (req.method === 'POST' && url.pathname === '/uploads/in_mp_01/complete') {
    const joined = Buffer.concat([multipartParts.get(1), multipartParts.get(2), multipartParts.get(3)]);
    const expected = createHash('sha256').update(Buffer.from('0123456789abcdefghij12345')).digest('hex');
    const actual = createHash('sha256').update(joined).digest('hex');
    if (actual !== expected) return json(400, { error: { code: 'INPUT_HASH_MISMATCH', message: 'Hash mismatch' } });
    return json(200, { input_id: 'in_mp_01', status: 'ready' });
  }
  if (req.method === 'POST' && url.pathname === '/v1/jobs') {
    const body = JSON.parse(raw.toString('utf8'));
    if (body.module !== 'meshfx' || !String(body.spec || '').includes('targets = ["godot"]')) {
      return json(422, { error: { code: 'BAD_SPEC', message: 'Expected godot meshfx preset' } });
    }
    return json(200, {
      job_id: 'job_0123456789abcdefghjk',
      state: 'succeeded',
      report: {
        ok: true,
        warnings: [],
        metrics: {
          source: { triangles: 85_000 },
          repair: { watertight: readinessMode !== 'open', triangles: lod0Triangles },
          lods: [{ lod: 0, triangles: lod0Triangles }],
          readiness: readinessMode === 'unready'
            ? { ready: false, blocking: [{ check: 'collision', fix_key: 'collision.mode' }] }
            : { ready: true, blocking: [] },
        },
      },
      files: [{ path: 'godot/prop_LOD0.glb', url: '/files/prop_LOD0.glb' }],
    });
  }
  if (req.method === 'POST' && url.pathname === '/v1/jobs/job_0123456789abcdefghjk/share') {
    shareCalls++;
    return json(200, {
      url: 'https://api.spatialcompiler.dev/share/perm_ci_123',
      embed_url: 'https://api.spatialcompiler.dev/share/perm_ci_123?embed=1',
      public: true,
      expires_at: null,
    });
  }
  if (req.method === 'GET' && url.pathname === '/files/prop_LOD0.glb') {
    res.writeHead(200, { 'Content-Type': 'model/gltf-binary' });
    res.end(Buffer.from('CLEAN-GLB'));
    return;
  }
  json(404, { error: { code: 'NOT_FOUND', message: url.pathname } });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const { port } = server.address();
const apiUrl = `http://127.0.0.1:${port}`;

try {
  // 1. Preset generation matches schema.
  const spec = meshPresetSpec('hero.glb', 'godot');
  check('meshPresetSpec generates valid godot meshfx spec', spec.includes('targets = ["godot"]') && spec.includes('mode = "hull"'));

  // 2. Passing run with single PUT + multipart upload + artifact save + summary file + permanent share.
  const summaryPath = join(workDir, 'summary.md');
  const outDir = join(workDir, 'out');
  const passOpts = parseArgs([
    '--engine', 'godot',
    '--input', smallGlb,
    '--input', bigGlb,
    '--max-triangles', '15000',
    '--require-watertight',
    '--out', outDir,
    '--summary-file', summaryPath,
    '--api-url', apiUrl,
    '--api-key', 'am_test_key',
  ]);
  const res1 = await runAssetCheck(passOpts);
  check('single + multipart asset check passes when within budget & ready', res1.passed === true);
  check('multipart upload sent all 3 parts', multipartParts.size === 3);
  check('permanent share link minted for each succeeded asset', shareCalls === 2);
  const md = readFileSync(summaryPath, 'utf8');
  check('summary markdown contains triangle delta and permanent preview link', md.includes('85,000 -> 12,500') && md.includes('https://api.spatialcompiler.dev/share/perm_ci_123'));
  check('artifacts downloaded to --out directory', readFileSync(join(outDir, 'prop.glb', 'godot/prop_LOD0.glb'), 'utf8') === 'CLEAN-GLB');

  // 3. Failing run when readiness.ready === false.
  readinessMode = 'unready';
  const failReady = await runAssetCheck(parseArgs([
    '--engine', 'godot',
    '--input', smallGlb,
    '--no-share',
    '--api-url', apiUrl,
    '--api-key', 'am_test_key',
  ]));
  check('asset check fails when readiness.ready is false', failReady.passed === false && failReady.markdown.includes('collision.mode'));

  // 4. Failing run when LOD0 triangles exceed --max-triangles.
  readinessMode = 'ready';
  lod0Triangles = 22_000;
  const failBudget = await runAssetCheck(parseArgs([
    '--engine', 'godot',
    '--input', smallGlb,
    '--max-triangles', '15000',
    '--no-share',
    '--api-url', apiUrl,
    '--api-key', 'am_test_key',
  ]));
  check('asset check fails when LOD0 exceeds --max-triangles', failBudget.passed === false && failBudget.markdown.includes('22000'));
} finally {
  server.close();
  rmSync(workDir, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll asset-check tests passed.');
