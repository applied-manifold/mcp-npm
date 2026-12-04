#!/usr/bin/env node
// Thin CI Asset Gate runner for Spatial Compiler (GitHub Actions, GitLab CI, local CLI).
// Uses the same gateway endpoints as Console and MCP:
//   POST /v1/inputs (single PUT or R2 multipart chunks)
//   POST /v1/jobs
//   GET  /v1/jobs/:id?wait_ms=...
//   POST /v1/jobs/:id/share (optional permanent v2 preview link)
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, mkdir, open, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inferContentType } from './local-files.js';

const DEFAULT_API_URL = 'https://api.spatialcompiler.dev';
const POLL_WAIT_MS = 25_000;
const MAX_POLL_ATTEMPTS = 40;

const ENGINE_PRESETS = {
  threejs: { target: 'threejs', triangles: 10_000, lodCount: 3, collider: 'none' },
  godot: { target: 'godot', triangles: 15_000, lodCount: 4, collider: 'hull' },
  unity: { target: 'unity', triangles: 20_000, lodCount: 4, collider: 'hull' },
  unreal: { target: 'unreal', triangles: 35_000, lodCount: 4, collider: 'hull' },
  roblox: { target: 'roblox', triangles: 9_500, lodCount: 2, collider: 'hull' },
};

export function meshPresetSpec(filename, engine = 'godot', sizeM = 1.5) {
  const key = String(engine || 'godot').trim().toLowerCase();
  const cfg = ENGINE_PRESETS[key];
  if (!cfg) {
    throw new Error(`Unknown engine "${engine}". Use one of: ${Object.keys(ENGINE_PRESETS).join(', ')}.`);
  }
  return [
    '[source]',
    `file = "${filename}"`,
    'kind = "generated"',
    '',
    '[units]',
    `size_m = ${sizeM}`,
    'size_axis = "height"',
    '',
    '[repair]',
    'enabled = true',
    'fix_winding = true',
    'fill_holes = "all"',
    'remesh = "auto"',
    'floaters = "detached"',
    '',
    '[simplify]',
    `triangles = ${cfg.triangles}`,
    '',
    '[lod]',
    `count = ${cfg.lodCount}`,
    'ratio = 0.5',
    '',
    '[collision]',
    `mode = "${cfg.collider}"`,
    '',
    '[export]',
    `targets = ["${cfg.target}"]`,
    'lod_layout = "files"',
    '',
  ].join('\n');
}

