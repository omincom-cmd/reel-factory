// Daily worker: runs the 4 desks + the Manager at DAILY_RUN_TIME.
// Desk 1 (Trend Scout) is live. Desks 2-4 + report are placeholders until their phases.
import { openDb, addLog, getSetting, setSetting } from '../database/database.js';
import { runTrendScout, DESK as SCOUT } from '../desks/desk-1-trend-scout/trend-scout.js';
import { runStoryMaker, DESK as WRITER } from '../desks/desk-2-story-maker/story-maker.js';
import { runReelCreator, DESK as CREATOR } from '../desks/desk-3-reel-creator/reel-creator.js';
import { runAutoUpload, DESK as UPLOADER } from '../desks/desk-4-auto-upload/auto-upload.js';
import { runManager, DESK as MANAGER } from '../desks/manager/manager.js';
import { localDateKey } from '../shared/date.js';
import { readFileSync, writeFileSync, existsSync, mkdirSync, openSync, closeSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const STATE_PATH = join(ROOT, 'data', 'worker-state.json');
export const LOCK_PATH = join(ROOT, 'data', 'worker.lock');
const STALE_LOCK_MS = 30 * 60 * 1000;
export const CLEAN_DAYS_REQUIRED = Number(process.env.CLEAN_DAYS_REQUIRED ?? 7) || 7;
export const DEFAULT_AUTOMATION_MODE = 'manual';

try {
  if (existsSync(join(ROOT, '.env'))) process.loadEnvFile(join(ROOT, '.env'));
} catch {
  // .env is optional
}

export { localDateKey };

let pipelineRunning = false;

export function isPipelineRunning() {
  return pipelineRunning;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export function acquireRunLock(lockPath = LOCK_PATH) {
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx');
      writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      closeSync(fd);
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      // Check if an existing lock is stale (dead PID or too old).
      let stale = false;
      try {
        const info = JSON.parse(readFileSync(lockPath, 'utf8'));
        const age = Date.now() - new Date(info.startedAt || 0).getTime();
        if (!isPidAlive(Number(info.pid)) || Number.isNaN(age) || age > STALE_LOCK_MS) {
          stale = true;
        }
      } catch {
        stale = true;
      }
      if (!stale) return false;
      try { unlinkSync(lockPath); } catch { return false; }
    }
  }
  return false;
}

export function releaseRunLock(lockPath = LOCK_PATH) {
  try { unlinkSync(lockPath); } catch { /* already gone */ }
}

export function readState() {
  try {
    return existsSync(STATE_PATH) ? JSON.parse(readFileSync(STATE_PATH, 'utf8')) : {};
  } catch {
    return {};
  }
}

