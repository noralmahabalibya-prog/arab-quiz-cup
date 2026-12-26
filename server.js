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
let state = { log: [], rounds: [] };
let pgPool = null;
let storageBackend = "json";

function loadFromFile() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const loaded = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
      if (Array.isArray(loaded.log)) state.log = loaded.log;
      if (Array.isArray(loaded.rounds)) state.rounds = loaded.rounds;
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
  const r = await pgPool.query(`SELECT log, rounds FROM ${PG_SCHEMA}.state WHERE id = 1`);
  if (r.rows.length) {
    if (Array.isArray(r.rows[0].log)) state.log = r.rows[0].log;
    if (Array.isArray(r.rows[0].rounds)) state.rounds = r.rows[0].rounds;
  } else {
    // أول تشغيل: انقل أي بيانات موجودة في الملف المحلي إن وجدت
    loadFromFile();
    await pgPool.query(
      `INSERT INTO ${PG_SCHEMA}.state (id, log, rounds) VALUES (1, $1::jsonb, $2::jsonb) ON CONFLICT (id) DO NOTHING`,
      [JSON.stringify(state.log), JSON.stringify(state.rounds)]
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
      `INSERT INTO ${PG_SCHEMA}.state (id, log, rounds, updated_at) VALUES (1, $1::jsonb, $2::jsonb, now())
       ON CONFLICT (id) DO UPDATE SET log = EXCLUDED.log, rounds = EXCLUDED.rounds, updated_at = now()`,
      [JSON.stringify(state.log), JSON.stringify(state.rounds)]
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
        `INSERT INTO ${PG_SCHEMA}.state (id, log, rounds, updated_at) VALUES (1, $1::jsonb, $2::jsonb, now())
         ON CONFLICT (id) DO UPDATE SET log = EXCLUDED.log, rounds = EXCLUDED.rounds, updated_at = now()`,
        [JSON.stringify(state.log), JSON.stringify(state.rounds)]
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
  return { sid, country, nickname, ip, answers: [], idx: 0, qStart: null, done: false, correct: 0, totalMs: 0 };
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
  const pool = state.rounds.filter((r) => r.country !== country && r.sid !== sid && (r.used || 0) < 3);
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
  return { ok, correctIndex: ci };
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

function finalize(m) {
  if (m.finished) return;
  if (!m.players.every((p) => p.done)) return;
  m.finished = true;
  m.finishedAt = Date.now();
  const day = dayNow();
  const results = {};
  if (m.mode === "live") {
    const [a, b] = m.players;
    const ra = outcome(a.correct, a.totalMs, b.correct, b.totalMs);
    const rb = ra === "win" ? "loss" : ra === "loss" ? "win" : "draw";
    results[a.sid] = { r: ra, opp: { country: b.country, nickname: b.nickname, correct: b.correct, totalMs: b.totalMs, kind: "live" } };
    results[b.sid] = { r: rb, opp: { country: a.country, nickname: a.nickname, correct: a.correct, totalMs: a.totalMs, kind: "live" } };
  } else {
    const a = m.players[0];
    const o = m.opponent;
    const ra = outcome(a.correct, a.totalMs, o.correct, o.totalMs);
    results[a.sid] = { r: ra, opp: { country: o.country, nickname: o.nickname, correct: o.correct, totalMs: o.totalMs, kind: o.kind } };
  }
  for (const p of m.players) {
    const res = results[p.sid];
    const pts = res.r === "win" ? 10 : res.r === "draw" ? 3 : 0;
    res.points = pts;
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
        counted: dayNow() <= 7,
      },
    };
  }
  if (p.done) return { ...base, status: "waiting_opponent" };
  if (!p.qStart) p.qStart = Date.now();
  return { ...base, status: "playing", question: questionView(m, p.idx), remainingMs: Math.max(0, QUESTION_MS - (Date.now() - p.qStart)) };
}

function getIp(req) {
  const xf = req.headers["x-forwarded-for"];
  if (xf) return String(xf).split(",")[0].trim();
  return req.socket.remoteAddress || "unknown";
}
function validSid(s) { return typeof s === "string" && /^[a-zA-Z0-9-]{8,64}$/.test(s); }

// ---------- app ----------
const app = express();
app.set("trust proxy", true);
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
  const { sessionId, country } = req.body || {};
  if (!validSid(sessionId)) return res.status(400).json({ error: "جلسة غير صالحة" });
  if (!CMAP[country]) return res.status(400).json({ error: "اختر دولتك أولاً" });
  const nickname = cleanNick(req.body.nickname);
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

  sessions.set(sessionId, { ...(sess || {}), lastStart: now, matchId: null });
  ipLast.set(ip, now);
  queue.push({ sid: sessionId, country, nickname, ip, joinedAt: now, lastSeen: now, matchId: null, excludeIds: cleanExclude(req.body.excludeIds) });
  tryMatchmake();
  res.json({ status: "waiting" });
});

app.get("/api/status", (req, res) => {
  const sid = String(req.query.sid || "");
  if (!validSid(sid)) return res.status(400).json({ error: "جلسة غير صالحة" });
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
  const { sessionId, index } = req.body || {};
  let { choice } = req.body || {};
  if (!validSid(sessionId)) return res.status(400).json({ error: "جلسة غير صالحة" });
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
  app.listen(PORT, "0.0.0.0", () => console.log("arab-quiz-cup listening on " + PORT));
}
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, async () => { await flushPostgres(); process.exit(0); });
}
main();