export function parseArgs(argv) {
  const opts = {
    spec: null,
    engine: null,
    module: null,
    quality: 'draft',
    inputs: [],
    maxTriangles: null,
    requireWatertight: false,
    allowUnready: false,
    share: true,
    outDir: null,
    summaryFile: null,
    apiUrl: process.env.SPATIAL_API_URL || DEFAULT_API_URL,
    apiKey: process.env.SPATIAL_API_KEY || process.env.SPATIAL_COMPILER_API_KEY || '',
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value after ${a}`);
      return argv[++i];
    };
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--spec') opts.spec = next();
    else if (a === '--engine') opts.engine = next();
    else if (a === '--module') opts.module = next();
    else if (a === '--quality') opts.quality = next();
    else if (a === '--input' || a === '-i') opts.inputs.push(next());
    else if (a === '--max-triangles') opts.maxTriangles = Number(next());
    else if (a === '--require-watertight') opts.requireWatertight = true;
    else if (a === '--allow-unready') opts.allowUnready = true;
    else if (a === '--share') opts.share = true;
    else if (a === '--no-share') opts.share = false;
    else if (a === '--out') opts.outDir = next();
    else if (a === '--summary-file') opts.summaryFile = next();
    else if (a === '--api-url') opts.apiUrl = next();
    else if (a === '--api-key') opts.apiKey = next();
    else if (!a.startsWith('-')) opts.inputs.push(a);
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

async function sha256File(filePath) {
  const info = await stat(filePath);
  if (!info.isFile() || info.size <= 0) {
    throw new Error(`Input file must be a non-empty file: ${filePath}`);
  }
  const hash = createHash('sha256');
  await new Promise((resolveStream, rejectStream) => {
    const s = createReadStream(filePath);
    s.on('data', (chunk) => hash.update(chunk));
    s.on('error', rejectStream);
    s.on('end', resolveStream);
  });
  return { bytes: info.size, sha256: hash.digest('hex') };
}

function resolveUrl(apiUrl, pathOrUrl) {
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  return new URL(pathOrUrl, apiUrl).toString();
}

async function apiJson(apiUrl, apiKey, method, path, body, extraHeaders = {}) {
  const headers = {
    Accept: 'application/json',
    Authorization: `Bearer ${apiKey}`,
    'User-Agent': 'spatial-compiler-check/0.1.12',
    ...extraHeaders,
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(resolveUrl(apiUrl, path), {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || `HTTP ${res.status}`;
    const code = data?.error?.code || data?.code || `HTTP_${res.status}`;
    const err = new Error(`${code}: ${msg}`);
    err.status = res.status;
    err.code = code;
    throw err;
  }
  return data;
}

async function uploadInput(apiUrl, apiKey, filePath) {
  const abs = resolve(filePath);
  const filename = basename(abs);
  const { bytes, sha256 } = await sha256File(abs);
  const contentType = inferContentType(filename);
  const reg = await apiJson(apiUrl, apiKey, 'POST', '/v1/inputs', {
    filename,
    bytes,
    sha256,
    content_type: contentType,
  });
  if (reg.status === 'ready') {
    return { input_id: reg.input_id, as: filename, bytes };
  }
  if (reg.upload_mode === 'multipart' && reg.upload_part_url_template && reg.upload_complete_url && reg.part_size_bytes && reg.part_count) {
    const fh = await open(abs, 'r');
    try {
      for (let part = 1; part <= reg.part_count; part++) {
        const offset = (part - 1) * reg.part_size_bytes;
        const len = Math.min(reg.part_size_bytes, bytes - offset);
        const buf = Buffer.allocUnsafe(len);
        const { bytesRead } = await fh.read(buf, 0, len, offset);
        const chunk = bytesRead === len ? buf : buf.subarray(0, bytesRead);
        const partUrl = resolveUrl(apiUrl, reg.upload_part_url_template.replace('{part_number}', String(part)));
        const putRes = await fetch(partUrl, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(chunk.byteLength) },
          body: chunk,
        });
        if (!putRes.ok) {
          throw new Error(`Multipart part ${part}/${reg.part_count} upload failed (HTTP ${putRes.status})`);
        }
      }
    } finally {
      await fh.close();
    }
    const compRes = await fetch(resolveUrl(apiUrl, reg.upload_complete_url), { method: 'POST' });
    if (!compRes.ok) {
      throw new Error(`Multipart upload complete failed (HTTP ${compRes.status})`);
    }
    return { input_id: reg.input_id, as: filename, bytes };
  }
  if (reg.upload_url) {
    const raw = await readFile(abs);
    const putRes = await fetch(resolveUrl(apiUrl, reg.upload_url), {
      method: 'PUT',
      headers: { 'Content-Type': contentType, 'Content-Length': String(raw.byteLength) },
      body: raw,
    });
    if (!putRes.ok) {
      throw new Error(`Input upload failed (HTTP ${putRes.status})`);
    }
    return { input_id: reg.input_id, as: filename, bytes };
  }
  throw new Error(`Input registration for ${filename} did not return an upload URL.`);
}

async function saveArtifacts(apiUrl, job, outDir) {
  const root = resolve(outDir);
  await mkdir(root, { recursive: true });
  const saved = [];
  for (const f of job.files || []) {
    if (!f?.path || !f?.url) continue;
    const dest = resolve(root, f.path);
    if (dest !== root && !dest.startsWith(root + sep)) continue;
    const res = await fetch(resolveUrl(apiUrl, f.url));
    if (!res.ok) continue;
    const bytes = Buffer.from(await res.arrayBuffer());
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, bytes);
    saved.push(dest);
  }
  return saved;
}

export function evaluateAssetResult(job, opts) {
  const reasons = [];
  if (job.state !== 'succeeded') {
    reasons.push(`Job ended with state "${job.state}"${job.error?.message ? `: ${job.error.message}` : ''}`);
  }
  const report = job.report || {};
  if (report.ok === false) {
    reasons.push('Compiler report returned ok=false');
  }
  const metrics = report.metrics || {};
  const readiness = metrics.readiness || null;
  const sourceTris = typeof metrics.source?.triangles === 'number' ? metrics.source.triangles : null;
  const lod0Tris = Array.isArray(metrics.lods) && typeof metrics.lods[0]?.triangles === 'number'
    ? metrics.lods[0].triangles
    : typeof metrics.repair?.triangles === 'number'
      ? metrics.repair.triangles
      : null;
  const watertight = typeof metrics.repair?.watertight === 'boolean'
    ? metrics.repair.watertight
    : typeof readiness?.watertight?.watertight_after_repair === 'boolean'
      ? readiness.watertight.watertight_after_repair
      : null;

  if (!opts.allowUnready && readiness && readiness.ready === false) {
    const blocking = Array.isArray(readiness.blocking)
      ? readiness.blocking.map((b) => b.fix_key || b.check || 'blocking').join(', ')
      : 'readiness=false';
    reasons.push(`Asset failed readiness gate (${blocking})`);
  }
  if (opts.requireWatertight && watertight === false) {
    reasons.push('Asset is not watertight after repair');
  }
  if (typeof opts.maxTriangles === 'number' && Number.isFinite(opts.maxTriangles) && opts.maxTriangles > 0 && lod0Tris !== null && lod0Tris > opts.maxTriangles) {
    reasons.push(`LOD0 triangles (${lod0Tris}) exceeded --max-triangles budget (${opts.maxTriangles})`);
  }
  const warnings = Array.isArray(report.warnings) ? report.warnings : [];
  return {
    passed: reasons.length === 0,
    reasons,
    sourceTris,
    lod0Tris,
    watertight,
    ready: readiness ? readiness.ready : null,
    warningCount: warnings.length,
    warnings,
  };
}

export function formatMarkdownSummary(results) {
  const allPassed = results.every((r) => r.eval.passed);
  const lines = [
    `## ${allPassed ? 'PASS' : 'FAIL'} Spatial Compiler Asset Check`,
    '',
    '| Asset | Gate | Triangles | Watertight | Warnings | Preview |',
    '|---|---|---|---|---|---|',
  ];
  for (const r of results) {
    const tris = r.eval.sourceTris !== null && r.eval.lod0Tris !== null
      ? `${r.eval.sourceTris.toLocaleString('en-US')} -> ${r.eval.lod0Tris.toLocaleString('en-US')}`
      : r.eval.lod0Tris !== null
        ? r.eval.lod0Tris.toLocaleString('en-US')
        : '-';
    const wt = r.eval.watertight === true ? 'Yes' : r.eval.watertight === false ? 'No' : '-';
    const preview = r.shareUrl ? `[Inspect](${r.shareUrl})` : '-';
    lines.push(`| \`${r.label}\` | ${r.eval.passed ? 'PASS' : 'FAIL'} | ${tris} | ${wt} | ${r.eval.warningCount} | ${preview} |`);
  }
  const failed = results.filter((r) => !r.eval.passed);
  if (failed.length > 0) {
    lines.push('', '### Blocking Findings');
    for (const f of failed) {
      for (const reason of f.eval.reasons) {
        lines.push(`- **${f.label}:** ${reason}`);
      }
    }
  }
  lines.push('');
  return lines.join('\n');
}

