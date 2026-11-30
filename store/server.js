const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createClient } = require('redis');

const app = express();
app.use(express.raw({ type: 'application/octet-stream', limit: '20mb' }));
const PORT = Number(process.env.PORT || 5001);
const STORE_ID = process.env.STORE_ID || 'store';
const DATA_DIR = process.env.DATA_DIR || '/data';
const PACK_FILE = path.join(DATA_DIR, 'haystack.pack');
const INDEX_FILE = path.join(DATA_DIR, 'index.jsonl');
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const index = new Map();

fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(PACK_FILE)) fs.writeFileSync(PACK_FILE, '');
if (fs.existsSync(INDEX_FILE)) {
  for (const line of fs.readFileSync(INDEX_FILE, 'utf8').split('\n').filter(Boolean)) {
    try {
      const event = JSON.parse(line);
      const key = `${event.id}:${event.variant}`;
      if (event.type === 'put') index.set(key, event.entry);
      if (event.type === 'delete') {
        for (const variant of ['full', 'thumb']) index.delete(`${event.id}:${variant}`);
      }
    } catch (e) { console.error('Skipping bad index record:', e.message); }
  }
}

const redis = createClient({ url: REDIS_URL });
redis.on('error', err => console.error('Redis error:', err.message));
redis.connect().catch(err => console.error('Redis connection failed:', err.message));

function appendIndex(event) {
  fs.appendFileSync(INDEX_FILE, JSON.stringify(event) + '\n');
}
function cacheKey(id, variant) { return `photo:${STORE_ID}:${id}:${variant}`; }

app.put('/objects/:id', async (req, res) => {
  const variant = req.query.variant;
  if (!['full', 'thumb'].includes(variant)) return res.status(400).json({ error: 'Invalid variant' });
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) return res.status(400).json({ error: 'Empty body' });

  const offset = fs.statSync(PACK_FILE).size;
  const header = Buffer.from(`${req.body.length}\n`);
  fs.appendFileSync(PACK_FILE, Buffer.concat([header, req.body]));
  const entry = { offset, headerLength: header.length, length: req.body.length, contentType: 'image/webp' };
  appendIndex({ type: 'put', id: req.params.id, variant, entry });
  index.set(`${req.params.id}:${variant}`, entry);
  try { if (redis.isReady) await redis.del(cacheKey(req.params.id, variant)); } catch {}
  res.status(201).json({ ok: true, store: STORE_ID });
});

app.get('/objects/:id', async (req, res) => {
  const variant = req.query.variant || 'full';
  if (!['full', 'thumb'].includes(variant)) return res.status(400).end();
  const key = `${req.params.id}:${variant}`;
  const entry = index.get(key);
  if (!entry) return res.status(404).json({ error: 'Not found' });

  try {
    if (redis.isReady) {
      const cached = await redis.get(cacheKey(req.params.id, variant));
      if (cached) {
        res.set('X-Cache', 'HIT');
        res.set('X-Disk-Ops', '0');
        res.set('Content-Type', 'image/webp');
        return res.send(Buffer.from(cached, 'base64'));
      }
    }
  } catch {}

  res.set('X-Cache', 'MISS');
  const fd = fs.openSync(PACK_FILE, 'r');
  const data = Buffer.alloc(entry.length);
  fs.readSync(fd, data, 0, entry.length, entry.offset + entry.headerLength);
  fs.closeSync(fd);
  res.set('X-Disk-Ops', '2');

  try { if (redis.isReady) await redis.set(cacheKey(req.params.id, variant), data.toString('base64'), { EX: 600 }); } catch {}
  res.set('Content-Type', 'image/webp');
  res.send(data);
});

app.delete('/objects/:id', async (req, res) => {
  const id = req.params.id;
  appendIndex({ type: 'delete', id });
  index.delete(`${id}:full`);
  index.delete(`${id}:thumb`);
  try {
    if (redis.isReady) {
      await redis.del(cacheKey(id, 'full'));
      await redis.del(cacheKey(id, 'thumb'));
    }
  } catch {}
  res.status(204).end();
});

app.get('/healthz', (req, res) => res.json({ status: 'ok', store: STORE_ID, indexedVariants: index.size }));
app.listen(PORT, () => console.log(`${STORE_ID} listening on ${PORT}; rebuilt ${index.size} index entries`));
