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
    fs.writeFileSync(tmp, JSON.stringify(state));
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
    saveToFile();
    if (pgPool && storageBackend === "postgres") writePostgres();
  }, 500);
}
async function flushPostgres() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; saveToFile(); }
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
function computeStats() {
  const s = emptyStats();
  for (const e of state.log) {
    const st = s[e.c];
    if (!st) continue;
    const k = dayStage(e.day);
    if (k) st[k] += e.pts;
    st.total += e.pts;
    st.matches += 1;
    st.correct += e.correct || 0;
    if (e.r === "win") st.wins++; else if (e.r === "draw") st.draws++; else st.losses++;
  }
  return s;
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

function pickQuestions(sid, excludeIds) {
  const recent = new Set(recentBySession.get(sid) || []);
  const idx = BANK.map((_, i) => i);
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
  const chosen = [];
  for (let n = 0; n < QUESTIONS_PER_MATCH; n++) {
    const r = Math.random();
    const want = r < 0.10 ? "e" : r < 0.65 ? "m" : "h";
    const order = want === "e" ? ["e", "m", "h"] : want === "m" ? ["m", "h", "e"] : ["h", "m", "e"];
    let pick = -1;
    for (const d of order) {
      pick = fresh.find((i) => !chosen.includes(i) && diff(i) === d);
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

function createMatch(mode, players, opponentMeta, excludeIds) {
  const { qids, orders } = pickQuestions(players[0].sid, excludeIds);
  const m = {
    id: rid(), mode, qids, orders, createdAt: Date.now(), players,
    opponent: opponentMeta || null, finished: false, result: null, scored: false,
  };
  matches.set(m.id, m);
  for (const p of players) sessions.set(p.sid, { ...(sessions.get(p.sid) || {}), matchId: m.id });
  return m;
}

function pickAsyncOpponent(country, sid) {
  const pool = state.rounds.filter((r) => r.country !== country && r.sid !== sid && (r.used || 0) < 3 && !isBotRound(r));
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
  const opp = pickAsyncOpponent(entry.country, entry.sid);
  return createMatch("async", [p], opp, entry.excludeIds || []);
}

function tryMatchmake() {
  const now = Date.now();
  // إزالة المنتظرين الذين توقفوا عن الاستعلام
  for (let i = queue.length - 1; i >= 0; i--) if (now - queue[i].lastSeen > 6000) queue.splice(i, 1);
  for (let i = 0; i < queue.length; i++) {
    const a = queue[i];
    if (a.matchId) continue;
    const j = queue.findIndex((b, k) => k !== i && !b.matchId && b.country !== a.country && b.sid !== a.sid);
    if (j >= 0) {
      const b = queue[j];
      const union = [...new Set([...(a.excludeIds || []), ...(b.excludeIds || [])])];
      const m = createMatch("live", [newPlayer(a.sid, a.country, a.nickname, a.ip), newPlayer(b.sid, b.country, b.nickname, b.ip)], null, union);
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
  if (p.idx >= QUESTIONS_PER_MATCH) p.done = true;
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
  if (p.totalMs < MIN_ROUND_MS) return "round_under_" + MIN_ROUND_MS + "ms";
  if (answered.length >= 3 && answered.some((a) => a.ms < MIN_ANSWER_MS)) return "answer_under_" + MIN_ANSWER_MS + "ms";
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
  });
  state.meta.telemetry = list.slice(-1000);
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
    recordTelemetry(p, m, res, p.voided, p.voidReason);
    if (p.voided) {
      console.log("anticheat: voided round country=" + p.country + " nick=" + JSON.stringify(p.nickname) + " correct=" + p.correct + " totalMs=" + p.totalMs + " reason=" + p.voidReason);
      continue;
    }
    if (day <= 7) state.log.push({ t: Date.now(), day, c: p.country, pts, r: res.r, correct: p.correct });
    // تسجيل الجولة كخصم مسجل لاحقاً
    state.rounds.push({ sid: p.sid, country: p.country, nickname: p.nickname, correct: p.correct, totalMs: p.totalMs, perQ: p.answers.map((x) => ({ ok: x.ok, ms: x.ms })), used: 0, t: Date.now() });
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
  save();
}

function playerState(m, p) {
  advanceTimeouts(m);
  finalize(m);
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
        voidMessage: res.voided ? "لم تُحتسب هذه الجولة: زمن الإجابات أسرع من الحد البشري الطبيعي." : null,
      },
    };
  }
  if (p.done) return { ...base, status: "waiting_opponent" };
  if (!p.qStart) p.qStart = Date.now();
  return { ...base, status: "playing", question: questionView(m, p.idx), remainingMs: Math.max(0, QUESTION_MS - (Date.now() - p.qStart)) };
}

// req.ip يحترم trust proxy: على Render (خلف بروكسي واحد) هو IP العميل الحقيقي الذي أضافه البروكسي،
// ولا يمكن تزويره بترويسة X-Forwarded-For يرسلها العميل. محلياً لا نثق بأي بروكسي.
function getIp(req) {
  return req.ip || req.socket.remoteAddress || "unknown";
}
let ipDiagLeft = process.env.RENDER ? 60 : 0;
function ipDiag(req) {
  if (ipDiagLeft <= 0) return;
  ipDiagLeft--;
  const xff = String(req.headers["x-forwarded-for"] || "").split(",").map((x) => x.trim()).filter(Boolean);
  const cf = req.headers["cf-connecting-ip"];
  const tag = (v) => (v ? hashIp(v) : null);
  console.log("IPDIAG " + JSON.stringify({ spoofAt: xff.map((x) => /^8\.8\.4\./.test(x) ? 1 : 0), cfSpoof: /^8\.8\.4\./.test(String(cf || "")) ? 1 : 0, xffLen: xff.length, xffHashes: xff.map(tag), cf: tag(cf), trueClient: tag(req.headers["true-client-ip"]), reqIp: tag(req.ip), sock: tag(req.socket.remoteAddress) }));
}
function validSid(s) { return typeof s === "string" && /^[a-zA-Z0-9-]{8,64}$/.test(s); }

// ---------- anti-cheat helpers ----------
function isBotRound(r) {
  if (!r) return true;
  if (/kanha/i.test(String(r.nickname || ""))) return true;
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

// ---------- app ----------
const app = express();
app.set("trust proxy", process.env.RENDER ? 1 : false);
app.use(sessionCookieMiddleware);
app.use(express.json({ limit: "120kb" }));
app.use(express.static(path.join(__dirname, "public"), { maxAge: "5m" }));

app.get("/healthz", (req, res) => res.status(200).send("OK"));
app.get("/api/storage", async (req, res) => {
  let dbLog = null;
  if (pgPool && storageBackend === "postgres") {
    try { const r = await pgPool.query(`SELECT jsonb_array_length(log) AS n, jsonb_array_length(rounds) AS m, updated_at FROM ${PG_SCHEMA}.state WHERE id = 1`); if (r.rows[0]) dbLog = { logEntries: r.rows[0].n, rounds: r.rows[0].m, updatedAt: r.rows[0].updated_at }; } catch (e) { dbLog = { error: "query failed" }; }
  }
  res.json({ backend: storageBackend, databaseConfigured: Boolean(DATABASE_URL), schema: storageBackend === "postgres" ? PG_SCHEMA : null, memory: { logEntries: state.log.length, rounds: state.rounds.length }, db: dbLog });
});

app.get("/api/tournament", (req, res) => res.json(tournamentPayload()));

app.post("/api/play", (req, res) => {
  const { country } = req.body || {};
  const sessionId = requireSession(req, res);
  if (!sessionId) return;
  if (!CMAP[country]) return res.status(400).json({ error: "اختر دولتك أولاً" });
  const nickname = cleanNick(req.body.nickname);
  ipDiag(req);
  const ip = getIp(req);
  const now = Date.now();

  // استئناف مباراة جارية
  const sess = sessions.get(sessionId);
  if (sess && sess.matchId && matches.has(sess.matchId)) {
    const m = matches.get(sess.matchId);
    const p = m.players.find((x) => x.sid === sessionId);
    advanceTimeouts(m); finalize(m);
    if (p && !m.finished) return res.json({ status: "match", ...playerState(m, p) });
  }
  const inQueue = queue.find((q) => q.sid === sessionId && !q.matchId);
  if (inQueue) { inQueue.lastSeen = now; return res.json({ status: "waiting" }); }

  const lastS = sess ? sess.lastStart || 0 : 0;
  const lastI = ipLast.get(ip) || 0;
  const wait = Math.max(COOLDOWN_MS - (now - lastS), COOLDOWN_MS - (now - lastI));
  if (wait > 0) return res.status(429).json({ error: "انتظر قليلاً قبل المباراة التالية", retryAfterMs: wait });
  if (dailyCount(ip, now) >= DAILY_MATCH_CAP) {
    return res.status(429).json({ error: "وصلت للحد اليومي من المباريات (" + DAILY_MATCH_CAP + " مباراة). عُد غداً!", dailyLimit: true, retryAfterMs: 60 * 60 * 1000 });
  }

  sessions.set(sessionId, { ...(sess || {}), lastStart: now, matchId: null });
  ipLast.set(ip, now);
  bumpDaily(ip, now);
  save();
  queue.push({ sid: sessionId, country, nickname, ip, joinedAt: now, lastSeen: now, matchId: null, excludeIds: cleanExclude(req.body.excludeIds) });
  tryMatchmake();
  res.json({ status: "waiting" });
});

app.get("/api/status", (req, res) => {
  // الجلسة من الكوكي الموقّع فقط؛ أي sid في الرابط يُتجاهل
  const sid = readSignedSid(req);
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
  const { index } = req.body || {};
  let { choice } = req.body || {};
  const sessionId = requireSession(req, res);
  if (!sessionId) return;
  const sess = sessions.get(sessionId);
  if (!sess || !sess.matchId || !matches.has(sess.matchId)) return res.status(404).json({ error: "لا توجد مباراة" });
  const m = matches.get(sess.matchId);
  const p = m.players.find((x) => x.sid === sessionId);
  if (!p) return res.status(404).json({ error: "لا توجد مباراة" });
  advanceTimeouts(m);
  if (p.done || m.finished) return res.json(playerState(m, p));
  if (index !== p.idx) return res.json(playerState(m, p));
  if (!p.qStart) p.qStart = Date.now();
  const elapsed = Date.now() - p.qStart;
  choice = Number.isInteger(choice) ? choice : -1;
  if (elapsed > QUESTION_MS + GRACE_MS) choice = -1;
  // رفض الإجابات الأسرع من الحد البشري (لا تُحتسب ولا ينتقل السؤال)
  if (choice !== -1 && elapsed < MIN_ANSWER_MS) {
    p.rejectedFast = (p.rejectedFast || 0) + 1;
    console.log("anticheat: rejected fast answer country=" + p.country + " nick=" + JSON.stringify(p.nickname) + " elapsed=" + elapsed + "ms");
    return res.status(422).json({ error: FAST_ERROR, tooFast: true, retryAfterMs: MIN_ANSWER_MS - elapsed });
  }
  const fb = recordAnswer(m, p, choice, Math.min(elapsed, QUESTION_MS));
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
  if (DATABASE_URL) {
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
  app.listen(PORT, "0.0.0.0", () => console.log("arab-quiz-cup listening on " + PORT));
}
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, async () => { await flushPostgres(); process.exit(0); });
}
main();