export function writeState(state) {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

export async function runDailyPipeline(db, trigger = 'schedule') {
  if (pipelineRunning || !acquireRunLock()) {
    addLog(db, MANAGER.key, 'warn', `Skipped duplicate daily run (${trigger}): another run is already in progress.`);
    return { ok: false, skipped: true, reason: 'A pipeline run is already in progress.' };
  }

  pipelineRunning = true;
  try {
    const nowDate = new Date();
    const today = localDateKey(nowDate);
    const now = nowDate.toISOString();
    const runStart = now;
    addLog(db, MANAGER.key, 'info', `Daily run started (${trigger}).`);

    // Desk 1: Trend Scout (live)
    try {
      await runTrendScout(db);
    } catch (err) {
      addLog(db, SCOUT.key, 'error', `Desk 1 failed: ${err.message}`);
    }

    // Desk 2: Story Maker (live; needs pending ideas before Phase 4 render)
    try {
      await runStoryMaker(db);
    } catch (err) {
      addLog(db, WRITER.key, 'error', `Desk 2 failed: ${err.message}`);
    }

    // Desk 3: Reel Creator (live)
    try {
      await runReelCreator(db);
    } catch (err) {
      addLog(db, CREATOR.key, 'error', `Desk 3 failed: ${err.message}`);
    }

    // Desk 4: Auto Upload (live; placeholder mode without Instagram keys)
    try {
      await runAutoUpload(db);
    } catch (err) {
      addLog(db, UPLOADER.key, 'error', `Desk 4 failed: ${err.message}`);
    }
    // Manager: fetch views/likes for posted reels, then send the daily report.
    try {
      await runManager(db);
    } catch (err) {
      addLog(db, MANAGER.key, 'error', `Manager failed: ${err.message}`);
    }

    addLog(db, MANAGER.key, 'success', 'Daily run finished. Check the desk logs for results.');

    // Clean week tracking: a clean run has no error logs during this run.
    let errorsThisRun = 0;
    try {
      errorsThisRun = db.prepare(
        `SELECT COUNT(*) AS n FROM logs WHERE level = 'error' AND created_at >= ?`
      ).get(runStart).n;
    } catch { errorsThisRun = 0; }
    const clean = errorsThisRun === 0;

    const state = readState();
    state.lastRunDate = today;
    state.lastRunAt = now;
    state.lastRunTrigger = trigger;
    state.lastRunClean = clean;
    state.lastRunErrors = errorsThisRun;
    if (clean) {
      if (state.lastCleanDate !== today) {
        const yDate = new Date(nowDate);
        yDate.setDate(yDate.getDate() - 1);
        const yesterday = localDateKey(yDate);
        state.cleanStreak = (state.lastCleanDate === yesterday) ? (Number(state.cleanStreak) || 0) + 1 : 1;
        state.lastCleanDate = today;
      }
    } else {
      // An error today breaks the clean streak.
      state.cleanStreak = 0;
    }
    if (state.cleanStreak === undefined || state.cleanStreak === null) state.cleanStreak = 0;
    const requiredDays = Number(process.env.CLEAN_DAYS_REQUIRED ?? CLEAN_DAYS_REQUIRED) || 7;
    state.autoReady = Number(state.cleanStreak) >= requiredDays;
    writeState(state);
    try {
      setSetting(db, 'clean_streak', String(state.cleanStreak));
      setSetting(db, 'last_clean_date', String(state.lastCleanDate || ''));
      setSetting(db, 'auto_ready', state.autoReady ? '1' : '0');
    } catch { /* ignore */ }
    return { ok: true, date: today, trigger, ranAt: now, clean, errors: errorsThisRun, cleanStreak: state.cleanStreak, autoReady: state.autoReady };
  } finally {
    pipelineRunning = false;
    releaseRunLock();
  }
}

export function startScheduler(db, timeStr = process.env.DAILY_RUN_TIME || '06:00') {
  const [hh, mm] = timeStr.split(':').map(Number);
  if (Number.isNaN(hh) || Number.isNaN(mm)) {
    console.warn(`Bad DAILY_RUN_TIME "${timeStr}", using 06:00`);
  }
  const targetHour = Number.isNaN(hh) ? 6 : hh;
  const targetMinute = Number.isNaN(mm) ? 0 : mm;

  const tick = () => {
    const now = new Date();
    const today = localDateKey(now);
    const state = readState();
    if (state.lastRunDate === today) return;
    // Full auto only: in manual mode the scheduler does not auto-run.
    const mode = getSetting(db, 'automation_mode', process.env.AUTOMATION_MODE || DEFAULT_AUTOMATION_MODE);
    if (String(mode).toLowerCase() !== 'auto') return;
    if (now.getHours() === targetHour && now.getMinutes() === targetMinute) {
      runDailyPipeline(db, 'schedule').catch((err) => {
        addLog(db, MANAGER.key, 'error', `Daily run failed: ${err.message}`);
      });
    }
  };

  const timer = setInterval(tick, 30 * 1000);
  tick();
  return () => clearInterval(timer);
}

// Standalone mode: node worker/daily-worker.js
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const db = openDb();
  console.log(`Worker started. Daily run time: ${process.env.DAILY_RUN_TIME || '06:00'}`);
  startScheduler(db);
}

export { SCOUT, WRITER, CREATOR, UPLOADER, MANAGER };
