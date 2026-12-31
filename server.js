// كأس العرب للأسئلة — خادم Node.js + Express
const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const BANK = require("./questions");

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "state.json");

// بداية البطولة: 25 ديسمبر 2026 الساعة 00:00 بتوقيت ليبيا (UTC+2). يمكن تغييرها عبر TOURNAMENT_START (ISO).
const START = Date.parse(process.env.TOURNAMENT_START || "2026-12-25T00:00:00+02:00");
const DAY = 24 * 60 * 60 * 1000;
const QUESTIONS_PER_MATCH = 5;
const QUESTION_MS = 10000;
const GRACE_MS = 1500;
const MATCHMAKING_MS = 3000;
const COOLDOWN_MS = 15000;
// حماية من البوتات: أقل زمن بشري مقبول
const MIN_ANSWER_MS = 1200; // أي إجابة أسرع من 1.2 ثانية تُرفض
const MIN_ROUND_MS = 6500; // أي جولة كاملة أسرع من 6.5 ثانية تُعتبر غير بشرية ولا تُحتسب
const HOURLY_SESSION_CAP = 20; // max new matches per session per rolling hour
const FAST_PATTERN_MS = 2500; // a round with 4+ answers under 2.5 s earns nothing
const sessionHourly = new Map();
const DAILY_MATCH_CAP = 50; // حد المباريات اليومي لكل IP حقيقي
const FAST_ERROR = "إجابة سريعة جداً، خذ وقتك في القراءة!";

const COUNTRIES = [
  ["ly", "ليبيا", "🇱🇾", "A"], ["eg", "مصر", "🇪🇬", "A"], ["tn", "تونس", "🇹🇳", "A"],
  ["dz", "الجزائر", "🇩🇿", "A"], ["ma", "المغرب", "🇲🇦", "A"], ["sd", "السودان", "🇸🇩", "A"],
  ["sa", "السعودية", "🇸🇦", "B"], ["ae", "الإمارات", "🇦🇪", "B"], ["qa", "قطر", "🇶🇦", "B"],
  ["kw", "الكويت", "🇰🇼", "B"], ["bh", "البحرين", "🇧🇭", "B"], ["om", "عُمان", "🇴🇲", "B"],
  ["iq", "العراق", "🇮🇶", "C"], ["jo", "الأردن", "🇯🇴", "C"], ["sy", "سوريا", "🇸🇾", "C"],
  ["lb", "لبنان", "🇱🇧", "C"], ["ps", "فلسطين", "🇵🇸", "C"],
  ["ye", "اليمن", "🇾🇪", "D"], ["mr", "موريتانيا", "🇲🇷", "D"], ["so", "الصومال", "🇸🇴", "D"],
  ["dj", "جيبوتي", "🇩🇯", "D"], ["km", "جزر القمر", "🇰🇲", "D"],
].map(([id, name, flag, group]) => ({ id, name, flag, group }));
const CMAP = Object.fromEntries(COUNTRIES.map((c) => [c.id, c]));
const GROUPS = ["A", "B", "C", "D"];

// ---------- persistence ----------
// الأولوية: PostgreSQL إذا كان DATABASE_URL مضبوطاً (مخطط معزول arab_quiz_cup)، وإلا ملف JSON محلي.
const DATABASE_URL = (process.env.DATABASE_URL || "").trim();
const PG_SCHEMA = "arab_quiz_cup";
let state = { log: [], rounds: [], meta: {} };
let pgPool = null;
let storageBackend = "json";

function loadFromFile() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const loaded = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
      if (Array.isArray(loaded.log)) state.log = loaded.log;
      if (Array.isArray(loaded.rounds)) state.rounds = loaded.rounds;
      if (loaded.meta && typeof loaded.meta === "object") state.meta = loaded.meta;
      if (Array.isArray(loaded.pendingRoundTelemetry)) {
        const ids = new Set(archivePending.map((r) => r.uid));
        for (const r of loaded.pendingRoundTelemetry) if (r && r.uid && !ids.has(r.uid)) { archivePending.push(r); ids.add(r.uid); }
      }
      if (Number.isInteger(loaded.lostRoundTelemetry) && loaded.lostRoundTelemetry > 0 && !archiveLost) {
        archiveLost = loaded.lostRoundTelemetry;
        archiveLostSince = Number(loaded.lostRoundTelemetrySince) || Date.now();
      }
      return true;
    }
  } catch (e) {
    console.error("state load failed:", e.message);
  }
  return false;
}
function saveToFile() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DATA_FILE + ".tmp";
    flushLocalRoundTelemetry();
    const data = archivePending.length || archiveLost
      ? { ...state, pendingRoundTelemetry: archivePending, ...(archiveLost ? { lostRoundTelemetry: archiveLost, lostRoundTelemetrySince: archiveLostSince || Date.now() } : {}) }
      : state;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) {
    console.error("state save failed:", e.message);
  }
}

async function initPostgres() {
  if (!DATABASE_URL) return false;
  const { Pool } = require("pg");
  const needsSsl = /sslmode=require/.test(DATABASE_URL) || /\.render\.com/.test(DATABASE_URL);
  pgPool = new Pool({
    connectionString: DATABASE_URL.replace(/[?&]sslmode=[^&]*/g, ""),
    ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
    max: 3,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  });
  pgPool.on("error", (e) => console.error("pg pool error:", e.message));
  await pgPool.query(`CREATE SCHEMA IF NOT EXISTS ${PG_SCHEMA}`);
  await pgPool.query(`CREATE TABLE IF NOT EXISTS ${PG_SCHEMA}.state (
    id integer PRIMARY KEY,
    log jsonb NOT NULL DEFAULT '[]'::jsonb,
    rounds jsonb NOT NULL DEFAULT '[]'::jsonb,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`);
  await pgPool.query(`ALTER TABLE ${PG_SCHEMA}.state ADD COLUMN IF NOT EXISTS meta jsonb NOT NULL DEFAULT '{}'::jsonb`);
  const r = await pgPool.query(`SELECT log, rounds, meta FROM ${PG_SCHEMA}.state WHERE id = 1`);
  if (r.rows.length) {
    if (Array.isArray(r.rows[0].log)) state.log = r.rows[0].log;
    if (Array.isArray(r.rows[0].rounds)) state.rounds = r.rows[0].rounds;
    if (r.rows[0].meta && typeof r.rows[0].meta === "object" && !Array.isArray(r.rows[0].meta)) state.meta = r.rows[0].meta;
  } else {
    // أول تشغيل: انقل أي بيانات موجودة في الملف المحلي إن وجدت
    loadFromFile();
    await pgPool.query(
      `INSERT INTO ${PG_SCHEMA}.state (id, log, rounds, meta) VALUES (1, $1::jsonb, $2::jsonb, $3::jsonb) ON CONFLICT (id) DO NOTHING`,
      [JSON.stringify(state.log), JSON.stringify(state.rounds), JSON.stringify(state.meta || {})]
    );
  }
  storageBackend = "postgres";
  console.log("storage: postgres (schema " + PG_SCHEMA + "), log=" + state.log.length + " rounds=" + state.rounds.length);
  return true;
}

let saveTimer = null;
let pgWriting = false;
let pgDirty = false;
async function writePostgres() {
  if (pgWriting) { pgDirty = true; return; }
  pgWriting = true;
  try {
    await pgPool.query(
      `INSERT INTO ${PG_SCHEMA}.state (id, log, rounds, meta, updated_at) VALUES (1, $1::jsonb, $2::jsonb, $3::jsonb, now())
       ON CONFLICT (id) DO UPDATE SET log = EXCLUDED.log, rounds = EXCLUDED.rounds, meta = EXCLUDED.meta, updated_at = now()`,
      [JSON.stringify(state.log), JSON.stringify(state.rounds), JSON.stringify(state.meta || {})]
    );
  } catch (e) {
    console.error("pg save failed:", e.message);
  } finally {
    pgWriting = false;
    if (pgDirty) { pgDirty = false; writePostgres(); }
  }
}
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    // PostgreSQL is durable storage; avoid rewriting the entire ledger locally on every save.
    if (!(RESTORE && pgPool && storageBackend === "postgres" && !v2SaveFailed)) saveToFile();
    if (RESTORE) { v2MetaDirty = true; if (pgPool && storageBackend === "postgres") writeV2(); return; }
    if (pgPool && storageBackend === "postgres") writePostgres();
  }, 500);
}
async function flushPostgres() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; saveToFile(); v2MetaDirty = true; }
  if (RESTORE) {
    if (pgPool && storageBackend === "postgres") { try { await saveV2(true); } catch (e) { console.error("pg flush failed:", e.message); } }
    return;
  }
  if (pgPool && storageBackend === "postgres") {
    try {
      await pgPool.query(
        `INSERT INTO ${PG_SCHEMA}.state (id, log, rounds, meta, updated_at) VALUES (1, $1::jsonb, $2::jsonb, $3::jsonb, now())
         ON CONFLICT (id) DO UPDATE SET log = EXCLUDED.log, rounds = EXCLUDED.rounds, meta = EXCLUDED.meta, updated_at = now()`,
        [JSON.stringify(state.log), JSON.stringify(state.rounds), JSON.stringify(state.meta || {})]
      );
    } catch (e) { console.error("pg flush failed:", e.message); }
  }
}

// ---------- restored baseline ----------
// نتائج مسترجعة من آخر لقطة محفوظة قبل انقطاع 29 ديسمبر 2026. تُطبَّق دائماً لهذه البطولة فقط،
// وتُضاف فوقها المباريات المسجلة بعد cutoff، فلا تضيع النتائج عند إعادة التشغيل.
const RESTORE = (() => {
  const f = path.join(__dirname, "restore_state.json");
  if (!fs.existsSync(f)) return null;
  const r = JSON.parse(fs.readFileSync(f, "utf8"));
  return r && r.startsAt === START && r.stats ? r : null;
})();

// تخزين خفيف بعد الاسترجاع: صف لكل مباراة (إلحاق فقط) بدل إعادة كتابة السجل كاملاً في كل حفظ،
// وهو ما كان يُسقط قاعدة البيانات المجانية. الصف القديم (state id=1) يبقى كما هو دون لمس.
const V2_LOG = PG_SCHEMA + ".match_log_v2";
const V2_STATE = PG_SCHEMA + ".state_v2";
const persisted = new Set();
let v2SaveFailed = false;
let v2MetaAt = 0;
let v2MetaDirty = false;
let v2Connecting = false;
function entryUid(e) { if (!e.u) e.u = crypto.randomBytes(9).toString("base64url"); return e.u; }
function newPool() {
  const { Pool } = require("pg");
  const needsSsl = /sslmode=require/.test(DATABASE_URL) || /\.render\.com/.test(DATABASE_URL);
  const pool = new Pool({
    connectionString: DATABASE_URL.replace(/[?&]sslmode=[^&]*/g, ""),
    ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
    max: 2, idleTimeoutMillis: 30000, connectionTimeoutMillis: 8000, query_timeout: 20000,
    application_name: TELEMETRY_WRITER,
  });
  pool.on("error", (e) => console.error("pg pool error:", e.message));
  return pool;
}
// One-time restoration of Jordan's removed semifinal points. Anti-cheat settings and recorded rounds are unchanged.
const JORDAN_RESTORE_ROWS = require("./restore_jordan_points_20261230.json");
const JORDAN_ADJ_UID = "adj_jordan_bots_20261230";

async function jordanRestoreStatus(db) {
  const ids = JORDAN_RESTORE_ROWS.map((e) => e.u);
  const r = await db.query("SELECT uid, t, day, c, pts, r, correct, ghost FROM " + V2_LOG + " WHERE uid = ANY($1::text[])", [ids.concat([JORDAN_ADJ_UID])]);
  const byId = new Map(r.rows.map((x) => [x.uid, x]));
  let exactRows = 0;
  for (const e of JORDAN_RESTORE_ROWS) {
    const x = byId.get(e.u);
    if (x && Number(x.t) === e.t && x.day === e.day && x.c === e.c && x.pts === e.pts && x.r === e.r && x.correct === (e.correct || 0) && Boolean(x.ghost) === Boolean(e.ghost)) exactRows++;
  }
  return { expectedRows: JORDAN_RESTORE_ROWS.length, presentRows: r.rows.filter((x) => x.uid !== JORDAN_ADJ_UID).length, exactRows, adjustmentPresent: byId.has(JORDAN_ADJ_UID) };
}

async function restoreJordanPoints(pool) {
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(20261230, 14280)");
    const adj = await client.query("SELECT uid, t, day, c, pts, r FROM " + V2_LOG + " WHERE uid = $1 FOR UPDATE", [JORDAN_ADJ_UID]);
    const meta = await client.query("SELECT meta->'migrations'->'cleanup_jordan_bots_20261230' AS cleanup FROM " + V2_STATE + " WHERE id = 1");
    if (!adj.rows.length && !(meta.rows[0] && meta.rows[0].cleanup)) {
      await client.query("COMMIT");
      return false;
    }
    if (adj.rows.length) {
      const a = adj.rows[0];
      if (Number(a.t) !== 1798615114714 || a.day !== 6 || a.c !== "jo" || a.pts !== -12560 || a.r !== "adjust") throw new Error("unexpected Jordan adjustment; restoration aborted");
    }
    const before = await jordanRestoreStatus(client);
    if (before.presentRows !== before.exactRows) throw new Error("conflicting Jordan log entries; restoration aborted");
    let inserted = 0, deleted = 0;
    if (before.exactRows !== before.expectedRows || adj.rows.length) {
      const b = JORDAN_RESTORE_ROWS;
      const ins = await client.query(
        "INSERT INTO " + V2_LOG + " (uid, t, day, c, pts, r, correct, ghost) SELECT * FROM unnest($1::text[], $2::bigint[], $3::int[], $4::text[], $5::int[], $6::text[], $7::int[], $8::bool[]) ON CONFLICT (uid) DO NOTHING",
        [b.map((e) => e.u), b.map((e) => e.t), b.map((e) => e.day), b.map((e) => e.c), b.map((e) => e.pts), b.map((e) => e.r), b.map((e) => e.correct || 0), b.map((e) => Boolean(e.ghost))]
      );
      inserted = ins.rowCount;
      const del = await client.query("DELETE FROM " + V2_LOG + " WHERE uid = $1 AND c = 'jo' AND day = 6 AND r = 'adjust' AND pts = -12560", [JORDAN_ADJ_UID]);
      deleted = del.rowCount;
    }
    const after = await jordanRestoreStatus(client);
    if (after.exactRows !== after.expectedRows || after.adjustmentPresent) throw new Error("Jordan restoration verification failed");
    await client.query("COMMIT");
    console.log("RESTORE_JORDAN_POINTS " + JSON.stringify({ inserted, deleted, ...after }));
    return true;
  } catch (e) {
    if (client) { try { await client.query("ROLLBACK"); } catch (_) {} }
    console.error("RESTORE_JORDAN_POINTS failed:", e.message);
    return false;
  } finally {
    if (client) client.release();
  }
}


// ---------- long-term round telemetry ----------
// Append-only archive. state_v2.meta.telemetry remains the recent 1,000-round window.
const ROUND_TELEMETRY = PG_SCHEMA + ".round_telemetry_v1";
const TELEMETRY_WRITER = "arab-quiz-cup-telemetry-v1";
const LOCAL_TELEMETRY_FILE = path.join(DATA_DIR, "round_telemetry_v1.jsonl");
let archivePending = [];
let archiveReady = false;
let archiveWritePromise = null;
let archiveLastError = null;
let archiveLost = 0;
let archiveLostSince = 0;
let archiveStatusCache = null;
let archiveStatusAt = 0;

function queueRoundTelemetry(e, p, day) {
  const row = { uid: e.tid, t: e.t, data: [
    e.ip || null, p.ip ? ipBlockDigest(p.ip) : null, e.sid, e.country || null, e.nickname || null,
    0, e.result, e.correct, e.perQ, e.rejectedFast, (e.flagged ? 1 : 0) | (p.voided ? 2 : 0), null, day, 0
  ] };
  if (archivePending.length >= 100000) {
    archiveLost++;
    if (!archiveLostSince) archiveLostSince = Date.now();
    archiveLastError = "pending queue full";
    return null;
  }
  archivePending.push(row);
  return row;
}

function decodeRoundTelemetry(r) {
  const d = typeof r.data === "string" ? JSON.parse(r.data) : r.data;
  return {
    tid: r.uid, t: Number(r.t), ip: d[0] || null, ipBlockSha: d[1] || null, sid: d[2], country: d[3], nickname: d[4],
    pts: d[5], result: d[6], correct: d[7], perQ: d[8] || [], rejectedFast: d[9] || 0,
    flagged: Boolean(d[10] & 1), voided: Boolean(d[10] & 2), ledgerUid: d[11] || null,
    day: d[12], recovered: Boolean(d[13]),
    ...(d[14] ? { ghost: d[14] } : {}),
  };
}

