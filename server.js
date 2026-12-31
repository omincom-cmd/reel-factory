// Web app: serves the dashboard and the API. Starts the daily worker too.
import http from 'node:http';
import crypto from 'node:crypto';
import { readFileSync, existsSync, statSync, createReadStream } from 'node:fs';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, addLog } from './database/database.js';
import { getManagerState, setAutomationMode, DESK as MANAGER } from './desks/manager/manager.js';
import { runDailyPipeline, startScheduler } from './worker/daily-worker.js';
import { STORAGE_DIR, mediaContentType } from './desks/desk-3-reel-creator/storage.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const DASHBOARD_DIR = resolve(join(ROOT, 'dashboard'));
const SAFE_STORAGE_DIR = resolve(STORAGE_DIR);

try {
  if (existsSync(join(ROOT, '.env'))) process.loadEnvFile(join(ROOT, '.env'));
} catch {
  // .env is optional in Phase 1
}

const PORT = Number(process.env.PORT) || 3000;
const HOST = (process.env.HOST || '127.0.0.1').trim();
const ADMIN_TOKEN = (process.env.ADMIN_TOKEN || '').trim();
const ADMIN_USER = (process.env.ADMIN_USER || 'admin').trim();
const ADMIN_PASS = (process.env.ADMIN_PASS || '').trim();
const AUTH_ENABLED = Boolean(ADMIN_TOKEN || ADMIN_PASS);

const db = openDb();

// Only seed demo data when explicitly requested via SEED_DEMO=1 AND the database is completely empty.
if (process.env.SEED_DEMO === '1') {
  const totalRows = ['trends', 'ideas', 'reels', 'logs']
    .reduce((sum, table) => sum + db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0);
  if (totalRows === 0) {
    await import('./database/seed-demo-data.js');
  }
}

