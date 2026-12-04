import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, resolve, sep } from 'node:path';

export const LOCAL_PATH_SCHEMA = {
  type: 'string',
  description:
    'Local file path on this machine. The connector reads, hashes, and uploads the file automatically so bytes, sha256, and curl are not needed.',
};

export const SAVE_DIR_SCHEMA = {
  type: 'string',
  description:
    'Optional local directory path. When the job succeeds, the connector downloads all artifact files into this directory and adds saved_files to the result.',
};

const MIME_BY_EXT = {
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.fbx': 'application/octet-stream',
  '.obj': 'text/plain',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.exr': 'image/x-exr',
  '.hdr': 'image/vnd.radiance',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.vdb': 'application/octet-stream',
  '.toml': 'application/toml',
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.raw': 'application/octet-stream',
  '.r16': 'application/octet-stream',
  '.r32': 'application/octet-stream',
};

export function inferContentType(filename) {
  return MIME_BY_EXT[extname(filename || '').toLowerCase()] || 'application/octet-stream';
}

export function expandHome(filePath) {
  if (typeof filePath !== 'string') return '';
  if (filePath === '~') return homedir();
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return resolve(homedir(), filePath.slice(2));
  }
  return filePath;
}

/**
 * Add local-connector-only parameters (`local_path` on `add_input`, `save_dir`
 * on `submit` and `get_job`) to a tools/list array without mutating inputs.
 */
export function augmentTools(tools) {
  if (!Array.isArray(tools)) return tools;
  return tools.map((t) => {
    if (!t || typeof t !== 'object') return t;
    const schema = t.inputSchema && typeof t.inputSchema === 'object' ? { ...t.inputSchema } : undefined;
    const props = schema?.properties && typeof schema.properties === 'object' ? { ...schema.properties } : undefined;
    if (t.name === 'add_input' && schema && props) {
      if (!props.local_path) props.local_path = LOCAL_PATH_SCHEMA;
      schema.properties = props;
      if (Array.isArray(schema.required)) {
        const nextReq = schema.required.filter((k) => k !== 'filename');
        if (nextReq.length) schema.required = nextReq;
        else delete schema.required;
      }
      const desc = String(t.description || '');
      const description = desc.includes('local_path')
        ? desc
        : `${desc} Pass local_path for a file on disk to read, hash, and upload it in one call.`.trim();
      return { ...t, description, inputSchema: schema };
    }
    if ((t.name === 'submit' || t.name === 'get_job') && schema && props) {
      if (!props.save_dir) props.save_dir = SAVE_DIR_SCHEMA;
      schema.properties = props;
      const desc = String(t.description || '');
      const description = desc.includes('save_dir')
        ? desc
        : `${desc} Pass save_dir to download succeeded job artifacts to a local directory automatically.`.trim();
      return { ...t, description, inputSchema: schema };
    }
    return t;
  });
}

function parseJsonResult(result) {
  if (!result || result.isError) return null;
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return { payload: structuredClone(result.structuredContent), textIndex: findJsonTextIndex(result.content) };
  }
  const idx = findJsonTextIndex(result.content);
  if (idx < 0) return null;
  try {
    const payload = JSON.parse(result.content[idx].text);
    if (payload && typeof payload === 'object') return { payload, textIndex: idx };
  } catch {
    // Non-JSON text block.
  }
  return null;
}

function findJsonTextIndex(content) {
  if (!Array.isArray(content)) return -1;
  for (let i = 0; i < content.length; i++) {
    const item = content[i];
    if (item?.type === 'text' && typeof item.text === 'string' && item.text.trim().startsWith('{')) {
      return i;
    }
  }
  return -1;
}

function replaceJsonResult(result, payload, textIndex) {
  const content = Array.isArray(result.content) ? result.content.map((item) => ({ ...item })) : [];
  const text = JSON.stringify(payload, null, 2);
  if (textIndex >= 0 && textIndex < content.length) {
    content[textIndex] = { ...content[textIndex], type: 'text', text };
  } else {
    content.unshift({ type: 'text', text });
  }
  const next = { ...result, content };
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    next.structuredContent = payload;
  }
  return next;
}

export function toolErrorResult(message) {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
}

async function hashFileStreaming(filePath) {
  const hash = createHash('sha256');
  await new Promise((resolveDone, rejectDone) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', rejectDone);
    stream.on('end', resolveDone);
  });
  return hash.digest('hex');
}