async function initRoundTelemetry(pool) {
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(20261231, 16220)");
    const s = PG_SCHEMA;
    const exists = await client.query(
      "SELECT to_regclass($1) AS name, EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'capture_round_telemetry_v1' AND tgrelid = to_regclass($2)) AS trigger",
      [ROUND_TELEMETRY, V2_STATE]);
    if (!exists.rows[0].name || !exists.rows[0].trigger) {
      // Serialize installation with writes from the previous deployment.
      await client.query("LOCK TABLE " + V2_STATE + " IN SHARE ROW EXCLUSIVE MODE");
      await client.query("CREATE TABLE IF NOT EXISTS " + ROUND_TELEMETRY + " (uid text PRIMARY KEY, t bigint NOT NULL, data jsonb NOT NULL)");
      await client.query("CREATE INDEX IF NOT EXISTS round_telemetry_v1_t_idx ON " + ROUND_TELEMETRY + " (t)");
      await client.query("CREATE TABLE IF NOT EXISTS " + s + ".round_telemetry_gaps_v1 (uid text PRIMARY KEY, t bigint NOT NULL, reason text NOT NULL)");
      const end = START + 7 * DAY;
      await client.query(
        "CREATE OR REPLACE FUNCTION " + s + ".archive_meta_telemetry_v1(items jsonb) RETURNS void LANGUAGE plpgsql AS $fn$ " +
        "BEGIN " +
        "IF items IS NULL OR jsonb_typeof(items) <> 'array' THEN RETURN; END IF; " +
        "INSERT INTO " + s + ".round_telemetry_v1 (uid, t, data) " +
        "SELECT COALESCE(NULLIF(e->>'tid', ''), 'L' || md5(e::text) || CASE WHEN n > 1 THEN '-' || n::text ELSE '' END), " +
        "(e->>'t')::bigint, jsonb_build_array(" +
        "e->'ip', NULL::text, e->'sid', e->'country', e->'nickname', " +
        "CASE WHEN COALESCE((e->>'flagged')::boolean, false) OR e->>'result' = 'void' THEN 0 " +
        "WHEN (e->>'t')::bigint >= " + end + " THEN 0 " +
        "WHEN e->>'result' = 'win' THEN 10 WHEN e->>'result' = 'draw' THEN 3 WHEN e->>'result' = 'loss' THEN 0 ELSE NULL END, " +
        "e->'result', COALESCE((e->>'correct')::integer, 0), COALESCE(e->'perQ', '[]'::jsonb), COALESCE((e->>'rejectedFast')::integer, 0), " +
        "CASE WHEN COALESCE((e->>'flagged')::boolean, false) OR e->>'result' = 'void' THEN 3 ELSE 0 END, NULL::text, " +
        "LEAST(8, GREATEST(1, FLOOR(((e->>'t')::bigint - " + START + ")::numeric / " + DAY + ")::integer + 1)), 1) " +
        "FROM (SELECT value AS e, row_number() OVER (PARTITION BY value ORDER BY ordinality) AS n " +
        "FROM jsonb_array_elements(items) WITH ORDINALITY " +
        "WHERE jsonb_typeof(value) = 'object' AND (value->>'t') ~ '^[0-9]+$') q " +
        "ON CONFLICT (uid) DO NOTHING; END $fn$");
      await client.query(
        "CREATE OR REPLACE FUNCTION " + s + ".capture_round_telemetry_v1() RETURNS trigger LANGUAGE plpgsql AS $fn$ " +
        "BEGIN " +
        "IF NEW.id = 1 AND COALESCE(current_setting('application_name', true), '') <> '" + TELEMETRY_WRITER + "' THEN " +
        "BEGIN " +
        "IF TG_OP = 'INSERT' THEN PERFORM " + s + ".archive_meta_telemetry_v1(NEW.meta->'telemetry'); " +
        "ELSIF (OLD.meta->'telemetry') IS DISTINCT FROM (NEW.meta->'telemetry') THEN " +
        "PERFORM " + s + ".archive_meta_telemetry_v1(OLD.meta->'telemetry'); " +
        "PERFORM " + s + ".archive_meta_telemetry_v1(NEW.meta->'telemetry'); END IF; " +
        "EXCEPTION WHEN OTHERS THEN " +
        "RAISE WARNING 'round telemetry capture failed: %', SQLERRM; " +
        "BEGIN INSERT INTO " + s + ".round_telemetry_gaps_v1(uid,t,reason) VALUES " +
        "(md5(clock_timestamp()::text || random()::text), (EXTRACT(EPOCH FROM clock_timestamp())*1000)::bigint, 'legacy capture failed'); " +
        "EXCEPTION WHEN OTHERS THEN NULL; END; " +
        "END; END IF; RETURN NULL; END $fn$");
      await client.query("DROP TRIGGER IF EXISTS capture_round_telemetry_v1 ON " + V2_STATE);
      await client.query("CREATE TRIGGER capture_round_telemetry_v1 AFTER INSERT OR UPDATE ON " + V2_STATE +
        " FOR EACH ROW EXECUTE PROCEDURE " + s + ".capture_round_telemetry_v1()");
    }
    await client.query("SELECT " + s + ".archive_meta_telemetry_v1(meta->'telemetry') FROM " + V2_STATE + " WHERE id = 1");
    await client.query("COMMIT");
    archiveReady = true;
  } catch (e) {
    if (client) { try { await client.query("ROLLBACK"); } catch (_) {} }
    archiveReady = false;
    archiveLastError = "archive initialization failed";
    console.error("round telemetry init failed:", e.message);
  } finally {
    if (client) client.release();
  }
}

function removeArchivePending(rows) {
  const done = new Set(rows);
  archivePending = archivePending.filter((r) => !done.has(r));
}
function flushLocalRoundTelemetry() {
  if (DATABASE_URL || !archivePending.length) return;
  try {
    const rows = archivePending.slice();
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(LOCAL_TELEMETRY_FILE, rows.map((r) => JSON.stringify(r) + String.fromCharCode(10)).join(""));
    removeArchivePending(rows);
  } catch (e) {
    archiveLastError = "local archive write failed";
    console.error("round telemetry local save failed:", e.message);
  }
}

async function flushRoundTelemetry() {
  while (archiveWritePromise) {
    const running = archiveWritePromise;
    await running;
    if (archiveWritePromise === running) archiveWritePromise = null;
  }
  if (!archivePending.length && !archiveLost && archiveReady) return;
  archiveWritePromise = (async () => {
    try {
      if (!pgPool || storageBackend !== "postgres") return;
      if (!archiveReady) await initRoundTelemetry(pgPool);
      if (!archiveReady) return;
      while (archivePending.length) {
        const b = archivePending.slice(0, 1000);
        await pgPool.query(
          "INSERT INTO " + ROUND_TELEMETRY + " (uid, t, data) SELECT * FROM unnest($1::text[], $2::bigint[], $3::jsonb[]) " +
          "ON CONFLICT (uid) DO UPDATE SET data = EXCLUDED.data WHERE " + ROUND_TELEMETRY + ".data->>13 = '1'",
          [b.map((r) => r.uid), b.map((r) => r.t), b.map((r) => JSON.stringify(r.data))]);
        removeArchivePending(b);
      }
      if (archiveLost) {
        const lost = archiveLost;
        await pgPool.query("INSERT INTO " + PG_SCHEMA + ".round_telemetry_gaps_v1(uid,t,reason) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
          [crypto.randomBytes(12).toString("base64url"), archiveLostSince || Date.now(), "pending queue lost " + lost + " rounds"]);
        archiveLost -= lost;
        if (!archiveLost) archiveLostSince = 0;
      }
      archiveLastError = null;
    } catch (e) {
      archiveLastError = "archive write failed";
      console.error("round telemetry save failed:", e.message);
      saveToFile();
    }
  })();
  const current = archiveWritePromise;
  try { await current; }
  finally { if (archiveWritePromise === current) archiveWritePromise = null; }
}
function mergeRetainedTelemetry(archived, recent) {
  const out = archived.slice();
  const ids = new Set(archived.map((e) => e.tid).filter(Boolean));
  const key = (e) => JSON.stringify([e.t, e.ip || null, e.sid == null ? "" : String(e.sid), e.country || null,
    e.nickname || null, e.result || null, e.correct || 0, e.perQ || [], e.rejectedFast || 0, Boolean(e.flagged || e.result === "void")]);
  const counts = new Map();
  for (const e of archived) { const k = key(e); counts.set(k, (counts.get(k) || 0) + 1); }
  const seen = new Map();
  for (const e of Array.isArray(recent) ? recent : []) {
    if (!e) continue;
    if (e.tid) {
      if (!ids.has(e.tid)) { out.push(e); ids.add(e.tid); }
      continue;
    }
    const k = key(e), n = (seen.get(k) || 0) + 1;
    seen.set(k, n);
    if (n > (counts.get(k) || 0)) out.push(e);
  }
  return out.sort((a, b) => a.t - b.t);
}

async function loadRetainedTelemetry(db, from = 0, to = null) {
  const available = await db.query("SELECT to_regclass($1) AS archive", [ROUND_TELEMETRY]);
  if (!available.rows[0] || !available.rows[0].archive) return [];
  const gaps = await db.query("SELECT uid FROM " + PG_SCHEMA + ".round_telemetry_gaps_v1 WHERE t >= $1 LIMIT 1", [from]);
  if (gaps.rows.length || archiveLost) throw new Error("retained telemetry has a recorded gap");
  const upper = to === null ? "9223372036854775807" : to + 2;
  const r = await db.query(
    "(SELECT uid, t, data FROM " + ROUND_TELEMETRY + " WHERE t < $1 ORDER BY t DESC LIMIT 1) UNION ALL " +
    "(SELECT uid, t, data FROM " + ROUND_TELEMETRY + " WHERE t >= $1 AND t <= $2) ORDER BY t, uid",
    [from, upper]);
  return r.rows.map(decodeRoundTelemetry);
}

async function cleanupTelemetrySources(client, meta, from, to) {
  await client.query("SAVEPOINT retained_telemetry_read");
  try {
    const archived = await loadRetainedTelemetry(client, from, to);
    await client.query("RELEASE SAVEPOINT retained_telemetry_read");
    if (!archived.length) return [];
    const recent = (Array.isArray(meta && meta.telemetry) ? meta.telemetry : []).filter((e) => e && e.t >= from - 2 && e.t <= to + 2);
    return [{ source: "retained round telemetry", telemetry: mergeRetainedTelemetry(archived, recent) }];
  } catch (e) {
    await client.query("ROLLBACK TO SAVEPOINT retained_telemetry_read");
    await client.query("RELEASE SAVEPOINT retained_telemetry_read");
    console.error("round telemetry read failed:", e.message);
    return [];
  }
}

function readLocalRoundTelemetry() {
  const rows = [];
  if (fs.existsSync(LOCAL_TELEMETRY_FILE)) {
    for (const line of fs.readFileSync(LOCAL_TELEMETRY_FILE, "utf8").split("\n")) {
      if (line.trim()) rows.push(decodeRoundTelemetry(JSON.parse(line)));
    }
  }
  for (const r of archivePending) rows.push(decodeRoundTelemetry(r));
  return rows;
}

function indexTelemetryTime(telemetry) {
  const index = new Map();
  for (const e of telemetry) {
    if (!e || e.flagged || e.result === "void") continue;
    const k = e.country + ":" + e.t;
    if (!index.has(k)) index.set(k, []);
    index.get(k).push(e);
  }
  return (e, country) => {
    let out = [];
    for (let d = 0; d <= 2; d++) {
      const a = index.get(country + ":" + (e.t - d));
      if (a) out = out.concat(a);
    }
    return out;
  };
}

// Read-only planner for future guarded deductions.
// target: { key, country, from, to, ip } or use ipBlockSha / sid instead of ip.
// The returned status "applied" means an exact plan is available; nothing is written.
async function planFutureRetainedDeduction(client, target, now = Date.now()) {
  const base = { at: now, status: "skipped", removedPoints: 0, removedRounds: 0, entries: [], adjustment: null, source: "retained round telemetry" };
  const skip = (reason) => ({ ...base, reason });
  if (!target || !target.key || !CMAP[target.country] || !Number.isFinite(target.from) || !Number.isFinite(target.to) || target.from >= target.to)
    return skip("invalid deduction target");
  const selectors = ["ip", "ipBlockSha", "sid"].filter((k) => typeof target[k] === "string" && target[k].length > 0);
  if (selectors.length !== 1) return skip("provide exactly one player identifier");
  const uid = "adj_" + target.key;
  class Stop extends Error {}
  const stop = (reason) => { throw new Stop(reason); };
  await client.query("SAVEPOINT future_telemetry_plan");
  try {
    const previous = new Set();
    const checkRecord = (key, rec) => {
      if (key === target.key) stop("deduction already recorded");
      if (rec && rec.status === "applied" && Array.isArray(rec.entries))
        for (const e of rec.entries) if (e && e.u) previous.add(e.u);
    };
    const existing = await client.query("SELECT to_regclass($1) AS name", [OMAN_CLEANUP_AUDIT]);
    if (existing.rows[0] && existing.rows[0].name) {
      const audit = await client.query("SELECT id, record FROM " + OMAN_CLEANUP_AUDIT);
      for (const row of audit.rows) checkRecord(row.id, row.record);
    }
    const adjustment = await client.query("SELECT uid FROM " + V2_LOG + " WHERE uid = $1", [uid]);
    if (adjustment.rows.length) stop("adjustment already exists");
    const archived = await loadRetainedTelemetry(client, target.from, target.to);
    const sr = await client.query("SELECT meta->'telemetry' AS telemetry, meta->'migrations' AS migrations FROM " + V2_STATE + " WHERE id = 1");
    const migrations = sr.rows[0] && sr.rows[0].migrations || {};
    for (const [key, rec] of Object.entries(migrations)) checkRecord(key, rec);
    const recent = (sr.rows[0] && Array.isArray(sr.rows[0].telemetry) ? sr.rows[0].telemetry : [])
      .filter((e) => e && e.t >= target.from && e.t <= target.to);
    const telemetry = mergeRetainedTelemetry(archived, recent);
    if (!telemetry.length || telemetry[0].t > target.from) stop("telemetry for the start of this session is no longer retained");

    const selector = selectors[0];
    const relatedIps = new Set();
    if (selector === "ipBlockSha")
      for (const e of telemetry) if (e && e.ipBlockSha === target.ipBlockSha && e.ip) relatedIps.add(e.ip);
    const mine = [];
    for (const e of telemetry) {
      if (!e || e.country !== target.country || e.t < target.from || e.t >= target.to) continue;
      if (e[selector] === target[selector]) { mine.push(e); continue; }
      if (selector === "ipBlockSha" && !e.ipBlockSha && (relatedIps.has(e.ip) || !e.ip))
        stop("some older rounds lack the IP block digest; use the hashed IP");
    }
    if (!mine.length) stop("no matching retained rounds");
    if (selector === "sid" && new Set(mine.map((e) => e.ip)).size > 1) stop("shortened session id matches more than one IP");

    const lr = await client.query("SELECT uid AS u, t, day, c, pts, r, correct, ghost FROM " + V2_LOG +
      " WHERE c = $1 AND t >= $2 AND t < $3 ORDER BY seq", [target.country, target.from, target.to + 3]);
    const log = lr.rows.map((e) => ({ ...e, t: Number(e.t) }));
    const byUid = new Map(log.map((e) => [e.u, e]));
    const byTime = new Map();
    for (const e of log) {
      if (!byTime.has(e.t)) byTime.set(e.t, []);
      byTime.get(e.t).push(e);
    }
    const owners = indexTelemetryTime(telemetry);
    const used = new Set(), entries = [];
    let voidedRounds = 0;
    const points = (r) => r === "win" ? 10 : r === "draw" ? 3 : r === "loss" ? 0 : null;
    for (const t of mine) {
      if (t.flagged || t.voided || t.result === "void") { voidedRounds++; continue; }
      if (points(t.result) === null) stop("unknown round result");
      if (t.day > 7 && t.pts === 0) continue;
      const matches = (e, o) => e && o && e.c === target.country && !e.ghost && o.country === target.country &&
        e.r === o.result && (e.correct || 0) === (o.correct || 0) && e.pts === points(o.result) &&
        e.t >= o.t && e.t <= o.t + 2 && (!o.day || e.day === o.day);
      let found;
      if (t.ledgerUid) found = [byUid.get(t.ledgerUid)].filter(Boolean);
      else {
        found = [];
        for (let d = 0; d <= 2; d++) for (const e of byTime.get(t.t + d) || []) if (matches(e, t)) found.push(e);
      }
      if (found.length !== 1 || !matches(found[0], t) || (t.pts !== undefined && t.pts !== null && t.pts !== found[0].pts))
        stop("missing or ambiguous ledger entry");
      const e = found[0];
      if (!e.u || used.has(e.u)) stop("ledger entry is not unique");
      if (previous.has(e.u)) stop("ledger entry was included in an earlier cleanup");
      const possible = owners(e, target.country).filter((o) => matches(e, o));
      if (t.ledgerUid) {
        if (possible.some((o) => o !== t && (!o.ledgerUid || o.ledgerUid === t.ledgerUid))) stop("ledger entry matches more than one telemetry record");
      } else if (possible.length !== 1) stop("ledger entry matches more than one telemetry record");
      used.add(e.u);
      entries.push({ u: e.u, t: e.t, day: e.day, c: e.c, pts: e.pts, r: e.r, correct: e.correct || 0 });
    }
    if (new Set(entries.map((e) => e.day)).size > 1) stop("deduction spans multiple tournament days");
    const total = entries.reduce((a, e) => a + e.pts, 0);
    await client.query("RELEASE SAVEPOINT future_telemetry_plan");
    return { ...base, status: "applied", reason: null, removedPoints: total, removedRounds: entries.length,
      scoringRounds: entries.filter((e) => e.pts > 0).length, voidedRounds, entries,
      adjustment: total > 0 ? { t: now, day: entries[0].day, c: target.country, pts: -total, r: "adjust", correct: 0, u: uid } : null };
  } catch (e) {
    await client.query("ROLLBACK TO SAVEPOINT future_telemetry_plan");
    await client.query("RELEASE SAVEPOINT future_telemetry_plan");
    return skip(e instanceof Stop ? e.message : "retained telemetry unavailable or incomplete");
  }
}