// Start the daily worker inside the web app process.
startScheduler(db);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function safeEqual(a, b) {
  const ab = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function isAuthorized(req) {
  if (!AUTH_ENABLED) return true;
  const auth = String(req.headers.authorization || '');
  if (ADMIN_TOKEN && auth.startsWith('Bearer ')) {
    if (safeEqual(auth.slice(7).trim(), ADMIN_TOKEN)) return true;
  }
  if (ADMIN_PASS && auth.startsWith('Basic ')) {
    try {
      const decoded = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      if (idx !== -1) {
        const user = decoded.slice(0, idx);
        const pass = decoded.slice(idx + 1);
        if (safeEqual(user, ADMIN_USER) && safeEqual(pass, ADMIN_PASS)) return true;
      }
    } catch { /* invalid base64 */ }
  }
  return false;
}

function sendUnauthorized(res, isApi) {
  if (ADMIN_PASS && !isApi) {
    res.writeHead(401, {
      'WWW-Authenticate': 'Basic realm="Reel Factory Admin", charset="UTF-8"',
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    return res.end('Authentication required');
  }
  res.writeHead(401, {
    ...(ADMIN_PASS ? { 'WWW-Authenticate': 'Basic realm="Reel Factory Admin", charset="UTF-8"' } : {}),
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  return res.end(JSON.stringify({ ok: false, error: 'Authentication required' }));
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolveBody) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) req.destroy();
    });
    req.on('end', () => {
      try { resolveBody(raw ? JSON.parse(raw) : {}); } catch { resolveBody({}); }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const path = url.pathname;

  try {
    // --- Public media files (rendered reels in local storage; kept public for Instagram) ---
    if (path.startsWith('/media/') && (req.method === 'GET' || req.method === 'HEAD')) {
      let rel;
      try {
        rel = decodeURIComponent(path.slice('/media/'.length));
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        return res.end('Bad request');
      }
      const filePath = resolve(join(SAFE_STORAGE_DIR, normalize(rel)));
      if (!filePath.startsWith(SAFE_STORAGE_DIR + sep) || !existsSync(filePath) || !statSync(filePath).isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('Not found');
      }
      const size = statSync(filePath).size;
      const type = mediaContentType(filePath);
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range);
        const start = m && m[1] ? Number(m[1]) : 0;
        let end = m && m[2] ? Number(m[2]) : size - 1;
        if (!m || Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size) {
          res.writeHead(416, { 'Content-Range': `bytes */${size}` });
          return res.end();
        }
        end = Math.min(end, size - 1);
        res.writeHead(206, {
          'Content-Type': type,
          'Content-Length': end - start + 1,
          'Content-Range': `bytes ${start}-${end}/${size}`,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        });
        if (req.method === 'HEAD') return res.end();
        return createReadStream(filePath, { start, end }).pipe(res);
      }
      res.writeHead(200, {
        'Content-Type': type,
        'Content-Length': size,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      });
      return req.method === 'HEAD' ? res.end() : createReadStream(filePath).pipe(res);
    }

    // --- Admin authentication for dashboard & API ---
    if (!isAuthorized(req)) {
      return sendUnauthorized(res, path.startsWith('/api/'));
    }

    // --- API ---
    if (path === '/api/state' && req.method === 'GET') {
      return sendJson(res, 200, getManagerState(db));
    }

    if (path === '/api/run-now' && req.method === 'POST') {
      const result = await runDailyPipeline(db, 'manual');
      if (result.skipped) {
        return sendJson(res, 409, { ok: false, error: result.reason, result, state: getManagerState(db) });
      }
      return sendJson(res, 200, { ok: true, result, state: getManagerState(db) });
    }

    // --- Settings / automation mode ---
    const isSettingsPath = path === '/api/settings' || path === '/api/auto-mode' || path === '/api/mode' || path === '/api/automation-mode';
    if (isSettingsPath && req.method === 'GET') {
      const s = getManagerState(db);
      return sendJson(res, 200, {
        ok: true,
        automationMode: s.automationMode,
        manualMode: s.manualMode,
        autoMode: s.autoMode,
        cleanStreak: s.cleanStreak,
        cleanDaysRequired: s.cleanDaysRequired,
        autoReady: s.autoReady,
        lastCleanDate: s.lastCleanDate,
        approvalRequired: s.approvalRequired,
        state: s,
      });
    }
    if (isSettingsPath && req.method === 'POST') {
      const body = await readBody(req);
      const force = body.force === true || body.force === '1' || body.force === 'true';
      let mode = body.automationMode ?? body.autoMode ?? body.mode ?? body.automation ?? body.auto;
      if (mode === undefined || mode === null) {
        if (body.enabled === true || body.enabled === 'true' || body.enabled === '1' || body.on === true) mode = 'auto';
        else if (body.enabled === false || body.enabled === 'false' || body.enabled === '0' || body.on === false) mode = 'manual';
      }
      if (mode === true) mode = 'auto';
      if (mode === false) mode = 'manual';
      if (mode === undefined || mode === null || mode === '') {
        return sendJson(res, 400, { ok: false, error: 'Missing mode. Send { automationMode: "manual" | "auto" } or { enabled: true/false }.' });
      }
      try {
        const r = setAutomationMode(db, mode, { force });
        return sendJson(res, 200, { ok: true, ...r, state: getManagerState(db) });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message, state: getManagerState(db) });
      }
    }

    const decide = path.match(/^\/api\/ideas\/(\d+)\/(approve|reject)$/);
    if (decide && req.method === 'POST') {
      const id = Number(decide[1]);
      const action = decide[2];
      const idea = db.prepare('SELECT * FROM ideas WHERE id = ?').get(id);
      if (!idea) return sendJson(res, 404, { ok: false, error: 'Idea not found' });
      if (idea.status !== 'pending') return sendJson(res, 409, { ok: false, error: `Idea is already ${idea.status}` });

      const now = new Date().toISOString();
      if (action === 'approve') {
        db.prepare("UPDATE ideas SET status = 'approved', decided_at = ? WHERE id = ?").run(now, id);
        db.prepare(
          `INSERT INTO reels (idea_id, title, status, created_at, updated_at) VALUES (?, ?, 'approved', ?, ?)`
        ).run(id, idea.title, now, now);
        addLog(db, 'writer', 'success', `Script approved in dashboard: "${idea.title}". Reel moved to the Reel Creator queue.`);
      } else {
        db.prepare("UPDATE ideas SET status = 'rejected', decided_at = ? WHERE id = ?").run(now, id);
        addLog(db, 'writer', 'warn', `Script rejected in dashboard: "${idea.title}".`);
      }
      return sendJson(res, 200, { ok: true, state: getManagerState(db) });
    }

    // --- Static files (dashboard folder) ---
    if (req.method === 'GET' || req.method === 'HEAD') {
      const filePath = resolve(join(DASHBOARD_DIR, path === '/' ? 'index.html' : path));
      if (!filePath.startsWith(DASHBOARD_DIR + sep)) {
        res.writeHead(403);
        return res.end('Forbidden');
      }
      if (!existsSync(filePath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('Not found');
      }
      const type = MIME[extname(filePath)] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      return res.end(req.method === 'HEAD' ? undefined : readFileSync(filePath));
    }

    sendJson(res, 405, { ok: false, error: 'Method not allowed' });
  } catch (err) {
    console.error(err);
    sendJson(res, 500, { ok: false, error: err.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Reel Factory dashboard: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  if (HOST === '0.0.0.0' && !AUTH_ENABLED) {
    console.warn('WARNING: Server is bound to 0.0.0.0 without ADMIN_PASS or ADMIN_TOKEN. Set one before exposing publicly.');
  }
});

export { MANAGER };
