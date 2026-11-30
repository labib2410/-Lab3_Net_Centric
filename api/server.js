const express = require('express');
const sharp = require('sharp');
const crypto = require('crypto');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const DIRECTORY = process.env.DIRECTORY_URL || 'http://localhost:4000';
const STORES = (process.env.STORE_URLS || '').split(',').filter(Boolean);
const MAX_BYTES = Number(process.env.MAX_UPLOAD_MB || 15) * 1024 * 1024;
const INTERNAL_REQUEST_TIMEOUT_MS = 2500;

let cacheHits = 0;
let cacheMisses = 0;
let readCount = 0;
let diskOpsTotal = 0;
let readLatencyMs = [];

app.use(express.raw({ type: ['image/png'], limit: `${MAX_BYTES}b` }));

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    signal: options.signal || AbortSignal.timeout(INTERNAL_REQUEST_TIMEOUT_MS)
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    const error = new Error(body || `Request failed: ${response.status}`);
    error.status = response.status;
    throw error;
  }
  if (response.status === 204) return null;
  return response.json();
}

async function storeWrite(base, id, variant, bytes) {
  const response = await fetch(`${base}/objects/${id}?variant=${variant}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bytes,
    signal: AbortSignal.timeout(INTERNAL_REQUEST_TIMEOUT_MS)
  });
  if (!response.ok) throw new Error(`Store write failed (${base}): ${response.status}`);
}

app.post('/photos', async (req, res) => {
  try {
    if (!req.is('image/png') || !Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(415).json({ error: 'Send a non-empty PNG body with Content-Type: image/png' });
    }

    const metadata = await sharp(req.body).metadata();
    if (metadata.format !== 'png') {
      return res.status(415).json({ error: 'Only PNG images are accepted' });
    }

    const id = crypto.randomUUID();
    const full = await sharp(req.body)
      .resize({ width: 1920, height: 1920, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 }).toBuffer();
    const thumb = await sharp(req.body)
      .resize({ width: 320, height: 320, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 70 }).toBuffer();
    for (const store of STORES) {
      await storeWrite(store, id, 'full', full);
      await storeWrite(store, id, 'thumb', thumb);
    }

    await requestJson(`${DIRECTORY}/photos/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id,
        variants: {
          full: { contentType: 'image/webp', size: full.length },
          thumb: { contentType: 'image/webp', size: thumb.length }
        },
        stores: STORES.map((_, i) => `store${i + 1}`),
        createdAt: new Date().toISOString(),
        deleted: false
      })
    });

    return res.status(201).json({ id });
  } catch (error) {
    console.error('Upload error:', error);
    return res.status(500).json({ error: 'Upload failed', detail: error.message });
  }
});

app.get('/photos/:id', async (req, res) => {
  const started = Date.now();
  try {
    const id = req.params.id;
    const variant = req.query.size === 'thumb' ? 'thumb' : 'full';
    if (req.query.size && !['thumb', 'full'].includes(req.query.size)) {
      return res.status(400).json({ error: 'size must be full or thumb' });
    }

    const record = await requestJson(`${DIRECTORY}/photos/${id}`);
    if (!record || record.deleted) return res.status(404).json({ error: 'Photo not found' });

    for (const store of STORES) {
      try {
        const response = await fetch(`${store}/objects/${id}?variant=${variant}`, {
          signal: AbortSignal.timeout(INTERNAL_REQUEST_TIMEOUT_MS)
        });
        if (response.status === 404) continue;
        if (!response.ok) throw new Error(`Store returned ${response.status}`);
        const cacheStatus = response.headers.get('x-cache');
        if (cacheStatus === 'HIT') cacheHits++;
        if (cacheStatus === 'MISS') cacheMisses++;
        diskOpsTotal += Number(response.headers.get('x-disk-ops') || 0);
        const bytes = Buffer.from(await response.arrayBuffer());
        readCount++;
        readLatencyMs.push(Date.now() - started);
        if (readLatencyMs.length > 5000) readLatencyMs.shift();
        res.set('Content-Type', 'image/webp');
        res.set('Cache-Control', 'no-store');
        return res.status(200).send(bytes);
      } catch (err) {
        console.warn(`Read failed from ${store}:`, err.message);
      }
    }
    return res.status(404).json({ error: 'Photo not found on available stores' });
  } catch (error) {
    if (error.status === 404) return res.status(404).json({ error: 'Photo not found' });
    console.error('Read error:', error);
    return res.status(503).json({ error: 'No available store or directory' });
  }
});

app.delete('/photos/:id', async (req, res) => {
  try {
    await requestJson(`${DIRECTORY}/photos/${req.params.id}`, { method: 'DELETE' });
    await Promise.allSettled(STORES.map(store =>
      fetch(`${store}/objects/${req.params.id}`, {
        method: 'DELETE', signal: AbortSignal.timeout(INTERNAL_REQUEST_TIMEOUT_MS)
      })
    ));
    return res.status(204).end();
  } catch (error) {
    if (error.status === 404) return res.status(404).json({ error: 'Photo not found' });
    console.error('Delete error:', error);
    return res.status(503).json({ error: 'Delete failed' });
  }
});

app.get('/healthz', async (req, res) => {
  try {
    const [directory, ...stores] = await Promise.allSettled([
      fetch(`${DIRECTORY}/healthz`, { signal: AbortSignal.timeout(INTERNAL_REQUEST_TIMEOUT_MS) }),
      ...STORES.map(url => fetch(`${url}/healthz`, { signal: AbortSignal.timeout(INTERNAL_REQUEST_TIMEOUT_MS) }))
    ]);
    const available = directory.status === 'fulfilled' && directory.value.ok &&
      stores.some(x => x.status === 'fulfilled' && x.value.ok);
    return available ? res.status(200).json({ status: 'ok' }) : res.status(503).json({ status: 'unavailable' });
  } catch {
    return res.status(503).json({ status: 'unavailable' });
  }
});

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}

app.get('/metrics', (req, res) => {
  res.type('text/plain').send([
    '# HELP haystack_cache_hits_total Store cache hits observed by the API.',
    '# TYPE haystack_cache_hits_total counter',
    `haystack_cache_hits_total ${cacheHits}`,
    '# HELP haystack_cache_misses_total Store cache misses observed by the API.',
    '# TYPE haystack_cache_misses_total counter',
    `haystack_cache_misses_total ${cacheMisses}`,
    '# HELP haystack_reads_total Successful photo reads.',
    '# TYPE haystack_reads_total counter',
    `haystack_reads_total ${readCount}`,
    '# HELP haystack_disk_ops_total Disk operations reported by stores for successful reads.',
    '# TYPE haystack_disk_ops_total counter',
    `haystack_disk_ops_total ${diskOpsTotal}`,
    '# HELP haystack_disk_ops_per_read Average disk operations per successful read.',
    '# TYPE haystack_disk_ops_per_read gauge',
    `haystack_disk_ops_per_read ${readCount ? (diskOpsTotal / readCount).toFixed(4) : 0}`,
    '# HELP haystack_read_latency_p50_ms Median read latency in milliseconds.',
    '# TYPE haystack_read_latency_p50_ms gauge',
    `haystack_read_latency_p50_ms ${percentile(readLatencyMs, 0.50)}`,
    '# HELP haystack_read_latency_p99_ms 99th percentile read latency in milliseconds.',
    '# TYPE haystack_read_latency_p99_ms gauge',
    `haystack_read_latency_p99_ms ${percentile(readLatencyMs, 0.99)}`
  ].join('\n') + '\n');
});

app.listen(PORT, () => console.log(`API listening on ${PORT}`));