async function roundTelemetryStatus() {
  try {
    if (!RESTORE) return null;
    if (!pgPool || storageBackend !== "postgres") return null;
    if (!archiveReady) return { ok: false, table: ROUND_TELEMETRY, pending: archivePending.length, error: archiveLastError || "not initialized" };
    if (!archiveStatusCache || Date.now() - archiveStatusAt > 15000) {
      const r = await pgPool.query("SELECT (SELECT count(*)::int FROM " + ROUND_TELEMETRY + ") AS rounds, " +
        "(SELECT min(t) FROM " + ROUND_TELEMETRY + ") AS first, (SELECT max(t) FROM " + ROUND_TELEMETRY + ") AS last, " +
        "pg_total_relation_size($1::regclass)::bigint AS bytes", [ROUND_TELEMETRY]);
      const x = r.rows[0];
      archiveStatusCache = { table: ROUND_TELEMETRY, rounds: x.rounds, first: x.first === null ? null : Number(x.first),
        last: x.last === null ? null : Number(x.last), bytes: Number(x.bytes), retention: "all rounds; no automatic pruning" };
      archiveStatusAt = Date.now();
    }
    return { ok: !archiveLastError, ...archiveStatusCache, pending: archivePending.length, ...(archiveLastError ? { error: archiveLastError } : {}) };
  } catch (e) {
    return { ok: false, table: ROUND_TELEMETRY, pending: archivePending.length, error: "query failed" };
  }
}

// ---------- 2026-12-31: one-time removal of points from one Oman cheater ----------
const OMAN_CLEANUP_KEY = "cleanup_oman_cheater_20261231";
const OMAN_CLEANUP_UID = "adj_" + OMAN_CLEANUP_KEY;
const OMAN_CLEANUP_AUDIT = PG_SCHEMA + ".oman_cleanup_20261231";
const OMAN_CLEANUP_FROM = Date.parse("2026-12-31T13:53:00+02:00");
const OMAN_CLEANUP_END = Date.parse("2027-01-01T00:00:00+02:00");
// Completion windows observed in Render request logs, used only to verify that
// the server retained telemetry for every completed round.
const OMAN_CLEANUP_WINDOWS = [[1798718063124,1798718063149],[1798718110967,1798718111793],[1798718148547,1798718148572],[1798718212526,1798718212551],[1798718229519,1798718229544],[1798718263644,1798718263669],[1798718287284,1798718287309],[1798718310385,1798718310410],[1798718341902,1798718342679],[1798718372851,1798718373640],[1798718397446,1798718398231],[1798718419503,1798718420280],[1798718544595,1798718544620],[1798718564921,1798718564946],[1798718602405,1798718603187],[1798718623747,1798718623772],[1798718639470,1798718639495],[1798718655856,1798718655881],[1798719184837,1798719184862],[1798719206955,1798719206980],[1798719220955,1798719220980],[1798719245594,1798719246372],[1798719278005,1798719278778],[1798719313556,1798719314359],[1798719340083,1798719340893]];

function planOmanCleanup(log, meta, now = Date.now()) {
  const telemetry = Array.isArray(meta && meta.telemetry) ? meta.telemetry : [];
  // Find the single stored IP hash present for Oman in every completed round
  // observed for this player, without publishing the player's IP address.
  const window0 = OMAN_CLEANUP_WINDOWS[0];
  const candidateIps = new Set(telemetry.filter((e) => e && e.ip && e.country === "om" &&
    e.t >= window0[0] && e.t <= window0[1]).map((e) => e.ip));
  const matchingIps = [...candidateIps].filter((h) => OMAN_CLEANUP_WINDOWS.every(([from, to]) =>
    telemetry.filter((e) => e && e.ip === h && e.country === "om" && e.t >= from && e.t <= to).length === 1));
  const ip = matchingIps.length === 1 ? matchingIps[0] : null;
  const mine = telemetry.filter((e) => e && e.ip === ip && e.t >= OMAN_CLEANUP_FROM && e.t < OMAN_CLEANUP_END && e.country === "om");
  const base = { at: now, status: "skipped", removedPoints: 0, removedRounds: 0, scoringRounds: 0, voidedRounds: 0, entries: [], adjustment: null,
    telemetryFirst: telemetry.length ? telemetry[0].t : null, retainedTargetRounds: mine.length };
  const skip = (reason) => ({ ...base, reason });
  if (START !== Date.parse("2026-12-25T00:00:00+02:00")) return skip("different tournament");
  if (!telemetry.length || telemetry[0].t > OMAN_CLEANUP_FROM) return skip("telemetry for the start of this session is no longer retained");
  if (!ip) return skip("could not uniquely identify the player's stored IP hash");
  for (const [from, to] of OMAN_CLEANUP_WINDOWS) {
    const found = mine.filter((e) => e.t >= from && e.t <= to);
    if (found.length !== 1) return skip("could not uniquely match every completed round reported in the request logs");
  }
  const points = (r) => r === "win" ? 10 : r === "draw" ? 3 : r === "loss" ? 0 : null;
  const matches = (e, t) => e && e.day === 7 && e.c === t.country && !e.ghost && e.r === t.result &&
    (e.correct || 0) === (t.correct || 0) && e.pts === points(t.result) && e.t >= t.t && e.t <= t.t + 2;

  // The same synchronous finalization writes telemetry and then the ledger row,
  // normally in the same millisecond and occasionally 1 ms later.
  const candidates = [];
  const byTime = new Map();
  for (const e of log) {
    if (!e || e.day !== 7 || e.c !== "om" || e.ghost || e.r === "adjust") continue;
    if (!byTime.has(e.t)) byTime.set(e.t, []);
    byTime.get(e.t).push(e);
  }
  const find = (t) => {
    const out = [];
    for (let d = 0; d <= 2; d++) for (const e of byTime.get(t.t + d) || []) if (matches(e, t)) out.push(e);
    return out;
  };
  const used = new Set();
  let voided = 0;
  const ownersAt = indexTelemetryTime(telemetry);
  for (const t of mine) {
    if (t.flagged || t.result === "void") { voided++; continue; }
    if (points(t.result) === null) return skip("unknown round result");
    const found = find(t);
    if (found.length !== 1) return skip("missing or ambiguous ledger entry");
    const e = found[0];
    if (!e.u || used.has(e.u)) return skip("ledger entry is not unique");
    const owners = ownersAt(e, "om").filter((o) => matches(e, o));
    if (owners.length !== 1) return skip("ledger entry matches more than one telemetry record");
    used.add(e.u);
    candidates.push({ u: e.u, t: e.t, day: e.day, c: e.c, pts: e.pts, r: e.r, correct: e.correct || 0 });
  }
  const total = candidates.reduce((a, e) => a + e.pts, 0);
  const adjustment = total > 0 ? { t: now, day: 7, c: "om", pts: -total, r: "adjust", correct: 0, u: OMAN_CLEANUP_UID } : null;
  return { ...base, status: "applied", reason: null, removedPoints: total, removedRounds: candidates.length,
    scoringRounds: candidates.filter((e) => e.pts > 0).length, voidedRounds: voided, entries: candidates, adjustment };
}
function omanCleanupSummary(m) {
  if (!m) return null;
  return { at: m.at, status: m.status, reason: m.reason || null, removedPoints: m.removedPoints, removedRounds: m.removedRounds,
    scoringRounds: m.scoringRounds, voidedRounds: m.voidedRounds, retainedTargetRounds: m.retainedTargetRounds,
    telemetryFirst: m.telemetryFirst, adjustmentUid: m.adjustment ? m.adjustment.u : null };
}
async function omanCleanupPostgres(pool) {
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(20261231, 14170)");
    // Separate audit table survives metadata writes by the previous instance during deployment.
    await client.query("CREATE TABLE IF NOT EXISTS " + OMAN_CLEANUP_AUDIT + " (id text PRIMARY KEY, record jsonb NOT NULL)");
    const existing = await client.query("SELECT record FROM " + OMAN_CLEANUP_AUDIT + " WHERE id = $1", [OMAN_CLEANUP_KEY]);
    const sr = await client.query("SELECT meta FROM " + V2_STATE + " WHERE id = 1 FOR UPDATE");
    const meta = sr.rows[0] && sr.rows[0].meta ? sr.rows[0].meta : {};
    let record = existing.rows[0] ? existing.rows[0].record : (meta.migrations && meta.migrations[OMAN_CLEANUP_KEY]);
    if (!record) {
      const adj = await client.query("SELECT uid, t, day, c, pts, r, correct FROM " + V2_LOG + " WHERE uid = $1", [OMAN_CLEANUP_UID]);
      if (adj.rows.length) {
        const a = adj.rows[0];
        throw new Error("adjustment exists without audit record; leaving it unchanged");
      }
      if (!sr.rows[0]) throw new Error("state row missing");
      const lr = await client.query("SELECT uid AS u, t, day, c, pts, r, correct, ghost FROM " + V2_LOG + " WHERE day = 7 AND c = 'om' AND t >= $1 AND t < $2 ORDER BY seq", [OMAN_CLEANUP_FROM, OMAN_CLEANUP_END]);
      const log = lr.rows.map((e) => ({ ...e, t: Number(e.t) }));
      record = planOmanCleanup(log, meta);
      if (record.status !== "applied") {
        for (const alt of await cleanupTelemetrySources(client, meta, OMAN_CLEANUP_FROM, OMAN_CLEANUP_END)) {
          const candidate = planOmanCleanup(log, { telemetry: alt.telemetry });
          if (candidate.status === "applied") { record = { ...candidate, source: alt.source }; break; }
        }
      }
      if (record.adjustment) {
        const a = record.adjustment;
        await client.query("INSERT INTO " + V2_LOG + " (uid, t, day, c, pts, r, correct, ghost) VALUES ($1,$2,$3,$4,$5,$6,$7,false)", [a.u, a.t, a.day, a.c, a.pts, a.r, a.correct]);
      }
    }
    await client.query("INSERT INTO " + OMAN_CLEANUP_AUDIT + " (id, record) VALUES ($1, $2::jsonb) ON CONFLICT (id) DO NOTHING", [OMAN_CLEANUP_KEY, JSON.stringify(record)]);
    if (sr.rows[0] && !(meta.migrations && meta.migrations[OMAN_CLEANUP_KEY])) {
      await client.query("UPDATE " + V2_STATE + " SET meta = jsonb_set(COALESCE(meta, '{}'::jsonb), '{migrations}', COALESCE(meta->'migrations', '{}'::jsonb) || jsonb_build_object($1::text, $2::jsonb), true) WHERE id = 1",
        [OMAN_CLEANUP_KEY, JSON.stringify(record)]);
    }
    await client.query("COMMIT");
    console.log("OMAN_CLEANUP_20261231 " + JSON.stringify(omanCleanupSummary(record)));
    return record;
  } catch (e) {
    if (client) { try { await client.query("ROLLBACK"); } catch (_) {} }
    console.error("OMAN_CLEANUP_20261231 failed:", e.message);
    return null;
  } finally {
    if (client) client.release();
  }
}

// ---------- 2026-12-31: one-time removal of points from three Syria cheaters ----------
// Reuses the existing cleanup audit table with separate keys, preserving the earlier Oman record.
// Each adjustment can be reversed by deleting the ledger row whose uid is the recorded adjustment uid.
const SYRIA_CLEANUP_END = Date.parse("2027-01-01T00:00:00+02:00");
const SYRIA_CLEANUP_TARGETS = [{"id":"syria1","from":1798724220000,"windows":[[1798724276016,1798724276041],[1798724316391,1798724316415]],"intervals":[[1798724294916,1798724300197],[1798724329632,1798724338911],[1798724352333,1798724360796],[1798724373455,1798724382668],[1798724397211,1798724403408],[1798724416685,1798724425132],[1798724437412,1798724454063],[1798724469219,1798724477935],[1798724492834,1798724499684],[1798724550464,1798724572623],[1798724588293,1798724610183],[1798724629317,1798724649471]]},{"id":"syria2","from":1798724370000,"windows":[[1798724388980,1798724389005],[1798724410037,1798724410061],[1798724427416,1798724427492],[1798724443640,1798724443664],[1798724458592,1798724458617],[1798724477763,1798724477788],[1798724507894,1798724507919],[1798724523720,1798724523751],[1798724558885,1798724558910]],"intervals":[[1798724538717,1798724547878],[1798724574469,1798724586410],[1798724598172,1798724606815],[1798724618982,1798724627695],[1798724638093,1798724700005]]},{"id":"syria3","from":1798719600000,"windows":[[1798719618980,1798719619005],[1798719653994,1798719654018],[1798719658064,1798719658088],[1798719677412,1798719677437],[1798719708337,1798719708362],[1798719709654,1798719709678],[1798719847589,1798719847615],[1798719855454,1798719855479],[1798719912341,1798719912366],[1798719944468,1798719944493],[1798719962832,1798719962893],[1798719992799,1798719992890],[1798720042363,1798720042388],[1798720103419,1798720103446],[1798720119018,1798720119043],[1798720152849,1798720152874],[1798720169692,1798720169717],[1798720206643,1798720206668],[1798720225785,1798720225810],[1798720336326,1798720336351],[1798720349958,1798720349983],[1798720363781,1798720363806],[1798720382676,1798720382701],[1798720417460,1798720417485],[1798720479429,1798720479454],[1798720631172,1798720631197],[1798720652067,1798720652091],[1798720678276,1798720678301],[1798720697524,1798720697601]],"intervals":[]}].map((t) => {
  const key = "cleanup_" + t.id + "_cheater_20261231";
  return { ...t, key, uid: "adj_" + key };
});
const SYRIA_CLEANUP_FROM = Math.min(...SYRIA_CLEANUP_TARGETS.map((t) => t.from));

function syriaIdentify(telemetry, target) {
  const first = target.windows[0];
  const ids = new Set(telemetry.filter((e) => e && e.ip && e.country === "sy" &&
    e.t >= first[0] && e.t <= first[1]).map((e) => e.ip));
  return [...ids].filter((h) =>
    target.windows.every(([from, to]) => telemetry.filter((e) =>
      e && e.ip === h && e.country === "sy" && e.t >= from && e.t <= to).length === 1) &&
    target.intervals.every(([from, to]) => telemetry.filter((e) =>
      e && e.ip === h && e.country === "sy" && e.t >= from && e.t <= to).length === 1));
}

function planSyriaCleanup(log, meta, target, now = Date.now(), previousEntries = [], source = "current telemetry") {
  const telemetry = Array.isArray(meta && meta.telemetry) ? meta.telemetry : [];
  const matching = syriaIdentify(telemetry, target);
  const ip = matching.length === 1 ? matching[0] : null;
  const mine = ip ? telemetry.filter((e) => e && e.ip === ip && e.t >= target.from &&
    e.t < SYRIA_CLEANUP_END && e.country === "sy") : [];
  const base = { at: now, status: "skipped", source, removedPoints: 0, removedRounds: 0, scoringRounds: 0,
    voidedRounds: 0, entries: [], adjustment: null, telemetryFirst: telemetry.length ? telemetry[0].t : null,
    retainedTargetRounds: mine.length };
  const skip = (reason) => ({ ...base, reason });
  if (START !== Date.parse("2026-12-25T00:00:00+02:00")) return skip("different tournament");
  if (!telemetry.length || !Number.isFinite(telemetry[0].t) || telemetry[0].t > target.from)
    return skip("telemetry for the start of this session is no longer retained");
  if (!ip) return skip("could not uniquely identify the player's stored IP hash");
  for (const other of SYRIA_CLEANUP_TARGETS) {
    if (other.id === target.id) continue;
    if (syriaIdentify(telemetry, other).includes(ip)) return skip("two cleanup targets identify the same IP");
  }
  const points = (r) => r === "win" ? 10 : r === "draw" ? 3 : r === "loss" ? 0 : null;
  const matches = (e, t) => e && e.day === 7 && e.c === "sy" && !e.ghost && e.r === t.result &&
    (e.correct || 0) === (t.correct || 0) && e.pts === points(t.result) && e.t >= t.t && e.t <= t.t + 2;
  const byTime = new Map();
  for (const e of log) {
    if (!e || e.day !== 7 || e.c !== "sy" || e.ghost || e.r === "adjust") continue;
    if (!byTime.has(e.t)) byTime.set(e.t, []);
    byTime.get(e.t).push(e);
  }
  const used = new Set();
  const previous = new Set(previousEntries.map((e) => e && e.u).filter(Boolean));
  const candidates = [];
  let voided = 0;
  const ownersAt = indexTelemetryTime(telemetry);
  for (const t of mine) {
    if (t.flagged || t.result === "void") { voided++; continue; }
    if (points(t.result) === null) return skip("unknown round result");
    const found = [];
    for (let d = 0; d <= 2; d++) for (const e of byTime.get(t.t + d) || []) if (matches(e, t)) found.push(e);
    if (found.length !== 1) return skip("missing or ambiguous ledger entry");
    const e = found[0];
    if (!e.u || used.has(e.u)) return skip("ledger entry is not unique");
    if (previous.has(e.u)) return skip("ledger entry was included in an earlier cleanup");
    const owners = ownersAt(e, "sy").filter((o) => matches(e, o));
    if (owners.length !== 1) return skip("ledger entry matches more than one telemetry record");
    used.add(e.u);
    candidates.push({ u: e.u, t: e.t, day: e.day, c: e.c, pts: e.pts, r: e.r, correct: e.correct || 0 });
  }
  const total = candidates.reduce((a, e) => a + e.pts, 0);
  const adjustment = total > 0 ? { t: now, day: 7, c: "sy", pts: -total, r: "adjust", correct: 0, u: target.uid } : null;
  return { ...base, status: "applied", reason: null, removedPoints: total, removedRounds: candidates.length,
    scoringRounds: candidates.filter((e) => e.pts > 0).length, voidedRounds: voided, entries: candidates, adjustment };
}

