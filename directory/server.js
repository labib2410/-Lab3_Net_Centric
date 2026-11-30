const express = require('express');
const fs = require('fs');
const path = require('path');
const { createClient } = require('redis');

const app = express();
app.use(express.json({ limit: '1mb' }));
const PORT = Number(process.env.PORT || 4000);
const DATA_FILE = process.env.DATA_FILE || '/data/directory.jsonl';
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const records = new Map();

fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
if (fs.existsSync(DATA_FILE)) {
  for (const line of fs.readFileSync(DATA_FILE, 'utf8').split('\n').filter(Boolean)) {
    try {
      const event = JSON.parse(line);
      if (event.type === 'put') records.set(event.record.id, event.record);
      if (event.type === 'delete') {
        const old = records.get(event.id);
        if (old) records.set(event.id, { ...old, deleted: true });
      }
    } catch (e) { console.error('Skipping invalid journal line:', e.message); }
  }
}

const redis = createClient({ url: REDIS_URL });
redis.on('error', err => console.error('Redis error:', err.message));
redis.connect().catch(err => console.error('Redis connection failed:', err.message));

function append(event) {
  fs.appendFileSync(DATA_FILE, JSON.stringify(event) + '\n');
}
function cacheKey(id) { return `directory:${id}`; }

app.put('/photos/:id', async (req, res) => {
  const record = { ...req.body, id: req.params.id, deleted: false };
  append({ type: 'put', record });
  records.set(record.id, record);
  try { if (redis.isReady) await redis.del(cacheKey(record.id)); } catch {}
  res.status(201).json({ ok: true });
});

app.get('/photos/:id', async (req, res) => {
  const id = req.params.id;
  try {
    if (redis.isReady) {
      const cached = await redis.get(cacheKey(id));
      if (cached) {
        const record = JSON.parse(cached);
        if (record.deleted) return res.status(404).json({ error: 'Not found' });
        return res.json(record);
      }
    }
  } catch {}
  const record = records.get(id);
  if (!record || record.deleted) return res.status(404).json({ error: 'Not found' });
  try { if (redis.isReady) await redis.set(cacheKey(id), JSON.stringify(record), { EX: 300 }); } catch {}
  res.json(record);
});

app.delete('/photos/:id', async (req, res) => {
  const id = req.params.id;
  const record = records.get(id);
  if (!record || record.deleted) return res.status(404).json({ error: 'Not found' });
  append({ type: 'delete', id });
  records.set(id, { ...record, deleted: true });
  try { if (redis.isReady) await redis.del(cacheKey(id)); } catch {}
  res.status(204).end();
});

app.get('/healthz', (req, res) => res.json({ status: 'ok', records: records.size }));
app.listen(PORT, () => console.log(`Directory listening on ${PORT}; loaded ${records.size} records`));