/**
 * If `add_input` was called with `local_path`, stat and stream-hash the file locally
 * and rewrite the arguments to `{ filename, bytes, sha256, content_type, ... }`.
 */
export async function prepareLocalAddInput(rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object' || !rawArgs.local_path) {
    return { args: rawArgs, prepared: null };
  }
  const resolved = resolve(expandHome(rawArgs.local_path));
  let bytes;
  let sha256;
  try {
    const info = await stat(resolved);
    if (!info.isFile()) {
      throw new Error('path is not a regular file');
    }
    bytes = info.size;
    if (bytes === 0) {
      throw new Error('file is empty (0 bytes)');
    }
    sha256 = await hashFileStreaming(resolved);
  } catch (err) {
    throw new Error(`Could not read local_path "${rawArgs.local_path}": ${err.message}`);
  }
  const filename = (typeof rawArgs.filename === 'string' && rawArgs.filename.trim()) || basename(resolved);
  const contentType =
    (typeof rawArgs.content_type === 'string' && rawArgs.content_type.trim()) || inferContentType(filename);

  const args = { ...rawArgs };
  delete args.local_path;
  delete args.text;
  args.filename = filename;
  args.bytes = bytes;
  args.sha256 = sha256;
  if (!args.content_type) args.content_type = contentType;

  return {
    args,
    prepared: {
      localPath: resolved,
      filename,
      bytes,
      sha256,
      contentType,
    },
  };
}

async function uploadMultipart(payload, prepared) {
  const partSize = Number(payload.part_size_bytes);
  const partCount = Number(payload.part_count);
  const template = String(payload.upload_part_url_template || '');
  const completeUrl = String(payload.upload_complete_url || '');
  const abortUrl = typeof payload.upload_abort_url === 'string' ? payload.upload_abort_url : '';
  if (!Number.isSafeInteger(partSize) || partSize <= 0 || !Number.isSafeInteger(partCount) || partCount <= 0 || !template || !completeUrl) {
    return { ok: false, error: `Registered multipart input ${payload.input_id || ''}, but server metadata was incomplete.` };
  }
  const abortBestEffort = async () => {
    if (!abortUrl) return;
    try { await fetch(abortUrl, { method: 'DELETE' }); } catch { /* best effort */ }
  };
  const fh = await open(prepared.localPath, 'r');
  try {
    for (let partNumber = 1; partNumber <= partCount; partNumber++) {
      const offset = (partNumber - 1) * partSize;
      const len = Math.min(partSize, prepared.bytes - offset);
      const buf = Buffer.allocUnsafe(len);
      let readTotal = 0;
      while (readTotal < len) {
        const { bytesRead } = await fh.read(buf, readTotal, len - readTotal, offset + readTotal);
        if (bytesRead === 0) break;
        readTotal += bytesRead;
      }
      if (readTotal !== len) {
        await abortBestEffort();
        return { ok: false, error: `File changed while reading part ${partNumber} of ${prepared.localPath}.` };
      }
      const partUrl = template.replace('{part_number}', String(partNumber));
      let res;
      try {
        res = await fetch(partUrl, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(len),
          },
          body: buf,
        });
      } catch (err) {
        await abortBestEffort();
        return { ok: false, error: `Multipart upload failed on part ${partNumber}/${partCount}: ${err.message}` };
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        await abortBestEffort();
        return { ok: false, error: `Multipart part ${partNumber}/${partCount} returned HTTP ${res.status}: ${body.slice(0, 300)}` };
      }
    }
  } finally {
    await fh.close();
  }
  let done;
  try {
    done = await fetch(completeUrl, { method: 'POST' });
  } catch (err) {
    await abortBestEffort();
    return { ok: false, error: `Multipart complete failed: ${err.message}` };
  }
  if (!done.ok) {
    const body = await done.text().catch(() => '');
    await abortBestEffort();
    return { ok: false, error: `Multipart complete returned HTTP ${done.status}: ${body.slice(0, 300)}` };
  }
  return { ok: true };
}

/**
 * Finish a local `add_input` call: if the hosted service returned an
 * `upload_url` (single PUT) or multipart upload URLs (status !== 'ready'),
 * upload the exact bytes so the input is immediately ready for `estimate` or `submit`.
 */