function planSyriaWithFallback(log, meta, target, alternatives, previousEntries) {
  const primary = planSyriaCleanup(log, meta, target, Date.now(), previousEntries);
  const checked = ["current telemetry"];
  if (primary.status === "applied") return { ...primary, checkedSources: checked };
  for (const alt of alternatives || []) {
    checked.push(alt.source);
    if (!Array.isArray(alt.telemetry) || !alt.telemetry.length) continue;
    const p = planSyriaCleanup(log, { telemetry: alt.telemetry }, target, Date.now(), previousEntries, alt.source);
    if (p.status === "applied") return { ...p, checkedSources: checked };
  }
  return { ...primary, checkedSources: checked };
}

async function syriaAlternativeSources(client) {
  const current = await client.query("SELECT meta->'telemetry' AS telemetry FROM " + V2_STATE + " WHERE id = 1");
  const alternatives = await cleanupTelemetrySources(client, current.rows[0] || {}, SYRIA_CLEANUP_FROM, SYRIA_CLEANUP_END);
  // Legacy snapshot; normally it predates these sessions, but check it before skipping.
  const legacy = await client.query("SELECT to_regclass($1) AS name", [PG_SCHEMA + ".state"]);
  if (legacy.rows[0] && legacy.rows[0].name) {
    await client.query("SAVEPOINT syria_legacy_read");
    try {
      const r = await client.query("SELECT meta->'telemetry' AS telemetry FROM " + PG_SCHEMA + ".state WHERE id = 1");
      alternatives.push({ source: "legacy state telemetry", telemetry: r.rows[0] ? r.rows[0].telemetry : [] });
      await client.query("RELEASE SAVEPOINT syria_legacy_read");
    } catch (_) {
      await client.query("ROLLBACK TO SAVEPOINT syria_legacy_read");
      await client.query("RELEASE SAVEPOINT syria_legacy_read");
      alternatives.push({ source: "legacy state telemetry (unavailable)", telemetry: [] });
    }
  }
  // Check any additional stored metadata snapshots in this schema for retained telemetry.
  await client.query("SAVEPOINT syria_other_read");
  try {
    const cols = await client.query(
      "SELECT table_name FROM information_schema.columns WHERE table_schema = $1 AND column_name = 'meta' AND data_type = 'jsonb' AND table_name NOT IN ('state', 'state_v2') ORDER BY table_name",
      [PG_SCHEMA]);
    for (const col of cols.rows) {
      const name = col.table_name.replace(/"/g, '""');
      const r = await client.query('SELECT meta->\'telemetry\' AS telemetry FROM "' + PG_SCHEMA + '"."' + name + '" WHERE meta ? \'telemetry\' LIMIT 20');
      for (let i = 0; i < r.rows.length; i++)
        alternatives.push({ source: col.table_name + " telemetry " + (i + 1), telemetry: r.rows[i].telemetry });
    }
    await client.query("RELEASE SAVEPOINT syria_other_read");
  } catch (_) {
    await client.query("ROLLBACK TO SAVEPOINT syria_other_read");
    await client.query("RELEASE SAVEPOINT syria_other_read");
    alternatives.push({ source: "other stored telemetry (unavailable)", telemetry: [] });
  }
  return alternatives;
}

async function syriaCleanupPostgres(pool) {
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(20261231, 14170)");
    await client.query("CREATE TABLE IF NOT EXISTS " + OMAN_CLEANUP_AUDIT + " (id text PRIMARY KEY, record jsonb NOT NULL)");
    const audit = await client.query("SELECT id, record FROM " + OMAN_CLEANUP_AUDIT);
    const records = new Map(audit.rows.map((r) => [r.id, r.record]));
    const sr = await client.query("SELECT rounds, meta FROM " + V2_STATE + " WHERE id = 1 FOR UPDATE");
    if (!sr.rows[0]) throw new Error("state row missing");
    const meta = sr.rows[0].meta || {};
    const migrations = meta.migrations || {};
    const result = {};
    let log = null, alternatives = null;
    const previous = [];
    for (const rec of records.values()) if (rec && rec.status === "applied" && Array.isArray(rec.entries)) previous.push(...rec.entries);

    for (const target of SYRIA_CLEANUP_TARGETS) {
      const adj = await client.query("SELECT uid, t, day, c, pts, r, correct FROM " + V2_LOG + " WHERE uid = $1", [target.uid]);
      let record = records.get(target.key) || migrations[target.key] || null;
      if (!record) {
        if (adj.rows.length) throw new Error("adjustment exists without audit record; leaving it unchanged");
        if (!log) {
          const lr = await client.query("SELECT uid AS u, t, day, c, pts, r, correct, ghost FROM " + V2_LOG +
            " WHERE day = 7 AND c = 'sy' AND t >= $1 AND t < $2 ORDER BY seq", [SYRIA_CLEANUP_FROM, SYRIA_CLEANUP_END]);
          log = lr.rows.map((e) => ({ ...e, t: Number(e.t) }));
          alternatives = await syriaAlternativeSources(client);
        }
        record = planSyriaWithFallback(log, meta, target, alternatives, previous);
        if (record.adjustment) {
          const a = record.adjustment;
          await client.query("INSERT INTO " + V2_LOG + " (uid, t, day, c, pts, r, correct, ghost) VALUES ($1,$2,$3,$4,$5,$6,$7,false)",
            [a.u, a.t, a.day, a.c, a.pts, a.r, a.correct]);
        }
        if (record.status === "applied") previous.push(...record.entries);
      }
      await client.query("INSERT INTO " + OMAN_CLEANUP_AUDIT + " (id, record) VALUES ($1,$2::jsonb) ON CONFLICT (id) DO NOTHING",
        [target.key, JSON.stringify(record)]);
      if (!migrations[target.key] || JSON.stringify(migrations[target.key]) !== JSON.stringify(record)) {
        await client.query("UPDATE " + V2_STATE + " SET meta = jsonb_set(COALESCE(meta, '{}'::jsonb), '{migrations}', COALESCE(meta->'migrations', '{}'::jsonb) || jsonb_build_object($1::text, $2::jsonb), true) WHERE id = 1",
          [target.key, JSON.stringify(record)]);
      }
      result[target.key] = record;
    }
    await client.query("COMMIT");
    for (const target of SYRIA_CLEANUP_TARGETS)
      console.log("SYRIA_CLEANUP_20261231 " + target.id + " " + JSON.stringify(syriaCleanupSummary(result[target.key])));
    return result;
  } catch (e) {
    if (client) { try { await client.query("ROLLBACK"); } catch (_) {} }
    console.error("SYRIA_CLEANUP_20261231 failed:", e.message);
    return null;
  } finally {
    if (client) client.release();
  }
}
function syriaCleanupSummary(m) {
  if (!m) return null;
  return { ...omanCleanupSummary(m), source: m.source || null, checkedSources: m.checkedSources || [] };
}

async function initPostgresV2(merge) {
  const pool = newPool();
  try {
    await pool.query("CREATE SCHEMA IF NOT EXISTS " + PG_SCHEMA);
    await pool.query("CREATE TABLE IF NOT EXISTS " + V2_LOG + " (seq bigserial PRIMARY KEY, uid text NOT NULL UNIQUE, t bigint NOT NULL, day integer NOT NULL, c text NOT NULL, pts integer NOT NULL, r text NOT NULL, correct integer NOT NULL DEFAULT 0, ghost boolean NOT NULL DEFAULT false)");
    await pool.query("CREATE TABLE IF NOT EXISTS " + V2_STATE + " (id integer PRIMARY KEY, rounds jsonb NOT NULL DEFAULT '[]'::jsonb, meta jsonb NOT NULL DEFAULT '{}'::jsonb, updated_at timestamptz NOT NULL DEFAULT now())");
    await initRoundTelemetry(pool);
    const jordanRestored = await restoreJordanPoints(pool);
    const omanCleanup = await omanCleanupPostgres(pool);
    const syriaCleanup = await syriaCleanupPostgres(pool);
    const lr = await pool.query("SELECT uid, t, day, c, pts, r, correct, ghost FROM " + V2_LOG + " ORDER BY seq");
    const sr = await pool.query("SELECT rounds, meta FROM " + V2_STATE + " WHERE id = 1");
    const fromDb = lr.rows.map((x) => {
      persisted.add(x.uid);
      const e = { t: Number(x.t), day: x.day, c: x.c, pts: x.pts, r: x.r, correct: x.correct, u: x.uid };
      if (x.ghost) e.ghost = true;
      return e;
    });
    // دمج أي مباريات لُعبت محلياً قبل الاتصال بقاعدة البيانات
    const local = state.log.filter((e) => e && (e.t || 0) > RESTORE.cutoff && !persisted.has(entryUid(e)) && !(jordanRestored && e.u === JORDAN_ADJ_UID && e.c === "jo" && e.day === 6 && e.r === "adjust"));
    state.log = fromDb.concat(local);
    if (sr.rows[0] && !merge) {
      state.rounds = Array.isArray(sr.rows[0].rounds) ? sr.rows[0].rounds : [];
      state.meta = sr.rows[0].meta && typeof sr.rows[0].meta === "object" ? sr.rows[0].meta : {};
    } else if (sr.rows[0]) {
      const dbRounds = Array.isArray(sr.rows[0].rounds) ? sr.rows[0].rounds : [];
      const dbMeta = sr.rows[0].meta && typeof sr.rows[0].meta === "object" ? sr.rows[0].meta : {};
      const lm = state.meta || {};
      state.rounds = dbRounds.concat(state.rounds).slice(-600);
      const merged = { ...dbMeta, ...lm, migrations: { ...(dbMeta.migrations || {}), ...(lm.migrations || {}) } };
      if (dbMeta.finalCountryLocks || lm.finalCountryLocks) {
        const dbL = dbMeta.finalCountryLocks, localL = lm.finalCountryLocks;
        if (dbL && localL && dbL.startsAt === localL.startsAt) {
          merged.finalCountryLocks = {
            ...localL, ...dbL,
            sids: { ...(localL.sids || {}), ...(dbL.sids || {}) },
            ips: { ...(localL.ips || {}), ...(dbL.ips || {}) },
          };
        } else merged.finalCountryLocks = dbL && dbL.startsAt === START ? dbL : (localL && localL.startsAt === START ? localL : (dbL || localL));
      }
      if (dbMeta.autoBan || lm.autoBan) {
        const d = dbMeta.autoBan || {}, l = lm.autoBan || {};
        merged.autoBan = {};
        for (const k of ["sids", "ips", "sidStreaks", "ipStreaks", "tankSidStreaks", "tankIpStreaks"]) merged.autoBan[k] = { ...(d[k] || {}), ...(l[k] || {}) };
      }
      if (dbMeta.telemetry || lm.telemetry) merged.telemetry = (dbMeta.telemetry || []).concat(lm.telemetry || []).slice(-1000);
      if (dbMeta.daily && lm.daily) {
        if (dbMeta.daily.day === lm.daily.day) {
          const counts = { ...(dbMeta.daily.counts || {}) };
          for (const [k, v] of Object.entries(lm.daily.counts || {})) counts[k] = (counts[k] || 0) + v;
          merged.daily = { day: lm.daily.day, counts };
        } else if (dbMeta.daily.day > lm.daily.day) merged.daily = dbMeta.daily;
      }
      state.meta = merged;
    }
    if (omanCleanup) {
      if (!state.meta.migrations || typeof state.meta.migrations !== "object") state.meta.migrations = {};
      state.meta.migrations[OMAN_CLEANUP_KEY] = omanCleanup;
    }
    if (syriaCleanup) {
      if (!state.meta.migrations || typeof state.meta.migrations !== "object") state.meta.migrations = {};
      Object.assign(state.meta.migrations, syriaCleanup);
    }
    pgPool = pool;
    storageBackend = "postgres";
    v2MetaDirty = true;
    console.log("storage: postgres v2 (schema " + PG_SCHEMA + "), restored baseline, log=" + state.log.length + " rounds=" + state.rounds.length);
    return true;
  } catch (e) {
    pool.end().catch(() => {});
    throw e;
  }
}
async function saveV2(force) {
  try {
    await saveV2Ledger();
  } finally {
    // Archive failures retain their queue and do not prevent saving the game itself.
    await flushRoundTelemetry();
  }
  if (v2MetaDirty && (force || Date.now() - v2MetaAt > 10000)) {
    v2MetaDirty = false;
    try {
      await pgPool.query(
        "INSERT INTO " + V2_STATE + " (id, rounds, meta, updated_at) VALUES (1, $1::jsonb, $2::jsonb, now()) ON CONFLICT (id) DO UPDATE SET rounds = EXCLUDED.rounds, meta = EXCLUDED.meta, updated_at = now()",
        [JSON.stringify(state.rounds), JSON.stringify(state.meta || {})]
      );
      v2MetaAt = Date.now();
    } catch (e) { v2MetaDirty = true; throw e; }
  }
}
async function saveV2Ledger() {
  const pending = state.log.filter((e) => e && !persisted.has(entryUid(e)));
  for (let i = 0; i < pending.length; i += 1000) {
    const b = pending.slice(i, i + 1000);
    await pgPool.query(
      "INSERT INTO " + V2_LOG + " (uid, t, day, c, pts, r, correct, ghost) SELECT * FROM unnest($1::text[], $2::bigint[], $3::int[], $4::text[], $5::int[], $6::text[], $7::int[], $8::bool[]) ON CONFLICT (uid) DO NOTHING",
      [b.map((e) => e.u), b.map((e) => e.t), b.map((e) => e.day), b.map((e) => e.c), b.map((e) => e.pts), b.map((e) => e.r), b.map((e) => e.correct || 0), b.map((e) => Boolean(e.ghost))]
    );
    for (const e of b) persisted.add(e.u);
  }
}
async function writeV2() {
  if (pgWriting) { pgDirty = true; return; }
  pgWriting = true;
  try { await saveV2(false); v2SaveFailed = false; }
  catch (e) { v2SaveFailed = true; saveToFile(); console.error("pg save failed:", e.message); }
  finally {
    pgWriting = false;
    if (pgDirty) { pgDirty = false; writeV2(); }
  }
}
async function connectV2(attempts, merge) {
  if (v2Connecting || storageBackend === "postgres") return;
  v2Connecting = true;
  try {
    for (let i = 0; i < attempts; i++) {
      try { await initPostgresV2(merge); await writeV2(); return; }
      catch (e) {
        console.error("postgres init failed (attempt " + (i + 1) + "/" + attempts + "):", e.message);
        if (i + 1 < attempts) await new Promise((ok) => setTimeout(ok, 4000));
      }
    }
  } finally { v2Connecting = false; }
}

// ---------- tournament ----------
function stageInfo(now = Date.now()) {
  const elapsed = now - START;
  let day = Math.floor(elapsed / DAY) + 1;
  if (day < 1) day = 1;
  let stage, stageName, endsAt;
  if (day <= 4) { stage = "groups"; stageName = "دور المجموعات"; endsAt = START + 4 * DAY; }
  else if (day === 5) { stage = "qf"; stageName = "ربع النهائي"; endsAt = START + 5 * DAY; }
  else if (day === 6) { stage = "sf"; stageName = "نصف النهائي"; endsAt = START + 6 * DAY; }
  else if (day === 7) { stage = "final"; stageName = "النهائي"; endsAt = START + 7 * DAY; }
  else { stage = "ended"; stageName = "انتهت البطولة"; endsAt = null; day = Math.min(day, 8); }
  return { day, stage, stageName, endsAt, startsAt: START, now };
}