export async function runAssetCheck(opts) {
  if (!opts.apiKey) {
    throw new Error('SPATIAL_API_KEY is required (set env var or pass --api-key).');
  }
  if (!opts.spec && !opts.engine) {
    throw new Error('Pass either --spec <path.spc.toml> or --engine <threejs|godot|unity|unreal|roblox>.');
  }
  const specTextFromFile = opts.spec ? await readFile(resolve(opts.spec), 'utf8') : null;
  const specNameFromFile = opts.spec ? basename(opts.spec) : null;
  const targets = opts.inputs.length > 0 ? opts.inputs : [null];
  const results = [];

  for (const inputPath of targets) {
    const label = inputPath ? basename(inputPath) : (specNameFromFile || 'spec.spc.toml');
    const uploaded = inputPath ? await uploadInput(opts.apiUrl, opts.apiKey, inputPath) : null;
    const module = opts.module || (uploaded || opts.engine ? 'meshfx' : 'pyrofx');
    const spec = specTextFromFile ?? meshPresetSpec(uploaded ? uploaded.as : 'model.glb', opts.engine || 'godot');
    const specName = specNameFromFile ?? `${opts.engine || 'godot'}_cleanup.spc.toml`;

    const created = await apiJson(opts.apiUrl, opts.apiKey, 'POST', '/v1/jobs', {
      module,
      operation: 'bake',
      quality: opts.quality === 'final' ? 'final' : 'draft',
      spec_name: specName,
      spec,
      wait_ms: POLL_WAIT_MS,
      ...(uploaded ? { inputs: [{ input_id: uploaded.input_id, as: uploaded.as }] } : {}),
    });

    let job = created;
    const jobId = created.job_id || created.id;
    const doneStates = new Set(['succeeded', 'partial', 'failed', 'cancelled', 'rejected']);
    for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS && !doneStates.has(job.state); attempt++) {
      job = await apiJson(opts.apiUrl, opts.apiKey, 'GET', `/v1/jobs/${encodeURIComponent(jobId)}?wait_ms=${POLL_WAIT_MS}`);
    }

    let shareUrl = job.public_share_url || job.preview_url || null;
    if (opts.share && job.state === 'succeeded') {
      try {
        const shared = await apiJson(opts.apiUrl, opts.apiKey, 'POST', `/v1/jobs/${encodeURIComponent(jobId)}/share`, { public: true });
        if (shared?.url) shareUrl = shared.url;
      } catch {
        // Keep existing preview URL if share minting is unavailable.
      }
    }

    const evalRes = evaluateAssetResult(job, opts);
    if (opts.outDir && job.state === 'succeeded') {
      const dest = targets.length > 1 ? resolve(opts.outDir, label.replace(/[^A-Za-z0-9._-]/g, '_')) : opts.outDir;
      await saveArtifacts(opts.apiUrl, job, dest);
    }
    results.push({ label, jobId, shareUrl, eval: evalRes });
  }

  const markdown = formatMarkdownSummary(results);
  if (opts.summaryFile) {
    await mkdir(dirname(resolve(opts.summaryFile)), { recursive: true });
    await writeFile(resolve(opts.summaryFile), markdown, 'utf8');
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`, 'utf8');
  }
  return {
    passed: results.every((r) => r.eval.passed),
    results,
    markdown,
  };
}

const USAGE = `Usage: spatial-compiler-check [options] [asset.glb ...]

Validate and compile 3D assets in CI against Spatial Compiler readiness and budget gates.

Options:
  --spec <file>           Path to a .spc.toml spec file
  --engine <name>         Auto-generate meshfx preset (threejs, godot, unity, unreal, roblox)
  --input, -i <file>      Input 3D asset (.glb, .obj, .stl, .ply, .fbx). Repeatable.
  --module <name>         Module id (meshfx, pyrofx, geofx)
  --quality <draft|final> Compile quality (default: draft)
  --max-triangles <n>     Fail if LOD0 triangle count exceeds <n>
  --require-watertight    Fail if repaired mesh is not watertight
  --allow-unready         Do not fail when report.metrics.readiness.ready is false
  --no-share              Skip minting a permanent public share link
  --out <dir>             Download compiled artifacts into <dir>
  --summary-file <path>   Write Markdown telemetry summary to <path>
  --api-url <url>         Override gateway base URL (default: https://api.spatialcompiler.dev)
  --api-key <key>         Override SPATIAL_API_KEY env var
`;

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      process.stdout.write(USAGE);
      process.exit(0);
    }
    const out = await runAssetCheck(opts);
    process.stdout.write(out.markdown);
    process.exit(out.passed ? 0 : 1);
  } catch (err) {
    process.stderr.write(`spatial-compiler-check error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