export async function completeLocalUpload(result, prepared) {
  if (!prepared || !result || result.isError) return result;
  const parsed = parseJsonResult(result);
  if (!parsed) return result;
  const { payload, textIndex } = parsed;

  if (payload.status === 'ready') {
    payload.local_path = prepared.localPath;
    payload.uploaded = false;
    return replaceJsonResult(result, payload, textIndex);
  }

  if (payload.upload_mode === 'multipart') {
    const outcome = await uploadMultipart(payload, prepared);
    if (!outcome.ok) return toolErrorResult(outcome.error);
    payload.status = 'ready';
    payload.uploaded = true;
    payload.local_path = prepared.localPath;
    delete payload.upload_part_url_template;
    delete payload.upload_complete_url;
    delete payload.upload_abort_url;
    return replaceJsonResult(result, payload, textIndex);
  }

  if (!payload.upload_url) {
    payload.local_path = prepared.localPath;
    payload.uploaded = false;
    return replaceJsonResult(result, payload, textIndex);
  }

  let fileData;
  try {
    fileData = await readFile(prepared.localPath);
  } catch (err) {
    return toolErrorResult(`Registered input ${payload.input_id || ''}, but could not read file for upload: ${err.message}`);
  }

  let res;
  try {
    res = await fetch(payload.upload_url, {
      method: 'PUT',
      headers: {
        'Content-Type': prepared.contentType,
        'Content-Length': String(prepared.bytes),
      },
      body: fileData,
    });
  } catch (err) {
    return toolErrorResult(`Registered input ${payload.input_id || ''}, but PUT upload failed: ${err.message}`);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    return toolErrorResult(
      `Registered input ${payload.input_id || ''}, but PUT upload returned HTTP ${res.status}: ${body.slice(0, 300)}`,
    );
  }

  payload.status = 'ready';
  payload.uploaded = true;
  payload.local_path = prepared.localPath;
  delete payload.upload_url;
  return replaceJsonResult(result, payload, textIndex);
}

function buildArtifactUrl(file, download) {
  if (typeof file.url === 'string' && file.url) return file.url;
  if (!download?.base || typeof file.path !== 'string') return null;
  const base = download.base.endsWith('/') ? download.base : `${download.base}/`;
  const rel = file.path.replace(/^\/+/, '');
  const token = download.token ? `?${download.token.replace(/^\?/, '')}` : '';
  return `${base}${rel}${token}`;
}

function safeDestPath(rootDir, relPath) {
  const cleaned = String(relPath || '').replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\0')) {
    throw new Error(`Unsafe artifact path: ${relPath}`);
  }
  const dest = resolve(rootDir, cleaned);
  const rootPrefix = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;
  if (dest !== rootDir && !dest.startsWith(rootPrefix)) {
    throw new Error(`Artifact path escapes save_dir: ${relPath}`);
  }
  return dest;
}

/**
 * If `submit` or `get_job` was called with `save_dir` and the returned job
 * succeeded with downloadable files, download them into `save_dir` and report
 * `saved_dir` + `saved_files` in the JSON tool result.
 */
export async function downloadJobArtifacts(result, saveDir) {
  if (!saveDir || !result || result.isError) return result;
  const parsed = parseJsonResult(result);
  if (!parsed) return result;
  const { payload, textIndex } = parsed;

  const files = Array.isArray(payload.files)
    ? payload.files
    : Array.isArray(payload.artifacts)
      ? payload.artifacts
      : null;
  if (payload.state !== 'succeeded' || !files || files.length === 0) {
    return result;
  }

  const rootDir = resolve(expandHome(saveDir));
  await mkdir(rootDir, { recursive: true });

  const savedFiles = [];
  const errors = [];
  for (const file of files) {
    const url = buildArtifactUrl(file, payload.download);
    if (!url || !file.path) continue;
    try {
      const dest = safeDestPath(rootDir, file.path);
      const res = await fetch(url);
      if (!res.ok) {
        errors.push({ path: file.path, error: `HTTP ${res.status}` });
        continue;
      }
      const data = Buffer.from(await res.arrayBuffer());
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, data);
      savedFiles.push({ path: file.path, local_path: dest, bytes: data.byteLength });
    } catch (err) {
      errors.push({ path: file.path, error: err.message });
    }
  }

  payload.saved_dir = rootDir;
  payload.saved_files = savedFiles;
  if (errors.length) payload.download_errors = errors;
  return replaceJsonResult(result, payload, textIndex);
}