function emptyStats() {
  const s = {};
  for (const c of COUNTRIES) s[c.id] = { group: 0, qf: 0, sf: 0, final: 0, total: 0, wins: 0, draws: 0, losses: 0, matches: 0, correct: 0 };
  return s;
}
function dayStage(day) {
  if (day <= 4) return "group";
  if (day === 5) return "qf";
  if (day === 6) return "sf";
  if (day === 7) return "final";
  return null;
}
// Incremental score cache: normal play only appends; cleanup replaces state.log.
let statsCache = null;
function computeStats() {
  const log = state.log;
  if (!statsCache || statsCache.log !== log || log.length < statsCache.length ||
      (statsCache.length > 0 && log[statsCache.length - 1] !== statsCache.last)) {
    statsCache = { log, length: 0, last: null, stats: emptyStats() };
    const s = statsCache.stats;
    if (RESTORE) for (const id of Object.keys(s)) if (RESTORE.stats[id]) Object.assign(s[id], RESTORE.stats[id]);
  }
  const s = statsCache.stats;
  for (let i = statsCache.length; i < log.length; i++) {
    const e = log[i];
    const st = s[e.c];
    if (!st) continue;
    if (RESTORE && (e.t || 0) <= RESTORE.cutoff) continue;
    const k = dayStage(e.day);
    if (e.r === "adjust") {
      if (k) st[k] += e.pts;
      st.total += e.pts;
      continue;
    }
    if (k) st[k] += e.pts;
    st.total += e.pts;
    st.matches += 1;
    st.correct += e.correct || 0;
    if (e.r === "win") st.wins++; else if (e.r === "draw") st.draws++; else st.losses++;
  }
  statsCache.length = log.length;
  statsCache.last = log.length ? log[log.length - 1] : null;
  return Object.fromEntries(Object.entries(s).map(([id, st]) => [id, { ...st }]));
}
function sortBy(key) {
  return (a, b) => (b[key] - a[key]) || (b.total - a.total) || (b.correct - a.correct) || a.name.localeCompare(b.name, "ar");
}
function row(c, s, key) {
  const st = s[c.id];
  return { id: c.id, name: c.name, flag: c.flag, group: c.group, pts: st[key], total: st.total, wins: st.wins, draws: st.draws, losses: st.losses, matches: st.matches, correct: st.correct };
}
function groupTables(s) {
  const out = {};
  for (const g of GROUPS) {
    out[g] = COUNTRIES.filter((c) => c.group === g).map((c) => row(c, s, "group")).sort(sortBy("pts"));
    out[g].forEach((r, i) => { r.rank = i + 1; r.qualified = i < 2; });
  }
  return out;
}
function bracket(s, info) {
  const gt = groupTables(s);
  const groupsDone = info.day > 4;
  const q = (g, i) => ({ ...gt[g][i], provisional: !groupsDone });
  const A1 = q("A", 0), A2 = q("A", 1), B1 = q("B", 0), B2 = q("B", 1);
  const C1 = q("C", 0), C2 = q("C", 1), D1 = q("D", 0), D2 = q("D", 1);
  const decide = (a, b, key, done) => {
    if (!groupsDone || !a || !b) return null;
    if (!done) return null;
    const ra = row(CMAP[a.id], s, key), rb = row(CMAP[b.id], s, key);
    const ka = [ra.pts, a.pts, ra.correct], kb = [rb.pts, b.pts, rb.correct];
    let win = a;
    for (let i = 0; i < 3; i++) { if (ka[i] !== kb[i]) { win = ka[i] > kb[i] ? a : b; break; } }
    return win;
  };
  const mk = (label, a, b, key, done, live) => {
    const w = decide(a, b, key, done);
    const sa = a && groupsDone ? row(CMAP[a.id], s, key).pts : null;
    const sb = b && groupsDone ? row(CMAP[b.id], s, key).pts : null;
    return { label, a: a ? { ...a, stagePts: sa } : null, b: b ? { ...b, stagePts: sb } : null, winner: w ? w.id : null, live };
  };
  const qfDone = info.day > 5, sfDone = info.day > 6, fDone = info.day > 7;
  const qf = [
    mk("ربع النهائي 1", A1, B2, "qf", qfDone, info.stage === "qf"),
    mk("ربع النهائي 2", C1, D2, "qf", qfDone, info.stage === "qf"),
    mk("ربع النهائي 3", B1, A2, "qf", qfDone, info.stage === "qf"),
    mk("ربع النهائي 4", D1, C2, "qf", qfDone, info.stage === "qf"),
  ];
  const wq = qf.map((m) => (m.winner ? { ...CMAP[m.winner] } : null));
  const sf = [
    mk("نصف النهائي 1", wq[0], wq[1], "sf", sfDone, info.stage === "sf"),
    mk("نصف النهائي 2", wq[2], wq[3], "sf", sfDone, info.stage === "sf"),
  ];
  const ws = sf.map((m) => (m.winner ? { ...CMAP[m.winner] } : null));
  const final = mk("النهائي", ws[0], ws[1], "final", fDone, info.stage === "final");
  const champion = final.winner ? CMAP[final.winner] : null;
  return { groupsDone, qf, sf, final, champion };
}
function overallTable(s) {
  const t = COUNTRIES.map((c) => row(c, s, "total")).sort(sortBy("pts"));
  t.forEach((r, i) => { r.rank = i + 1; });
  return t;
}
function tournamentPayload() {
  const info = stageInfo();
  const s = computeStats();
  return { info, groups: groupTables(s), overall: overallTable(s), bracket: bracket(s, info), countries: COUNTRIES, questionCount: BANK.length };
}
function countryRank(countryId) {
  const s = computeStats();
  const overall = overallTable(s);
  const me = overall.find((r) => r.id === countryId);
  const c = CMAP[countryId];
  const g = groupTables(s)[c.group].find((r) => r.id === countryId);
  return { overallRank: me.rank, totalPoints: me.total, groupRank: g.rank, group: c.group, groupPoints: g.pts };
}

// ---------- matches ----------
const queue = []; // { sid, country, nickname, ip, joinedAt, lastSeen, matchId }
const matches = new Map();
const sessions = new Map(); // sid -> { matchId, lastStart }
const ipLast = new Map();
const recentBySession = new Map(); // sid -> [question indexes]

function rid() { return crypto.randomBytes(8).toString("hex"); }
function cleanNick(n) {
  n = String(n || "").replace(/[<>&"'`]/g, "").trim().slice(0, 20);
  return n || "ضيف";
}
// معرّف ثابت لكل سؤال مشتق من نصه (يبقى كما هو حتى لو تغيّر ترتيب البنك)
const QID = BANK.map((q) => crypto.createHash("sha1").update(q[0]).digest("hex").slice(0, 10));
const QID_INDEX = new Map(QID.map((id, i) => [id, i]));
function cleanExclude(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((x) => typeof x === "string" && QID_INDEX.has(x)).slice(-5000);
}

// فئات الأسئلة: اختيار الفئة يحدد الأسئلة فقط ولا يؤثر على النقاط. الطلبات بلا فئة = منوّع (كل الفئات) كما كان سابقاً
const CATEGORIES = [
  { id: "all", label: "منوّع", icon: "🎲" },
  { id: "رياضة", label: "رياضة", icon: "⚽" },
  { id: "سياسة", label: "سياسة", icon: "🏛️" },
  { id: "ثقافة عامة", label: "ثقافة عامة", icon: "💡" },
  { id: "تاريخ", label: "تاريخ", icon: "📜" },
  { id: "جغرافيا", label: "جغرافيا", icon: "🌍" },
  { id: "علوم", label: "علوم", icon: "🔬" },
  { id: "موسيقى وفن", label: "موسيقى وفن", icon: "🎵" },
  { id: "أدب ولغة", label: "أدب ولغة", icon: "📚" },
];
const CATEGORY_IDS = new Set(CATEGORIES.map((c) => c.id));
function cleanCategory(c) {
  if (typeof c !== "string") return "all";
  const t = c.trim();
  if (t === "mixed" || t === "منوّع" || t === "منوع") return "all";
  return CATEGORY_IDS.has(t) ? t : "all";
}
function categoryCounts() {
  const counts = Object.fromEntries(CATEGORIES.map((c) => [c.id, 0]));
  for (const q of BANK) if (counts[q[3]] !== undefined) counts[q[3]]++;
  counts.all = BANK.length;
  return counts;
}

function pickQuestions(sid, excludeIds, category) {
  const recent = new Set(recentBySession.get(sid) || []);
  let idx = BANK.map((_, i) => i);
  const cat = cleanCategory(category);
  if (cat !== "all") {
    const only = idx.filter((i) => BANK[i][3] === cat);
    // كل فئة فيها أسئلة أكثر بكثير من 5، لكن إن لم تكفِ نعود لكل الفئات
    if (only.length >= QUESTIONS_PER_MATCH) idx = only;
  }
  for (let i = idx.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
  // منع التكرار لكل لاعب: استبعاد الأسئلة التي رآها من قبل (excludeIds من المتصفح + ذاكرة الجلسة)
  const excluded = new Set(cleanExclude(excludeIds));
  const unseen = idx.filter((i) => !excluded.has(QID[i]));
  let fresh = unseen.filter((i) => !recent.has(i));
  // إذا لم يبقَ عدد كافٍ من الأسئلة غير المرئية، نبدأ دورة جديدة بالأسئلة المستبعدة فقط
  const wrapped = unseen.length < QUESTIONS_PER_MATCH;
  if (wrapped) {
    const rest = idx.filter((i) => !fresh.includes(i));
    fresh = fresh.concat(rest);
  } else if (fresh.length < QUESTIONS_PER_MATCH) {
    fresh = unseen;
  }
  // مزيج يميل للصعوبة: لكل سؤال 10% سهل، 55% متوسط، 35% صعب (مع بدائل إذا نفدت فئة)
  const diff = (i) => BANK[i][4] || "m";
  // تفضيل أحدث دفعة أسئلة (المضافة في 31 ديسمبر 2026 ابتداءً من السؤال رقم 1265) في نحو 75% من الاختيارات ما دامت متاحة
  const NEWEST_FROM = 1265;
  const chosen = [];
  for (let n = 0; n < QUESTIONS_PER_MATCH; n++) {
    const r = Math.random();
    const want = r < 0.10 ? "e" : r < 0.65 ? "m" : "h";
    const order = want === "e" ? ["e", "m", "h"] : want === "m" ? ["m", "h", "e"] : ["h", "m", "e"];
    let pick = -1;
    const preferNewest = Math.random() < 0.75;
    for (const d of order) {
      if (preferNewest) {
        pick = fresh.find((i) => i >= NEWEST_FROM && !chosen.includes(i) && diff(i) === d);
        if (pick === undefined) pick = fresh.find((i) => i >= NEWEST_FROM && !chosen.includes(i));
      }
      if (pick === undefined) pick = fresh.find((i) => !chosen.includes(i) && diff(i) === d);
      if (pick !== undefined && pick >= 0) break;
    }
    if (pick === undefined || pick < 0) pick = fresh.find((i) => !chosen.includes(i));
    if (pick === undefined) break;
    chosen.push(pick);
  }
  while (chosen.length < QUESTIONS_PER_MATCH) chosen.push(idx.find((i) => !chosen.includes(i)));
  // خلط ترتيب الخيارات لكل سؤال
  const orders = chosen.map(() => {
    const o = [0, 1, 2, 3];
    for (let i = 3; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [o[i], o[j]] = [o[j], o[i]]; }
    return o;
  });
  const prev = recentBySession.get(sid) || [];
  recentBySession.set(sid, prev.concat(chosen).slice(-30));
  return { qids: chosen, orders };
}
function questionView(match, i) {
  const q = BANK[match.qids[i]];
  const order = match.orders[i];
  return { index: i, total: QUESTIONS_PER_MATCH, qid: QID[match.qids[i]], text: q[0], category: q[3], choices: order.map((k) => q[1][k]), timeMs: QUESTION_MS };
}
function correctChoice(match, i) {
  const q = BANK[match.qids[i]];
  return match.orders[i].indexOf(q[2]);
}
function newPlayer(sid, country, nickname, ip) {
  return { sid, country, nickname, ip, ipHash: hashIp(ip), answers: [], idx: 0, qStart: null, done: false, correct: 0, totalMs: 0, rejectedFast: 0, voided: false };
}

function createMatch(mode, players, opponentMeta, excludeIds, category) {
  const cat = cleanCategory(category);
  const { qids, orders } = pickQuestions(players[0].sid, excludeIds, cat);
  const m = {
    id: rid(), mode, qids, orders, category: cat, createdAt: Date.now(), players,
    opponent: opponentMeta || null, finished: false, result: null, scored: false,
  };
  matches.set(m.id, m);
  for (const p of players) sessions.set(p.sid, { ...(sessions.get(p.sid) || {}), matchId: m.id });
  return m;
}

function pickAsyncOpponent(country, sid, category) {
  const cat = cleanCategory(category);
  let pool = state.rounds.filter((r) => r.country !== country && r.sid !== sid && (r.used || 0) < 3 && !isBotRound(r));
  // نفضّل جولة مسجلة من الفئة نفسها (الجولات القديمة بلا فئة تُعامل كمنوّع)، وإلا نعود لأي جولة مسجلة
  if (cat !== "all") {
    const same = pool.filter((r) => (r.cat || "all") === cat);
    if (same.length) pool = same;
  }
  if (pool.length) {
    const r = pool[Math.floor(Math.random() * Math.min(pool.length, 40))];
    r.used = (r.used || 0) + 1;
    save();
    return { kind: "recorded", country: r.country, nickname: r.nickname, correct: r.correct, totalMs: r.totalMs, perQ: r.perQ, round: r };
  }
  const others = COUNTRIES.filter((c) => c.id !== country);
  const c = others[Math.floor(Math.random() * others.length)];
  const correct = [1, 2, 2, 3, 3, 3, 4, 4, 5][Math.floor(Math.random() * 9)];
  const perQ = [];
  let totalMs = 0;
  for (let i = 0; i < QUESTIONS_PER_MATCH; i++) {
    const ok = i < correct;
    const ms = ok ? 2500 + Math.floor(Math.random() * 4500) : 6000 + Math.floor(Math.random() * 4000);
    perQ.push({ ok, ms });
    totalMs += ms;
  }
  // ترتيب عشوائي للإجابات الصحيحة
  for (let i = perQ.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [perQ[i], perQ[j]] = [perQ[j], perQ[i]]; }
  return { kind: "seeded", country: c.id, nickname: "منافس " + c.name, correct, totalMs, perQ };
}

function startAsync(entry) {
  const p = newPlayer(entry.sid, entry.country, entry.nickname, entry.ip);
  const opp = pickAsyncOpponent(entry.country, entry.sid, entry.category);
  return createMatch("async", [p], opp, entry.excludeIds || [], entry.category);
}

function tryMatchmake() {
  const now = Date.now();
  // إزالة المنتظرين الذين توقفوا عن الاستعلام
  for (let i = queue.length - 1; i >= 0; i--) if (now - queue[i].lastSeen > 6000 || (!queue[i].matchId && autoBanned(queue[i].sid, queue[i].ip))) queue.splice(i, 1);
  for (let i = 0; i < queue.length; i++) {
    const a = queue[i];
    if (a.matchId) continue;
    // المباراة المباشرة تجمع لاعبَين اختارا الفئة نفسها حتى يحصل كل منهما على فئته
    const j = queue.findIndex((b, k) => k !== i && !b.matchId && b.country !== a.country && b.sid !== a.sid && cleanCategory(b.category) === cleanCategory(a.category));
    if (j >= 0) {
      const b = queue[j];
      const union = [...new Set([...(a.excludeIds || []), ...(b.excludeIds || [])])];
      const m = createMatch("live", [newPlayer(a.sid, a.country, a.nickname, a.ip), newPlayer(b.sid, b.country, b.nickname, b.ip)], null, union, a.category);
      a.matchId = m.id; b.matchId = m.id;
    }
  }
  for (const a of queue) {
    if (!a.matchId && now - a.joinedAt >= MATCHMAKING_MS) {
      const m = startAsync(a);
      a.matchId = m.id;
    }
  }
  for (let i = queue.length - 1; i >= 0; i--) if (queue[i].matchId && now - queue[i].lastSeen > 20000) queue.splice(i, 1);
}

function advanceTimeouts(m) {
  const now = Date.now();
  for (const p of m.players) {
    if (p.done) continue;
    if (p.qStart && now - p.qStart > QUESTION_MS + GRACE_MS + 4000) {
      // اللاعب لم يجب ولم يطلب السؤال التالي: احتساب خطأ
      recordAnswer(m, p, -1, QUESTION_MS);
    }
  }
  if (now - m.createdAt > 150000) {
    for (const p of m.players) while (!p.done) recordAnswer(m, p, -1, QUESTION_MS);
  }
}

function recordAnswer(m, p, choice, ms) {
  if (p.done) return null;
  const i = p.idx;
  const ci = correctChoice(m, i);
  const ok = choice === ci;
  ms = Math.max(0, Math.min(QUESTION_MS, Math.round(ms)));
  p.answers.push({ choice, ok, ms });
  if (ok) p.correct++;
  p.totalMs += ms;
  p.idx++;
  p.qStart = null;
  if (p.idx >= QUESTIONS_PER_MATCH) { p.done = true; p.idleDoneAt = Date.now(); }
  return { ok };
}

function outcome(aCorrect, aMs, bCorrect, bMs) {
  if (aCorrect !== bCorrect) return aCorrect > bCorrect ? "win" : "loss";
  if (aMs !== bMs) return aMs < bMs ? "win" : "loss";
  return "draw";
}

function dayNow() {
  const d = stageInfo().day;
  return d;
}

function roundVoidReason(p) {
  const answered = p.answers.filter((a) => a.choice !== -1);
  if ((p.rejectedFast || 0) >= 2) return "rejected_fast_2plus";
  if (p.totalMs < MIN_ROUND_MS) return "round_under_" + MIN_ROUND_MS + "ms";
  if (answered.length >= 3 && answered.some((a) => a.ms < MIN_ANSWER_MS)) return "answer_under_" + MIN_ANSWER_MS + "ms";
  if (answered.filter((a) => a.ms < FAST_PATTERN_MS).length >= 4) return "fast_pattern_4of5_under_" + FAST_PATTERN_MS + "ms";
  if (answered.length >= 3) {
    const avg = answered.reduce((t, a) => t + a.ms, 0) / answered.length;
    if (avg < MIN_ANSWER_MS) return "avg_under_" + MIN_ANSWER_MS + "ms";
  }
  return null;
}

function recordTelemetry(p, m, res, flagged, reason) {
  if (!state.meta || typeof state.meta !== "object") state.meta = {};
  const list = Array.isArray(state.meta.telemetry) ? state.meta.telemetry : [];
  list.push({
    t: Date.now(), ip: p.ipHash || null, sid: String(p.sid || "").slice(0, 8), country: p.country, nickname: p.nickname,
    mode: m.mode, correct: p.correct, totalMs: p.totalMs, perQ: p.answers.map((x) => x.ms),
    rejectedFast: p.rejectedFast || 0, result: res ? res.r : null, flagged: Boolean(flagged), reason: reason || null,
    tid: crypto.randomBytes(9).toString("base64url"),
  });
  state.meta.telemetry = list.slice(-1000);
  return queueRoundTelemetry(list[list.length - 1], p, dayNow());
}

// ---------- automatic ban for two consecutive matches without answers ----------
const AUTOBAN_ERROR = "تم حظرك بسبب تعمد الخسارة أو عدم الإجابة في مباريات متتالية";
function autoBanSidKey(sid) {
  return crypto.createHmac("sha256", SESSION_SECRET).update("autoban-sid:" + String(sid)).digest("hex").slice(0, 24);
}
function autoBanned(sid, ip) {
  const a = state.meta && state.meta.autoBan;
  if (!a) return false;
  return Boolean((sid && a.sids && a.sids[autoBanSidKey(sid)]) || (ip && ip !== "unknown" && a.ips && a.ips[hashIp(ip)]));
}
function rejectAutoBanned(req, res, sid = readSignedSid(req)) {
  if (!autoBanned(sid, getIp(req))) return false;
  res.status(403).json({ error: AUTOBAN_ERROR, blocked: true, autoBanned: true });
  return true;
}
function applyIdleResult(p, idle, kind = "idle") {
  if (!state.meta || typeof state.meta !== "object") state.meta = {};
  if (!state.meta.autoBan) {
    if (!idle) return;
    state.meta.autoBan = { sids: {}, ips: {}, sidStreaks: {}, ipStreaks: {} };
  }
  const a = state.meta.autoBan;
  if (!a.tankSidStreaks) a.tankSidStreaks = {};
  if (!a.tankIpStreaks) a.tankIpStreaks = {};
  const sk = autoBanSidKey(p.sid);
  const ik = p.ip && p.ip !== "unknown" ? (p.ipHash || hashIp(p.ip)) : null;
  const tank = kind === "tank";
  const S = tank ? a.tankSidStreaks : a.sidStreaks, I = tank ? a.tankIpStreaks : a.ipStreaks;
  const limit = tank ? 4 : 2;
  if (!idle) {
    delete a.sidStreaks[sk]; delete a.tankSidStreaks[sk];
    if (ik) { delete a.ipStreaks[ik]; delete a.tankIpStreaks[ik]; }
    return;
  }
  // a different kind of bad match does not reset the other streak
  S[sk] = (S[sk] || 0) + 1;
  if (ik) I[ik] = (I[ik] || 0) + 1;
  if (S[sk] >= limit || (ik && I[ik] >= limit)) {
    const already = Boolean(a.sids[sk] && (!ik || a.ips[ik]));
    const now = Date.now();
    a.sids[sk] = a.sids[sk] || now;
    if (ik) a.ips[ik] = a.ips[ik] || now;
    delete S[sk];
    if (ik) delete I[ik];
    if (!already) console.log("autoban: nickname=" + JSON.stringify(p.nickname) + " country=" + JSON.stringify(p.country) + " sid=" + String(p.sid).slice(0, 8));
  }
}
function safeIdleResult(p, idle, kind) {
  try { applyIdleResult(p, idle, kind); }
  catch (e) { console.error("autoban: tracking failed:", e.message); }
}
function trackIdleMatch(m) {
  for (const p of m.players) {
    if (p.idleAttempted || p.answers.some((a) => a.choice !== -1)) {
      // Deliberate loss: answered but got all questions wrong in a finished match.
      const tanked = p.answers.length === QUESTIONS_PER_MATCH && p.answers.every((a) => !a.ok) && !p.voided;
      if (tanked) safeIdleResult(p, true, "tank");
      else safeIdleResult(p, false);
    } else if (p.answers.length === QUESTIONS_PER_MATCH && (p.idleDelivered || 0) === QUESTIONS_PER_MATCH) {
      // The server also finishes abandoned matches. Only count matches where
      // the client received every question and remained until the end.
      if (p.idleClientEnd) safeIdleResult(p, true);
      else p.idlePending = true;
    }
  }
}

function finalize(m) {
  if (m.finished) return;
  if (!m.players.every((p) => p.done)) return;
  m.finished = true;
  m.finishedAt = Date.now();
  const day = dayNow();
  // فحص مكافحة الغش: الجولات غير البشرية لا تُحتسب ولا تُحفظ كخصم مسجل
  for (const p of m.players) {
    const why = roundVoidReason(p);
    if (why) { p.voided = true; p.voidReason = why; }
  }
  const results = {};
  if (m.mode === "live") {
    const [a, b] = m.players;
    let ra = outcome(a.correct, a.totalMs, b.correct, b.totalMs);
    let rb = ra === "win" ? "loss" : ra === "loss" ? "win" : "draw";
    if (a.voided) ra = "void";
    if (b.voided) rb = "void";
    if (a.voided && !b.voided) rb = "win";
    if (b.voided && !a.voided) ra = "win";
    results[a.sid] = { r: ra, opp: { country: b.country, nickname: b.nickname, correct: b.correct, totalMs: b.totalMs, kind: "live" } };
    results[b.sid] = { r: rb, opp: { country: a.country, nickname: a.nickname, correct: a.correct, totalMs: a.totalMs, kind: "live" } };
  } else {
    const a = m.players[0];
    const o = m.opponent;
    const ra = a.voided ? "void" : outcome(a.correct, a.totalMs, o.correct, o.totalMs);
    results[a.sid] = { r: ra, opp: { country: o.country, nickname: o.nickname, correct: o.correct, totalMs: o.totalMs, kind: o.kind } };
  }
  for (const p of m.players) {
    const res = results[p.sid];
    const pts = res.r === "win" ? 10 : res.r === "draw" ? 3 : 0;
    res.points = pts;
    res.voided = Boolean(p.voided);
    const archived = recordTelemetry(p, m, res, p.voided, p.voidReason);
    if (archived) archived.data[12] = day;
    if (p.voided) {
      console.log("anticheat: voided round country=" + p.country + " nick=" + JSON.stringify(p.nickname) + " correct=" + p.correct + " totalMs=" + p.totalMs + " reason=" + p.voidReason);
      continue;
    }
    if (day <= 7) {
      const entry = { t: Date.now(), day, c: p.country, pts, r: res.r, correct: p.correct };
      state.log.push(entry);
      if (archived) { archived.data[5] = pts; archived.data[11] = entryUid(entry); }
    }
    // تسجيل الجولة كخصم مسجل لاحقاً
    state.rounds.push({ sid: p.sid, country: p.country, nickname: p.nickname, correct: p.correct, totalMs: p.totalMs, perQ: p.answers.map((x) => ({ ok: x.ok, ms: x.ms })), used: 0, t: Date.now(), cat: m.category || "all" });
    // نقاط الخصم المسجل الحقيقي إذا فاز على اللاعب (بحد أقصى 3 مرات لكل جولة)
    if (m.mode === "async" && res.r === "loss" && m.opponent.kind === "recorded" && day <= 7) {
      state.log.push({ t: Date.now(), day, c: m.opponent.country, pts: 10, r: "win", correct: 0, ghost: true });
    }
    if (m.mode === "async" && res.r === "draw" && m.opponent.kind === "recorded" && day <= 7) {
      state.log.push({ t: Date.now(), day, c: m.opponent.country, pts: 3, r: "draw", correct: 0, ghost: true });
    }
  }
  if (state.rounds.length > 600) state.rounds = state.rounds.slice(-600);
  m.results = results;
  trackIdleMatch(m);
  save();
}

function playerState(m, p) {
  advanceTimeouts(m);
  finalize(m);
  if (p.done) {
    const now = Date.now();
    // Confirm presence only if the client is still here shortly after its last question.
    if (!p.idleClientEnd && p.idleDoneAt && now - p.idleDoneAt <= 15000) p.idleClientEnd = now;
    if (p.idlePending) {
      p.idlePending = false;
      if (now - m.finishedAt <= 15000) { safeIdleResult(p, true); save(); }
    }
  }
  const base = { matchId: m.id, mode: m.mode };
  if (m.mode === "live") {
    const o = m.players.find((x) => x !== p);
    base.opponent = { country: o.country, nickname: o.nickname, answered: o.idx, done: o.done, kind: "live" };
  } else {
    base.opponent = { country: m.opponent.country, nickname: m.opponent.nickname, kind: m.opponent.kind };
  }
  base.me = { country: p.country, nickname: p.nickname, correct: p.correct, answered: p.idx };
  if (m.finished) {
    const res = m.results[p.sid];
    return {
      ...base, status: "finished",
      result: {
        outcome: res.r, points: res.points,
        me: { correct: p.correct, totalMs: p.totalMs, answers: p.answers },
        opponent: res.opp,
        rank: countryRank(p.country),
        review: m.qids.map((qid, i) => ({ qid: QID[qid], text: BANK[qid][0], answer: BANK[qid][1][BANK[qid][2]], your: p.answers[i] ? p.answers[i].ok : false })),
        qids: m.qids.map((qid) => QID[qid]),
        counted: dayNow() <= 7 && !res.voided,
        voided: Boolean(res.voided),
        ...(autoBanned(p.sid, p.ip) ? { autoBanned: true, autoBanMessage: AUTOBAN_ERROR } : {}),
        voidMessage: res.voided ? "لم تُحتسب هذه الجولة: زمن الإجابات أسرع من الحد البشري الطبيعي." : null,
      },
    };
  }
  if (p.done) return { ...base, status: "waiting_opponent" };
  if (!p.qStart) p.qStart = Date.now();
  p.idleDelivered = Math.max(p.idleDelivered || 0, p.idx + 1);
  return { ...base, status: "playing", question: questionView(m, p.idx), remainingMs: Math.max(0, QUESTION_MS - (Date.now() - p.qStart)) };
}

// req.ip يحترم trust proxy: على Render (خلف بروكسي واحد) هو IP العميل الحقيقي الذي أضافه البروكسي،
// ولا يمكن تزويره بترويسة X-Forwarded-For يرسلها العميل. محلياً لا نثق بأي بروكسي.
// الموقع خلف Cloudflare ثم بروكسي Render: ترويسة X-Forwarded-For تصل من 3 عناوين،
// وreq.ip مع trust proxy هو عنوان بروكسي مشترك بين الزوار وليس الزائر نفسه.
// Cloudflare تكتب CF-Connecting-IP بعنوان الزائر الحقيقي وترفض أي قيمة يرسلها العميل (جرّبناها: 403)،
// لذلك نعتمدها، وإن لم توجد نستخدم عنوان الاتصال المباشر ولا نثق بترويسات يرسلها العميل.
function getIp(req) {
  const cf = String(req.headers["cf-connecting-ip"] || "").trim();
  if (process.env.RENDER && cf && cf.length <= 64) return cf;
  return req.socket.remoteAddress || "unknown";
}
function validSid(s) { return typeof s === "string" && /^[a-zA-Z0-9-]{8,64}$/.test(s); }

// ---------- anti-cheat helpers ----------
const BOT_UA_RE = /HeadlessChrome|PhantomJS|Selenium|Playwright|Puppeteer|WebDriver|SlimerJS|python-requests|curl\/|wget\/|node-fetch|axios\/|undici|Scrapy|HttpClient|Go-http-client/i;
const BOT_NICK_RE = /jordan\s*ai|\bai\s*\d*$|kanha/i;
const BLOCKED_IP_SHA = new Set([
  "b3d0631e4191962daa24976dee3d64cba4ea743b933132290fc39a11aef1df8d",
  "b19b4c611b499240a3de5d8854bdd6dea83af546a016392595a8d6dcb7e16061",
  // 2026-12-30: "هيو" (السعودية) — 34 جولة 12:04–12:24 بتوقيت ليبيا
  "f2be2ebbb3223e8ea9418da4e97cac2a72759495f600a8a119b71ebf62b862d5",
  // 2026-12-30: "ضيف" (عُمان) — 38 جولة 12:40–13:05 بتوقيت ليبيا (حظر بالـ IP فقط لأن "ضيف" هو اسم الضيف الافتراضي)
  "f9eda72e836ba102036c792bf1aa10af97fa40a49cdd6afa3a77ab48b71e1cc9",
  // 2026-12-31: Oman guest — IP only; "ضيف" remains allowed for other players.
  "c429668ea0d545f960a5575791dc9e17da0b00be5af3c509b30c16eef70e5c31",
  // 2026-12-31: three Syria cheaters — IP only; nicknames remain allowed.
  "621292eb043df34d8a3143bb99e9862380a76c995b4888d276aee1b99e78a4f0",
  "4a6f4b30729077aa0179197771fafe766eda3a1186d7c2637c9bd257010a00ee",
  "8c8dc9cc2ff3d914c4197eb5c380d441831b99fa3cbe9f1a00325ef445a41b21",
  // 2026-12-31 18:30: Syria fast-answer bursts (guest 16:50-16:53 + 18:17-18:19; "مم" 17:51-18:07) — IP only.
  "474b52c9882241bc4def7cdf5883a05ee882c5ad7a4552edd87bff1afce34404",
  "4e4ffa12ff36d46c2d553088d6fc53c4bf61740df07d659cccd602285accb357",
]);
// أسماء محظورة بالمطابقة التامة فقط (بعد trim). لا نحظر "ضيف" لأنه الاسم الافتراضي لكل من يلعب بدون اسم.
const BLOCKED_NICKS_EXACT = new Set(["هيو", "سوري اخسر عمان"]);
// 2026-12-31: اسم مسيء «سوري اخسر عمان» وأشكاله القريبة
const BLOCKED_NICK_RE = /[اأإآ]خسر[يى]?\s*[عغ]مان/;
const BLOCKED_IP_HMAC = new Set(String(process.env.BLOCKED_IP_HASHES || "").split(",").map((s) => s.trim()).filter(Boolean));
function ipBlockDigest(ip) {
  return crypto.createHash("sha256").update("aqc-block:" + String(ip || "").trim()).digest("hex");
}
function isBlockedIp(ip) {
  return BLOCKED_IP_SHA.has(ipBlockDigest(ip)) || BLOCKED_IP_HMAC.has(hashIp(ip));
}
function botBlockReason(req, nickname) {
  const ip = getIp(req);
  if (isBlockedIp(ip)) return "blocked_ip";
  const ua = String(req.headers["user-agent"] || "").trim();
  const secChUa = String(req.headers["sec-ch-ua"] || "");
  if (!ua) return "missing_ua";
  if (BOT_UA_RE.test(ua) || /HeadlessChrome/i.test(secChUa)) return "automation_ua";
  if (nickname !== null && nickname !== undefined && BOT_NICK_RE.test(String(nickname).trim())) return "bot_nickname";
  if (nickname !== null && nickname !== undefined && (BLOCKED_NICKS_EXACT.has(String(nickname).trim()) || BLOCKED_NICK_RE.test(String(nickname).replace(/[\u064B-\u0652\u0640]/g, "")))) return "blocked_nickname";
  return null;
}
function isBotRound(r) {
  if (!r) return true;
  if (BOT_NICK_RE.test(String(r.nickname || ""))) return true;
  if (typeof r.totalMs === "number" && r.totalMs < MIN_ROUND_MS) return true;
  return false;
}
const SESSION_SECRET = (() => {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim()) return process.env.SESSION_SECRET.trim();
  // بديل ثابت مشتق من DATABASE_URL حتى تبقى الجلسات صالحة بعد إعادة تشغيل Render
  const base = DATABASE_URL || "arab-quiz-cup-local-dev";
  return crypto.createHash("sha256").update("aqc-session-v1|" + base).digest("hex");
})();
function hashIp(ip) {
  return crypto.createHmac("sha256", SESSION_SECRET).update("ip:" + String(ip || "")).digest("hex").slice(0, 16);
}
const COOKIE_NAME = "aqc_sid";
function signSid(sid) {
  return crypto.createHmac("sha256", SESSION_SECRET).update("sid:" + sid).digest("base64url");
}
function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of String(raw).split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    let v = part.slice(i + 1).trim();
    try { v = decodeURIComponent(v); } catch (e) {}
    out[k] = v;
  }
  return out;
}
function readSignedSid(req) {
  const v = parseCookies(req)[COOKIE_NAME];
  if (!v || typeof v !== "string") return null;
  const dot = v.lastIndexOf(".");
  if (dot < 0) return null;
  const sid = v.slice(0, dot), sig = v.slice(dot + 1);
  if (!validSid(sid)) return null;
  const expected = signSid(sid);
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return sid;
}
function issueSession(req, res) {
  const sid = crypto.randomUUID();
  const secure = Boolean(process.env.RENDER) || req.secure || String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";
  res.cookie(COOKIE_NAME, sid + "." + signSid(sid), {
    httpOnly: true, sameSite: "lax", path: "/", secure, maxAge: 365 * 24 * 60 * 60 * 1000,
  });
  return sid;
}
function sessionCookieMiddleware(req, res, next) {
  if ((req.method === "GET" || req.method === "HEAD") && !readSignedSid(req)) issueSession(req, res);
  next();
}
function requireSession(req, res) {
  const sid = readSignedSid(req);
  if (!sid) {
    issueSession(req, res);
    res.status(401).json({ error: "انتهت الجلسة، حاول مرة أخرى", sessionReset: true });
    return null;
  }
  return sid;
}

// الحد اليومي لكل IP (يُحفظ في meta حتى لا يُصفَّر عند إعادة التشغيل)
function libyaDayKey(now = Date.now()) {
  return new Date(now + 2 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
function dailyCount(ip, now = Date.now()) {
  const d = state.meta && state.meta.daily;
  if (!d || d.day !== libyaDayKey(now)) return 0;
  return (d.counts && d.counts[hashIp(ip)]) || 0;
}
function bumpDaily(ip, now = Date.now()) {
  if (!state.meta || typeof state.meta !== "object") state.meta = {};
  const key = libyaDayKey(now);
  if (!state.meta.daily || state.meta.daily.day !== key) state.meta.daily = { day: key, counts: {} };
  const h = hashIp(ip);
  state.meta.daily.counts[h] = (state.meta.daily.counts[h] || 0) + 1;
}

// ---------- final stage: only finalists, one fixed team per session and IP ----------
const FINAL_SWITCH_ERROR = "ما تقدرش تبدّل منتخبك في النهائي";
function finalSidKey(sid) {
  return crypto.createHmac("sha256", SESSION_SECRET).update("final-sid:" + String(sid)).digest("hex").slice(0, 24);
}
function finalCountries(br) {
  const f = br && br.final;
  const ids = f ? [f.a, f.b].filter(Boolean).map((c) => c.id) : [];
  return ids.sort((a, b) => (a === "om" ? -1 : b === "om" ? 1 : 0));
}
// Finalists are determined by completed earlier stages; avoid scanning the whole ledger on every request.
let cachedFinal = null, cachedFinalAt = 0;
function currentFinalCountries() {
  const info = stageInfo();
  if (info.stage !== "final") return null;
  if (!cachedFinal || Date.now() - cachedFinalAt > 30000) {
    cachedFinal = finalCountries(bracket(computeStats(), info));
    cachedFinalAt = Date.now();
  }
  return cachedFinal;
}
function finalLocks(allowed) {
  if (!state.meta || typeof state.meta !== "object") state.meta = {};
  const existing = state.meta.finalCountryLocks;
  if (existing && existing.startsAt === START && existing.sids && existing.ips) return existing;
  const locks = { startsAt: START, sids: {}, ips: {} };
  const begin = START + 6 * DAY, end = START + 7 * DAY;
  const history = [];
  for (const e of (Array.isArray(state.meta.telemetry) ? state.meta.telemetry : [])) {
    if (e && e.t >= begin && e.t < end && e.ip && allowed.includes(e.country)) history.push({ t: e.t, kind: "ips", key: e.ip, country: e.country });
  }
  // telemetry stores only a shortened sid; rounds retain the full session id.
  for (const r of state.rounds) {
    if (r && r.t >= begin && r.t < end && r.sid && allowed.includes(r.country)) history.push({ t: r.t, kind: "sids", key: finalSidKey(r.sid), country: r.country });
  }
  history.sort((a, b) => a.t - b.t);
  for (const h of history) if (!Object.prototype.hasOwnProperty.call(locks[h.kind], h.key)) locks[h.kind][h.key] = h.country;
  state.meta.finalCountryLocks = locks;
  save();
  return locks;
}
function currentFinalLock(req, allowed) {
  const locks = finalLocks(allowed);
  const sid = readSignedSid(req);
  const bySid = sid ? locks.sids[finalSidKey(sid)] : null;
  // IP locks are not enforced: mobile carriers share one IP among many strangers.
  void bySid; // team lock removed at owner's request: players choose freely.
  return null;
}
function checkFinalCountry(req, res, sid, country, bind = true) {
  const allowed = currentFinalCountries();
  if (!allowed) return true;
  if (typeof country !== "string" || !allowed.includes(country)) {
    const names = allowed.map((id) => CMAP[id].name).join(" و");
    res.status(403).json({ error: "في النهائي يمكنك اللعب لمنتخبي " + names + " فقط", finalCountryOnly: true });
    return false;
  }
  const locks = finalLocks(allowed);
  const sk = finalSidKey(sid), ik = hashIp(getIp(req));
  const a = locks.sids[sk], b = locks.ips[ik];
  if (bind && (!a || b !== country)) {
    if (!a) locks.sids[sk] = country;
    locks.ips[ik] = country;
    save();
  }
  return true;
}

// ---------- app ----------
const app = express();
app.set("trust proxy", process.env.RENDER ? 1 : false);
app.use(sessionCookieMiddleware);
app.use(express.json({ limit: "120kb" }));
app.use(express.static(path.join(__dirname, "public"), { maxAge: "5m" }));

app.get("/healthz", (req, res) => res.status(200).send("OK"));
app.get("/api/storage", async (req, res) => {
  let dbLog = null;
  if (RESTORE) {
    if (pgPool && storageBackend === "postgres") {
      try { const r = await pgPool.query("SELECT (SELECT count(*)::int FROM " + V2_LOG + ") AS n, jsonb_array_length(rounds) AS m, updated_at FROM " + V2_STATE + " WHERE id = 1"); if (r.rows[0]) dbLog = { logEntries: r.rows[0].n, rounds: r.rows[0].m, updatedAt: r.rows[0].updated_at }; } catch (e) { dbLog = { error: "query failed" }; }
    }
    let jordanPointsRestore = null;
    if (pgPool && storageBackend === "postgres") {
      try { jordanPointsRestore = await jordanRestoreStatus(pgPool); }
      catch (e) { jordanPointsRestore = { error: "query failed" }; }
    }
    let omanCleanup = null;
    if (pgPool && storageBackend === "postgres") {
      try {
        const r = await pgPool.query("SELECT record FROM " + OMAN_CLEANUP_AUDIT + " WHERE id = $1", [OMAN_CLEANUP_KEY]);
        if (r.rows[0]) {
          omanCleanup = omanCleanupSummary(r.rows[0].record);
          const a = await pgPool.query("SELECT uid, t, day, c, pts, r FROM " + V2_LOG + " WHERE uid = $1", [OMAN_CLEANUP_UID]);
          omanCleanup.persistedAdjustment = a.rows[0] ? { ...a.rows[0], t: Number(a.rows[0].t) } : null;
        }
      } catch (e) { omanCleanup = { error: "query failed" }; }
    }
    let syriaCleanup = null;
    if (pgPool && storageBackend === "postgres") {
      try {
        syriaCleanup = {};
        for (const target of SYRIA_CLEANUP_TARGETS) {
          const r = await pgPool.query("SELECT record FROM " + OMAN_CLEANUP_AUDIT + " WHERE id = $1", [target.key]);
          const summary = r.rows[0] ? syriaCleanupSummary(r.rows[0].record) : null;
          if (summary) {
            const a = await pgPool.query("SELECT uid, t, day, c, pts, r FROM " + V2_LOG + " WHERE uid = $1", [target.uid]);
            summary.persistedAdjustment = a.rows[0] ? { ...a.rows[0], t: Number(a.rows[0].t) } : null;
          }
          syriaCleanup[target.id] = summary;
        }
      } catch (e) { syriaCleanup = { error: "query failed" }; }
    } else if (!DATABASE_URL && state.meta && state.meta.migrations) {
      syriaCleanup = Object.fromEntries(SYRIA_CLEANUP_TARGETS.map((t) => [t.id, syriaCleanupSummary(state.meta.migrations[t.key])]));
    }
    const roundTelemetry = await roundTelemetryStatus();
    return res.json({ backend: storageBackend, databaseConfigured: Boolean(DATABASE_URL), schema: storageBackend === "postgres" ? PG_SCHEMA : null, memory: { logEntries: state.log.length, rounds: state.rounds.length }, db: dbLog, restoredFrom: RESTORE.cutoff, jordanPointsRestore, omanCleanup, syriaCleanup, roundTelemetry });
  }
  if (pgPool && storageBackend === "postgres") {
    try { const r = await pgPool.query(`SELECT jsonb_array_length(log) AS n, jsonb_array_length(rounds) AS m, updated_at FROM ${PG_SCHEMA}.state WHERE id = 1`); if (r.rows[0]) dbLog = { logEntries: r.rows[0].n, rounds: r.rows[0].m, updatedAt: r.rows[0].updated_at }; } catch (e) { dbLog = { error: "query failed" }; }
  }
  res.json({ backend: storageBackend, databaseConfigured: Boolean(DATABASE_URL), schema: storageBackend === "postgres" ? PG_SCHEMA : null, memory: { logEntries: state.log.length, rounds: state.rounds.length }, db: dbLog });
});

app.get("/api/tournament", (req, res) => {
  const payload = tournamentPayload();
  if (payload.info.stage === "final") {
    const allowed = finalCountries(payload.bracket);
    payload.countrySelection = { restricted: true, allowed, lockedCountry: currentFinalLock(req, allowed) };
  } else payload.countrySelection = { restricted: false };
  res.set("Cache-Control", "no-store");
  res.json(payload);
});

// تثبيت المنتخب عند اختيار العلم في النهائي
app.post("/api/choose-country", (req, res) => {
  if (rejectAutoBanned(req, res)) return;
  const blockWhy = botBlockReason(req, null);
  if (blockWhy) return res.status(403).json({ error: "التشغيل الآلي غير مسموح في المسابقة", blocked: true });
  const sessionId = requireSession(req, res);
  if (!sessionId) return;
  const { country } = req.body || {};
  if (typeof country !== "string" || !Object.prototype.hasOwnProperty.call(CMAP, country)) return res.status(400).json({ error: "اختر دولتك أولاً" });
  if (stageInfo().stage !== "final") return res.json({ restricted: false, country });
  if (!checkFinalCountry(req, res, sessionId, country, true)) return;
  res.json({ restricted: true, lockedCountry: country });
});
app.get("/api/categories", (req, res) => {
  const counts = categoryCounts();
  res.json({ categories: CATEGORIES.map((c) => ({ ...c, count: counts[c.id] })), total: BANK.length });
});

function requireAdmin(req, res) {
  const expected = String(process.env.ADMIN_TOKEN || "").trim();
  const got = String(req.headers["x-admin-token"] || "").trim();
  if (!expected || !got) { res.status(404).end(); return false; }
  const a = Buffer.from(got), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) { res.status(404).end(); return false; }
  return true;
}

app.get("/api/admin/round-telemetry", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const from = req.query.from === undefined ? 0 : Number(req.query.from);
    const to = req.query.to === undefined ? Date.now() : Number(req.query.to);
    const limit = Math.min(1000, Math.max(1, Number(req.query.limit) || 500));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    if (![from, to, limit, offset].every(Number.isSafeInteger) || from < 0 || to < from) return res.status(400).json({ error: "invalid range" });
    let rows;
    if (RESTORE && pgPool && storageBackend === "postgres") {
      const r = await pgPool.query("SELECT uid, t, data FROM " + ROUND_TELEMETRY +
        " WHERE t >= $1 AND t <= $2 ORDER BY t, uid LIMIT $3 OFFSET $4", [from, to, limit + 1, offset]);
      rows = r.rows.map(decodeRoundTelemetry);
    } else if (!DATABASE_URL) {
      rows = readLocalRoundTelemetry().filter((e) => e.t >= from && e.t <= to).sort((a, b) => a.t - b.t).slice(offset, offset + limit + 1);
    } else return res.status(503).json({ error: "retained telemetry unavailable" });
    res.set("Cache-Control", "no-store");
    res.json({ rounds: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null });
  } catch (e) {
    res.status(503).json({ error: "retained telemetry unavailable" });
  }
});

app.get("/api/admin/dump", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const info = stageInfo();
  const stats = computeStats();
  res.json({
    dumpedAt: new Date().toISOString(),
    storageBackend,
    info,
    stats,
    bracket: bracket(stats, info),
    logCount: state.log.length,
    roundsCount: state.rounds.length,
    log: state.log,
    rounds: state.rounds,
    meta: state.meta,
  });
});

app.post("/api/admin/cleanup-bots", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { migrationKey, removeUids, adjustment, purgeBotRounds } = req.body || {};
    if (!migrationKey || typeof migrationKey !== "string") return res.status(400).json({ error: "migrationKey required" });
    if (!state.meta || typeof state.meta !== "object") state.meta = {};
    if (!state.meta.migrations || typeof state.meta.migrations !== "object") state.meta.migrations = {};
    if (state.meta.migrations[migrationKey]) {
      return res.json({ alreadyApplied: true, migration: state.meta.migrations[migrationKey], stats: computeStats() });
    }
    const before = computeStats();
    let deletedFromMem = 0;
    let deletedFromDb = 0;
    const validUids = [];
    if (Array.isArray(removeUids) && removeUids.length) {
      const uidSet = new Set(removeUids.map(String));
      const kept = [];
      for (const e of state.log) {
        if (e && uidSet.has(e.u) && e.c === "jo" && e.day === 6) {
          validUids.push(e.u);
          persisted.delete(e.u);
          deletedFromMem++;
        } else {
          kept.push(e);
        }
      }
      state.log = kept;
      if (validUids.length && pgPool && storageBackend === "postgres" && RESTORE) {
        const dr = await pgPool.query("DELETE FROM " + V2_LOG + " WHERE c = 'jo' AND day = 6 AND uid = ANY($1::text[])", [validUids]);
        deletedFromDb = dr.rowCount || 0;
      }
    }
    let adjustmentApplied = null;
    if (adjustment && typeof adjustment === "object") {
      const pts = Math.trunc(Number(adjustment.pts));
      const uid = String(adjustment.uid || ("adj_" + migrationKey));
      if (adjustment.c !== "jo" || adjustment.day !== 6 || !Number.isFinite(pts) || pts >= 0) {
        return res.status(400).json({ error: "adjustment must target jo day 6 with negative pts" });
      }
      if (!state.log.some((e) => e && e.u === uid)) {
        const entry = { t: Date.now(), day: 6, c: "jo", pts, r: "adjust", correct: 0, u: uid };
        state.log.push(entry);
        adjustmentApplied = entry;
      }
    }
    let removedRoundsCount = 0;
    if (purgeBotRounds) {
      const beforeR = state.rounds.length;
      state.rounds = state.rounds.filter((r) => !isBotRound(r));
      removedRoundsCount = beforeR - state.rounds.length;
    }
    const after = computeStats();
    state.meta.migrations[migrationKey] = {
      at: Date.now(),
      beforeJoSf: before.jo.sf,
      afterJoSf: after.jo.sf,
      deletedFromMem,
      deletedFromDb,
      adjustmentApplied,
      removedRoundsCount,
      reason: adjustment && adjustment.reason ? String(adjustment.reason) : null,
    };
    v2MetaDirty = true;
    saveToFile();
    if (pgPool && storageBackend === "postgres" && RESTORE) {
      await saveV2(true);
    } else if (pgPool && storageBackend === "postgres") {
      await writePostgres();
    }
    console.log("ADMIN_CLEANUP " + migrationKey + " " + JSON.stringify(state.meta.migrations[migrationKey]));
    res.json({
      ok: true,
      before: { sa: before.sa.sf, sy: before.sy.sf, om: before.om.sf, jo: before.jo.sf },
      after: { sa: after.sa.sf, sy: after.sy.sf, om: after.om.sf, jo: after.jo.sf },
      deletedFromMem,
      deletedFromDb,
      adjustmentApplied,
      removedRoundsCount,
    });
  } catch (e) {
    console.error("admin cleanup failed:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/play", (req, res) => {
  if (rejectAutoBanned(req, res)) return;
  const { country } = req.body || {};
  const rawNick = cleanNick(req.body && req.body.nickname);
  const blockWhy = botBlockReason(req, rawNick);
  if (blockWhy) {
    console.log("anticheat: blocked /api/play reason=" + blockWhy + " ipHash=" + hashIp(getIp(req)) + " country=" + String(country || ""));
    return res.status(403).json({ error: "التشغيل الآلي غير مسموح في المسابقة", blocked: true });
  }
  const sessionId = requireSession(req, res);
  if (!sessionId) return;
  if (!CMAP[country]) return res.status(400).json({ error: "اختر دولتك أولاً" });
  if (!checkFinalCountry(req, res, sessionId, country, false)) return;
  const nickname = cleanNick(req.body.nickname);
  const ip = getIp(req);
  const now = Date.now();

  // استئناف مباراة جارية
  const sess = sessions.get(sessionId);
  if (sess && sess.matchId && matches.has(sess.matchId)) {
    const m = matches.get(sess.matchId);
    const p = m.players.find((x) => x.sid === sessionId);
    advanceTimeouts(m); finalize(m);
    if (rejectAutoBanned(req, res, sessionId)) return;
    if (p && !m.finished) {
      if (!checkFinalCountry(req, res, sessionId, p.country, true)) return;
      return res.json({ status: "match", ...playerState(m, p), lockedCountry: stageInfo().stage === "final" ? country : null });
    }
  }
  const inQueue = queue.find((q) => q.sid === sessionId && !q.matchId);
  if (inQueue) {
    if (!checkFinalCountry(req, res, sessionId, inQueue.country, true)) return;
    inQueue.lastSeen = now;
    return res.json({ status: "waiting" });
  }

  const lastS = sess ? sess.lastStart || 0 : 0;
  const lastI = ipLast.get(ip) || 0;
  const wait = Math.max(COOLDOWN_MS - (now - lastS), COOLDOWN_MS - (now - lastI));
  if (wait > 0) return res.status(429).json({ error: "انتظر قليلاً قبل المباراة التالية", retryAfterMs: wait });
  const hourly = (sessionHourly.get(sessionId) || []).filter((t) => now - t < 3600000);
  if (hourly.length >= HOURLY_SESSION_CAP) {
    const retry = 3600000 - (now - hourly[0]);
    return res.status(429).json({ error: "وصلت الحد (" + HOURLY_SESSION_CAP + " مباراة في الساعة). ارجع بعد " + Math.ceil(retry / 60000) + " دقيقة", retryAfterMs: retry });
  }

  if (!checkFinalCountry(req, res, sessionId, country, true)) return;
  sessions.set(sessionId, { ...(sess || {}), lastStart: now, matchId: null });
  ipLast.set(ip, now);
  bumpDaily(ip, now);
  hourly.push(now); sessionHourly.set(sessionId, hourly);
  if (sessionHourly.size > 50000) for (const [k, v] of sessionHourly) if (!v.length || now - v[v.length - 1] > 3600000) sessionHourly.delete(k);
  save();
  queue.push({ sid: sessionId, country, nickname, ip, joinedAt: now, lastSeen: now, matchId: null, excludeIds: cleanExclude(req.body.excludeIds), category: cleanCategory(req.body.category) });
  tryMatchmake();
  res.json({ status: "waiting" });
});

app.get("/api/status", (req, res) => {
  // الجلسة من الكوكي الموقّع فقط؛ أي sid في الرابط يُتجاهل
  const sid = readSignedSid(req);
  if (autoBanned(sid, getIp(req))) {
    // Allow the player to view the finished result, but deny further play.
    const bannedSess = sid && sessions.get(sid);
    const bannedMatch = bannedSess && bannedSess.matchId && matches.get(bannedSess.matchId);
    const bannedPlayer = bannedMatch && bannedMatch.players.find((x) => x.sid === sid);
    if (bannedMatch && bannedPlayer && bannedMatch.finished) return res.json(playerState(bannedMatch, bannedPlayer));
    if (rejectAutoBanned(req, res, sid)) return;
  }
  if (!sid) return res.json({ status: "idle" });
  tryMatchmake();
  const q = queue.find((x) => x.sid === sid);
  if (q) {
    q.lastSeen = Date.now();
    if (!q.matchId) return res.json({ status: "waiting", waitedMs: Date.now() - q.joinedAt });
    const idx = queue.indexOf(q);
    if (idx >= 0) queue.splice(idx, 1);
    sessions.set(sid, { ...(sessions.get(sid) || {}), matchId: q.matchId });
  }
  const sess = sessions.get(sid);
  if (!sess || !sess.matchId || !matches.has(sess.matchId)) return res.json({ status: "idle" });
  const m = matches.get(sess.matchId);
  const p = m.players.find((x) => x.sid === sid);
  if (!p) return res.json({ status: "idle" });
  res.json(playerState(m, p));
});

app.post("/api/answer", (req, res) => {
  if (rejectAutoBanned(req, res)) return;
  const { index } = req.body || {};
  let { choice } = req.body || {};
  const blockWhyReq = botBlockReason(req, null);
  if (blockWhyReq) {
    console.log("anticheat: blocked /api/answer reason=" + blockWhyReq + " ipHash=" + hashIp(getIp(req)));
    return res.status(403).json({ error: "التشغيل الآلي غير مسموح في المسابقة", blocked: true });
  }
  const sessionId = requireSession(req, res);
  if (!sessionId) return;
  const sess = sessions.get(sessionId);
  if (!sess || !sess.matchId || !matches.has(sess.matchId)) return res.status(404).json({ error: "لا توجد مباراة" });
  const m = matches.get(sess.matchId);
  const p = m.players.find((x) => x.sid === sessionId);
  if (!p) return res.status(404).json({ error: "لا توجد مباراة" });
  const blockWhyNick = botBlockReason(req, p.nickname);
  if (blockWhyNick) {
    console.log("anticheat: blocked /api/answer reason=" + blockWhyNick + " ipHash=" + hashIp(getIp(req)));
    return res.status(403).json({ error: "التشغيل الآلي غير مسموح في المسابقة", blocked: true });
  }
  advanceTimeouts(m);
  if (p.done || m.finished) return res.json(playerState(m, p));
  if (index !== p.idx) return res.json(playerState(m, p));
  if (!p.qStart) p.qStart = Date.now();
  const elapsed = Date.now() - p.qStart;
  if (Number.isInteger(choice) && choice >= 0 && choice < BANK[m.qids[p.idx]][1].length) p.idleAttempted = true;
  choice = Number.isInteger(choice) ? choice : -1;
  if (elapsed > QUESTION_MS + GRACE_MS) choice = -1;
  // رفض الإجابات الأسرع من الحد البشري (لا تُحتسب ولا ينتقل السؤال)
  if (choice !== -1 && elapsed < MIN_ANSWER_MS) {
    p.rejectedFast = (p.rejectedFast || 0) + 1;
    console.log("anticheat: rejected fast answer country=" + p.country + " nick=" + JSON.stringify(p.nickname) + " elapsed=" + elapsed + "ms");
    return res.status(422).json({ error: FAST_ERROR, tooFast: true, retryAfterMs: MIN_ANSWER_MS - elapsed });
  }
  const answeredIdx = p.idx;
  const fb = recordAnswer(m, p, choice, Math.min(elapsed, QUESTION_MS));
  if (fb && p.done) p.idleClientEnd = Date.now();
  // الإجابة الصحيحة للسؤال الذي سُجّلت إجابته للتو فقط (للعرض بعد الإجابة، لا تؤثر على النقاط)
  if (fb) fb.correctIndex = correctChoice(m, answeredIdx);
  finalize(m);
  res.json({ feedback: fb, timedOut: choice === -1, ...playerState(m, p) });
});

// تنظيف دوري
setInterval(() => {
  const now = Date.now();
  tryMatchmake();
  for (const [id, m] of matches) {
    advanceTimeouts(m); finalize(m);
    if (now - m.createdAt > 30 * 60 * 1000) matches.delete(id);
  }
  for (const [ip, t] of ipLast) if (now - t > 10 * 60 * 1000) ipLast.delete(ip);
  for (const [sid, s] of sessions) if (now - (s.lastStart || 0) > 60 * 60 * 1000) sessions.delete(sid);
}, 1000).unref();

// ---------- one-time migrations ----------
function kmSummary() {
  const st = computeStats().km;
  return { points: st.total, wins: st.wins, draws: st.draws, losses: st.losses, matches: st.matches, correct: st.correct };
}
function analyzeState() {
  const log = state.log;
  const byCountry = {};
  for (const e of log) {
    if (!e || !e.c) continue;
    const b = byCountry[e.c] || (byCountry[e.c] = { own: 0, ownWin: 0, ownDraw: 0, ownLoss: 0, ghostWin: 0, ghostDraw: 0, ownCorrectHist: [0, 0, 0, 0, 0, 0], own5Wins: 0 });
    if (e.ghost) { if (e.r === "win") b.ghostWin++; else if (e.r === "draw") b.ghostDraw++; }
    else {
      b.own++;
      if (e.r === "win") b.ownWin++; else if (e.r === "draw") b.ownDraw++; else b.ownLoss++;
      const c = Math.max(0, Math.min(5, e.correct || 0));
      b.ownCorrectHist[c]++;
      if (c === 5 && e.r === "win") b.own5Wins++;
    }
  }
  const roundsBy = {};
  for (const r of state.rounds) {
    const k = r.country + "|" + String(r.nickname || "");
    const b = roundsBy[k] || (roundsBy[k] = { n: 0, fast: 0, perfect: 0, minMs: Infinity, used: 0 });
    b.n++; if (r.totalMs < MIN_ROUND_MS) b.fast++; if (r.correct === 5) b.perfect++; b.minMs = Math.min(b.minMs, r.totalMs); b.used += r.used || 0;
  }
  // توزيع زمني لإدخالات جزر القمر (لكل ساعة)
  const kmHours = {};
  for (const e of log) {
    if (!e || e.c !== "km") continue;
    const h = new Date((e.t || 0) + 2 * 3600 * 1000).toISOString().slice(0, 13);
    const b = kmHours[h] || (kmHours[h] = { ownWin: 0, ownLoss: 0, ownOther: 0, ghost: 0, own5: 0 });
    if (e.ghost) b.ghost++;
    else if (e.r === "win") b.ownWin++; else if (e.r === "loss") b.ownLoss++; else b.ownOther++;
    if (!e.ghost && e.correct === 5) b.own5++;
  }
  const kanha = state.rounds.filter((r) => /kanha/i.test(String(r.nickname || ""))).map((r) => ({ country: r.country, nickname: r.nickname, correct: r.correct, totalMs: r.totalMs, used: r.used, perQ: (r.perQ || []).map((x) => x.ms) }));
  return { logLen: log.length, roundsLen: state.rounds.length, km: kmSummary(), byCountry, roundsBy, kmHours, kanha };
}
function runMigrations() {
  if (!state.meta || typeof state.meta !== "object") state.meta = {};
  if (!state.meta.migrations || typeof state.meta.migrations !== "object") state.meta.migrations = {};
  const mig = state.meta.migrations;
  if (!mig.audit_20261226) {
    try { console.log("AUDIT_20261226 " + JSON.stringify(analyzeState())); } catch (e) { console.error("audit failed:", e.message); }
    mig.audit_20261226 = { at: Date.now() };
    save();
  }
  if (!mig.audit2_20261226) {
    const mins = {};
    for (const e of state.log) {
      if (!e || e.c !== "km") continue;
      const iso = new Date((e.t || 0) + 2 * 3600 * 1000).toISOString();
      const k = iso.slice(0, 16);
      const b = mins[k] || (mins[k] = { ow: 0, ol: 0, g: 0, c5: 0, pts: 0 });
      if (e.ghost) b.g++; else if (e.r === "win") b.ow++; else if (e.r === "loss") b.ol++;
      if (!e.ghost && e.correct === 5) b.c5++;
      b.pts += e.pts || 0;
    }
    const kmRounds = state.rounds.filter((r) => r.country === "km").map((r) => ({ n: r.nickname, correct: r.correct, totalMs: r.totalMs, used: r.used, t: new Date((r.t || 0) + 2 * 3600 * 1000).toISOString().slice(0, 19) }));
    const fastRounds = state.rounds.filter((r) => r.totalMs < MIN_ROUND_MS).length;
    console.log("AUDIT2_20261226 " + JSON.stringify({ mins, kmRounds, fastRounds }));
    mig.audit2_20261226 = { at: Date.now() };
    save();
  }
  if (!mig.cleanup_comoros_bots_20261226) {
    // تنظيف لمرة واحدة: بوت kanha-test لعب باسم جزر القمر يوم 26 ديسمبر 2026 بين 07:14 و07:22 بتوقيت ليبيا
    // (1046 فوزاً بنتيجة 5/5 خلال دقائق)، ثم منحت جولاته المسجلة جزرَ القمر انتصارات "شبح" حتى 07:57.
    const BOT_OWN_FROM = Date.parse("2026-12-26T07:14:00+02:00");
    const BOT_OWN_TO = Date.parse("2026-12-26T07:23:00+02:00");
    const BOT_GHOST_FROM = Date.parse("2026-12-26T07:20:00+02:00");
    const BOT_GHOST_TO = Date.parse("2026-12-26T07:58:00+02:00");
    const before = kmSummary();
    const removedLog = [];
    const kept = [];
    for (const e of state.log) {
      let drop = false;
      if (e && e.c === "km") {
        const t = e.t || 0;
        if (!e.ghost && e.r === "win" && e.correct === 5 && t >= BOT_OWN_FROM && t < BOT_OWN_TO) drop = true;
        if (e.ghost && e.r === "win" && t >= BOT_GHOST_FROM && t < BOT_GHOST_TO) drop = true;
      }
      if (drop) removedLog.push(e); else kept.push(e);
    }
    const removedRounds = state.rounds.filter((r) => isBotRound(r));
    state.log = kept;
    state.rounds = state.rounds.filter((r) => !isBotRound(r));
    const after = kmSummary();
    const removedOwn = removedLog.filter((e) => !e.ghost).length;
    const removedGhost = removedLog.filter((e) => e.ghost).length;
    mig.cleanup_comoros_bots_20261226 = {
      at: Date.now(), before, after, removedOwn, removedGhost, removedRounds: removedRounds.length,
      backupLog: removedLog, backupRounds: removedRounds,
    };
    console.log("CLEANUP_COMOROS_20261226 " + JSON.stringify({ before, after, removedOwn, removedGhost, removedRounds: removedRounds.length, logLen: state.log.length, roundsLen: state.rounds.length }));
    save();
  }
}

async function main() {
  if (RESTORE) {
    loadFromFile();
    if (DATABASE_URL) {
      // قاعدة البيانات قد تتأخر ثواني بعد الخادم عند الاستئناف، فنحاول عدة مرات ثم نواصل المحاولة في الخلفية
      await connectV2(Number(process.env.PG_INIT_ATTEMPTS) || 8, false);
      if (storageBackend !== "postgres") console.error("postgres unavailable, using JSON file and retrying in background");
      setInterval(() => { if (storageBackend === "postgres") writeV2(); else connectV2(1, true); }, 15000).unref();
    } else console.log("storage: json file (DATABASE_URL not set), restored baseline");
  } else if (DATABASE_URL) {
    try { await initPostgres(); }
    catch (e) {
      console.error("postgres init failed, falling back to JSON file:", e.message);
      pgPool = null; storageBackend = "json";
      loadFromFile();
    }
  } else {
    loadFromFile();
    console.log("storage: json file (DATABASE_URL not set)");
  }
  runMigrations();
  // Local JSON mode only. Production never deducts points from a fallback file.
  if (!DATABASE_URL && !state.meta.migrations[OMAN_CLEANUP_KEY]) {
    for (const e of state.log) entryUid(e);
    let record = planOmanCleanup(state.log, state.meta);
    if (record.status !== "applied") {
      try {
        const archived = mergeRetainedTelemetry(readLocalRoundTelemetry(), state.meta.telemetry);
        const candidate = planOmanCleanup(state.log, { telemetry: archived });
        if (candidate.status === "applied") record = { ...candidate, source: "retained round telemetry" };
      } catch (e) { console.error("round telemetry read failed:", e.message); }
    }
    state.meta.migrations[OMAN_CLEANUP_KEY] = record;
    if (record.adjustment) state.log.push(record.adjustment);
    statsCache = null;
    save();
    console.log("OMAN_CLEANUP_20261231 " + JSON.stringify(omanCleanupSummary(record)));
  }
  if (!DATABASE_URL && SYRIA_CLEANUP_TARGETS.some((t) => !state.meta.migrations[t.key])) {
    for (const e of state.log) entryUid(e);
    const previous = [];
    for (const rec of Object.values(state.meta.migrations))
      if (rec && rec.status === "applied" && Array.isArray(rec.entries)) previous.push(...rec.entries);
    let localAlternatives = null;
    for (const target of SYRIA_CLEANUP_TARGETS) {
      if (state.meta.migrations[target.key] || state.log.some((e) => e && e.u === target.uid)) continue;
      if (!localAlternatives) {
        try {
          const archived = mergeRetainedTelemetry(readLocalRoundTelemetry(), state.meta.telemetry);
          localAlternatives = archived.length ? [{ source: "retained round telemetry", telemetry: archived }] : [];
        } catch (e) { console.error("round telemetry read failed:", e.message); localAlternatives = []; }
      }
      const record = planSyriaWithFallback(state.log, state.meta, target, localAlternatives, previous);
      state.meta.migrations[target.key] = record;
      if (record.adjustment) state.log.push(record.adjustment);
      if (record.status === "applied") previous.push(...record.entries);
      console.log("SYRIA_CLEANUP_20261231 " + target.id + " " + JSON.stringify(syriaCleanupSummary(record)));
    }
    statsCache = null;
    save();
  }
  app.listen(PORT, "0.0.0.0", () => console.log("arab-quiz-cup listening on " + PORT));
}
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, async () => { await flushPostgres(); process.exit(0); });
}
main();
