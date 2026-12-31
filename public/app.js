(() => {
  const $ = (id) => document.getElementById(id);
  const screens = ["home", "search", "match", "waitopp", "result"];
  function show(name) { screens.forEach((s) => { $("screen-" + s).hidden = s !== name; }); window.scrollTo(0, 0); }

  // الجلسة الآن كوكي موقّع من السيرفر (HttpOnly) يُرسل تلقائياً مع كل طلب
  try { localStorage.removeItem("aqc_sid"); } catch (e) {}
  const fallbackStore = {};
  const playerStore = {
    getItem(k) {
      if (Object.prototype.hasOwnProperty.call(fallbackStore, k)) return fallbackStore[k];
      try { return localStorage.getItem(k); } catch (e) { return null; }
    },
    setItem(k, v) {
      try { localStorage.setItem(k, v); delete fallbackStore[k]; }
      catch (e) { fallbackStore[k] = String(v); }
    },
    removeItem(k) {
      delete fallbackStore[k];
      try { localStorage.removeItem(k); } catch (e) {}
    }
  };
  let country = playerStore.getItem("aqc_country") || "";
  $("nick").value = playerStore.getItem("aqc_nick") || "";
  const CATS = [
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
  let category = "all";
  try { const saved = playerStore.getItem("aqc_category"); if (saved && CATS.some((c) => c.id === saved)) category = saved; } catch (e) {}
  function renderCategories() {
    const box = $("categories");
    if (!box) return;
    box.innerHTML = CATS.map((c) => '<button type="button" class="catbtn" role="radio" data-id="' + esc(c.id) + '"><span class="ci">' + c.icon + '</span><span class="cn">' + esc(c.label) + "</span></button>").join("");
    box.querySelectorAll(".catbtn").forEach((b) => b.addEventListener("click", () => {
      category = b.dataset.id;
      try { playerStore.setItem("aqc_category", category); } catch (e) {}
      updateCat();
    }));
    updateCat();
  }
  function updateCat() {
    const box = $("categories");
    if (!box) return;
    box.querySelectorAll(".catbtn").forEach((b) => { const on = b.dataset.id === category; b.classList.toggle("sel", on); b.setAttribute("aria-checked", on ? "true" : "false"); });
    const c = CATS.find((x) => x.id === category);
    $("catLabel").textContent = c ? "الفئة: " + c.label : "";
  }

  let T = null; // tournament payload
  let serverOffset = 0;
  let tab = "A";
  let pollTimer = null, tickTimer = null, qDeadline = 0, qRemainingAtFetch = 0, answered = false, curIndex = -1;

  const cmap = () => Object.fromEntries((T ? T.countries : []).map((c) => [c.id, c]));
  const cname = (id) => { const c = cmap()[id]; return c ? c.flag + " " + c.name : id; };

  function toast(msg) { const t = $("toast"); t.textContent = msg; t.hidden = false; clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), 2200); }
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  renderCategories();

  async function api(url, opts) {
    const r = await fetch(url, opts);
    let data = {};
    try { data = await r.json(); } catch (e) {}
    return { ok: r.ok, status: r.status, data };
  }

  let loadingTournament = false;
  let tournamentRetryTimer = null;
  let showingLoadError = false;
  async function loadTournament() {
    if (loadingTournament) return;
    loadingTournament = true;
    clearTimeout(tournamentRetryTimer);
    tournamentRetryTimer = null;
    try {
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timeout = controller ? setTimeout(() => controller.abort(), 12000) : null;
      let result;
      try {
        const opts = { cache: "no-store", credentials: "same-origin" };
        if (controller) opts.signal = controller.signal;
        result = await api("/api/tournament", opts);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
      const { ok, data } = result;
      if (!ok || !data || !data.info || !data.bracket) throw new Error("tournament unavailable");
      T = data;
      // A response started before a selection must not undo the selection.
      if (data.countrySelection && data.countrySelection.restricted && data.countrySelection.lockedCountry) {
        finalLocked = data.countrySelection.lockedCountry;
      }
      serverOffset = data.info.now - Date.now();
      renderCountries();
      renderHeader();
      renderStandings($("standingsCard"));
      if (showingLoadError) {
        showingLoadError = false;
        $("homeError").hidden = true;
      }
    } catch (e) {
      if (!T) {
        const err = $("homeError");
        if (err.hidden || showingLoadError) {
          err.textContent = "تأخر تحميل اللعبة، جارٍ إعادة المحاولة تلقائياً…";
          err.hidden = false;
          showingLoadError = true;
        }
      }
      tournamentRetryTimer = setTimeout(() => {
        tournamentRetryTimer = null;
        loadTournament();
      }, 3000 + Math.floor(Math.random() * 3000));
    } finally {
      loadingTournament = false;
    }
  }

  let finalLocked = "", choosingCountry = false;
  function finalRestricted() { return Boolean(T && T.info && T.info.stage === "final" && T.countrySelection && T.countrySelection.restricted); }
  function finalKey() { return "aqc_final_country_" + T.info.startsAt; }
  function remember(k, v) { try { if (v) playerStore.setItem(k, v); else playerStore.removeItem(k); } catch (e) {} }
  function lockFinalCountry(id) {
    if (!finalRestricted() || !T.countrySelection.allowed.includes(id)) return;
    finalLocked = id;
    country = id;
    remember(finalKey(), id);
    remember("aqc_country", id);
  }
  async function chooseCountry(id) {
    if (!finalRestricted()) {
      country = id;
      remember("aqc_country", id);
      updateSel();
      return;
    }
    let stored = "";
    try { stored = playerStore.getItem(finalKey()) || ""; } catch (e) {}
    if (!finalLocked && T.countrySelection.allowed.includes(stored)) lockFinalCountry(stored);
    if (finalLocked) {
      if (finalLocked !== id) toast("ما تقدرش تبدّل منتخبك في النهائي");
      renderCountries();
      return;
    }
    if (choosingCountry || !T.countrySelection.allowed.includes(id)) return;
    choosingCountry = true;
    const err = $("homeError");
    err.hidden = true;
    try {
      let r = await api("/api/choose-country", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ country: id }) });
      if (r.status === 401 && r.data.sessionReset) {
        r = await api("/api/choose-country", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ country: id }) });
      }
      if (r.ok && r.data.lockedCountry) lockFinalCountry(r.data.lockedCountry);
      else if (r.ok && !r.data.restricted) await loadTournament();
      else {
        if (r.data.lockedCountry) lockFinalCountry(r.data.lockedCountry);
        err.textContent = r.data.error || "حدث خطأ، حاول مرة أخرى";
        err.hidden = false;
      }
    } catch (e) {
      err.textContent = "تعذّر تثبيت المنتخب، حاول مرة أخرى";
      err.hidden = false;
    } finally {
      choosingCountry = false;
      renderCountries();
    }
  }
  function renderCountries() {
    const box = $("countries");
    const restricted = finalRestricted();
    let list = T.countries;
    if (restricted) {
      const allowed = T.countrySelection.allowed;
      const serverLock = T.countrySelection.lockedCountry;
      let stored = "";
      try { stored = playerStore.getItem(finalKey()) || ""; } catch (e) {}
      const locked = allowed.includes(serverLock) ? serverLock : allowed.includes(finalLocked) ? finalLocked : allowed.includes(stored) ? stored : "";
      if (locked) lockFinalCountry(locked);
      else {
        finalLocked = "";
        // الاختيار المحفوظ من مرحلة سابقة لا يثبت المنتخب في النهائي.
        if (country && !allowed.includes(country)) country = "";
      }
      list = allowed.filter((id) => !finalLocked || id === finalLocked).map((id) => cmap()[id]).filter(Boolean);
    } else finalLocked = "";
    const signature = (restricted ? "final:" : "all:") + list.map((c) => c.id).join(",");
    if (box.dataset.signature !== signature) {
      box.dataset.signature = signature;
      box.innerHTML = list.map((c) => '<button type="button" class="country" data-id="' + c.id + '"><span class="flag">' + c.flag + '</span><span class="nm">' + esc(c.name) + '</span></button>').join("");
    }
    updateSel();
  }
  $("countries").addEventListener("click", (e) => {
    const b = e.target.closest(".country");
    if (b && $("countries").contains(b)) chooseCountry(b.dataset.id);
  });
  function updateSel() {
    $("countries").querySelectorAll(".country").forEach((b) => b.classList.toggle("sel", b.dataset.id === country));
    const c = cmap()[country];
    if (finalRestricted()) {
      $("pickedLabel").textContent = finalLocked && c ? "منتخبك: " + c.name + " 🔒" : "اختر منتخبك، لا يمكنك تغييره بعد الاختيار";
    } else {
      $("pickedLabel").textContent = c ? "دولتك: " + c.flag + " " + c.name : "";
    }
  }

  function fmt(ms) {
    if (ms < 0) ms = 0;
    const s = Math.floor(ms / 1000);
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
    const p = (n) => String(n).padStart(2, "0");
    return (d > 0 ? d + "ي " : "") + p(h) + ":" + p(m) + ":" + p(ss);
  }
  function renderHeader() {
    if (!T) return;
    const info = T.info;
    $("stagePill").textContent = info.stage === "ended" ? "انتهت البطولة" : "اليوم " + info.day + " · " + info.stageName;
    const now = Date.now() + serverOffset;
    if (info.endsAt) {
      $("cdLabel").textContent = info.stage === "groups" ? "الوقت المتبقي على نهاية دور المجموعات" : "الوقت المتبقي على نهاية " + info.stageName;
      $("cdTime").textContent = fmt(info.endsAt - now);
    } else {
      $("cdLabel").textContent = "البطل";
      $("cdTime").textContent = T.bracket.champion ? T.bracket.champion.flag + " " + T.bracket.champion.name : "🏆";
    }
    $("cdDays").textContent = "البطولة أسبوع واحد: 4 أيام مجموعات ثم الأدوار الإقصائية";
    const steps = [["المجموعات", 1, 4], ["ربع النهائي", 5, 5], ["نصف النهائي", 6, 6], ["النهائي", 7, 7]];
    $("timeline").innerHTML = steps.map(([n, a, b]) => '<div class="' + (info.day >= a && info.day <= b ? "on" : info.day > b ? "done" : "") + '">' + n + (a !== b ? "<br>يوم " + a + "-" + b : "<br>يوم " + a) + "</div>").join("");
  }
  setInterval(renderHeader, 1000);

  function tableHtml(rows, opts = {}) {
    return '<table><thead><tr><th>#</th><th style="text-align:right">الدولة</th><th>لعب</th><th>فوز</th><th>تعادل</th><th>نقاط</th></tr></thead><tbody>' +
      rows.map((r) => '<tr class="' + (opts.qual && r.qualified ? "qual" : "") + (r.id === country ? " me" : "") + '"><td>' + r.rank + '</td><td class="team">' + r.flag + " " + esc(r.name) + (opts.qual && r.qualified ? '<span class="q-badge">متأهل</span>' : "") + '</td><td>' + r.matches + "</td><td>" + r.wins + "</td><td>" + r.draws + '</td><td><b>' + r.pts + "</b></td></tr>").join("") +
      "</tbody></table>";
  }
  function teamCell(t, provisional) {
    if (!t) return '<div class="bt tbd">يُحدد لاحقاً</div>';
    return '<div class="bt" data-id="' + t.id + '">' + "<span>" + t.flag + " " + esc(t.name) + (provisional ? ' <small class="muted">(مؤقت)</small>' : "") + "</span><span>" + (t.stagePts == null ? "" : t.stagePts) + "</span></div>";
  }
  function matchHtml(m) {
    const cell = (t) => {
      if (!t) return '<div class="bt tbd">يُحدد لاحقاً</div>';
      return '<div class="bt' + (m.winner === t.id ? " win" : "") + '"><span>' + t.flag + " " + esc(t.name) + (t.provisional ? ' <small class="muted">(مؤقت)</small>' : "") + (m.winner === t.id ? " ✓" : "") + "</span><span>" + (t.stagePts == null ? "" : t.stagePts) + "</span></div>";
    };
    return '<div class="bm"><div class="bl"><span>' + m.label + "</span>" + (m.live ? '<span class="live-dot">● جارٍ الآن</span>' : "") + "</div>" + cell(m.a) + cell(m.b) + "</div>";
  }
  function renderStandings(el) {
    if (!T) return;
    const tabs = [["A", "مجموعة A"], ["B", "مجموعة B"], ["C", "مجموعة C"], ["D", "مجموعة D"], ["all", "الترتيب العام"], ["ko", "الأدوار الإقصائية"]];
    let body = "";
    if (tab === "all") body = tableHtml(T.overall);
    else if (tab === "ko") {
      const b = T.bracket;
      body = '<div class="bracket"><div class="bcol"><h3>ربع النهائي' + (b.groupsDone ? "" : ' <small class="muted">— المتأهلون مؤقتون حتى نهاية المجموعات</small>') + "</h3>" + b.qf.map(matchHtml).join("") + "</div>" +
        '<div class="bcol"><h3>نصف النهائي</h3>' + b.sf.map(matchHtml).join("") + "</div>" +
        '<div class="bcol"><h3>النهائي</h3>' + matchHtml(b.final) + "</div>" +
        (b.champion ? '<div class="champ">🏆 بطل كأس العرب للأسئلة: ' + b.champion.flag + " " + esc(b.champion.name) + "</div>" : "") + "</div>" +
        '<p class="hint">في الأدوار الإقصائية يتواجه كل فريقين حسب نقاطهما التي جمعاها في يوم تلك المرحلة، والأكثر نقاطاً يتأهل.</p>';
    } else {
      body = tableHtml(T.groups[tab], { qual: true }) + '<p class="hint">أول دولتين من كل مجموعة تتأهلان إلى ربع النهائي.</p>';
    }
    el.innerHTML = '<div class="tabs">' + tabs.map(([k, n]) => '<button class="tab' + (tab === k ? " on" : "") + '" data-t="' + k + '">' + n + "</button>").join("") + "</div>" + body;
    el.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => { tab = b.dataset.t; renderStandings($("standingsCard")); if (!$("screen-result").hidden) renderStandings($("resultStandings")); }));
  }

  // ---------- play ----------
  $("playBtn").addEventListener("click", startPlay);

  // ---------- منع تكرار الأسئلة لكل لاعب ----------
  function getSeenQids() {
    try { const a = JSON.parse(playerStore.getItem("aqc_seen_qids") || "[]"); return Array.isArray(a) ? a.filter((x) => typeof x === "string") : []; } catch (e) { return []; }
  }
  function rememberQid(id) {
    if (!id || typeof id !== "string") return;
    const a = getSeenQids();
    if (a.includes(id)) return;
    a.push(id);
    try { playerStore.setItem("aqc_seen_qids", JSON.stringify(a.slice(-5000))); } catch (e) {}
  }

  async function startPlay() {
    const err = $("homeError");
    err.hidden = true;
    if (choosingCountry) { err.textContent = "انتظر قليلاً حتى يتم تثبيت المنتخب"; err.hidden = false; return; }
    if (finalRestricted()) {
      renderCountries();
      if (!country || !T.countrySelection.allowed.includes(country)) { err.textContent = "اختر منتخبك أولاً"; err.hidden = false; return; }
    }
    if (!country) { err.textContent = "اختر دولتك أولاً"; err.hidden = false; return; }
    const nick = $("nick").value.trim();
    playerStore.setItem("aqc_nick", nick);
    $("playBtn").disabled = true;
    const playingCountry = country;
    let playResult;
    try {
      playResult = await api("/api/play", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ country: playingCountry, nickname: nick, excludeIds: getSeenQids(), category }) });
    } catch (e) {
      $("playBtn").disabled = false;
      err.textContent = "تعذّر الاتصال باللعبة، حاول مرة أخرى";
      err.hidden = false;
      return;
    }
    const { ok, status, data } = playResult;
    $("playBtn").disabled = false;
    if (!ok) {
      if (status === 401 && data.sessionReset && !startPlay._retried) { startPlay._retried = true; $("playBtn").disabled = false; return startPlay(); }
      startPlay._retried = false;
      if (data.lockedCountry) { lockFinalCountry(data.lockedCountry); renderCountries(); }
      if (data.finalCountryOnly) loadTournament();
      if (status === 429) err.textContent = (data.retryAfterMs || 0) > 60000 && data.error ? data.error : "انتظر " + Math.ceil((data.retryAfterMs || 15000) / 1000) + " ثانية قبل المباراة التالية";
      else err.textContent = data.error || "حدث خطأ، حاول مرة أخرى";
      err.hidden = false;
      return;
    }
    if (finalRestricted()) { lockFinalCountry(data.lockedCountry || playingCountry); renderCountries(); }
    if (data.status === "match") { handleState(data); return; }
    const c = cmap()[country];
    $("searchMe").textContent = c ? c.flag + " " + c.name : "";
    show("search");
    poll();
  }

  function poll(delay) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(async () => {
      try {
        const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
        const timeout = controller ? setTimeout(() => controller.abort(), 12000) : null;
        let result;
        try {
          result = await api("/api/status", controller ? { signal: controller.signal } : undefined);
        } finally {
          if (timeout) clearTimeout(timeout);
        }
        const { ok, data } = result;
        if (!ok && data.autoBanned) { showAutoBan(data.error); return; }
        if (!ok) { poll(3000); return; }
        if (!handleState(data)) poll();
      } catch (e) { poll(3000); }
    }, typeof delay === "number" ? delay : 600);
  }

  function showAutoBan(message) {
    clearTimeout(pollTimer);
    clearInterval(tickTimer);
    show("home");
    $("homeError").textContent = message;
    $("homeError").hidden = false;
  }

  // returns true if no further polling needed
  function handleState(d) {
    if (!d) return false;
    if (d.status === "waiting") return false;
    if (d.status === "playing") { renderQuestion(d); return true; }
    if (d.status === "waiting_opponent") { show("waitopp"); poll(); return true; }
    if (d.status === "finished") { renderResult(d); return true; }
    if (d.status === "idle") { show("home"); return true; }
    return false;
  }

  function sideHtml(p, label) {
    const c = cmap()[p.country] || { flag: "", name: p.country };
    return '<span class="flag">' + c.flag + "</span> " + esc(c.name) + "<small>" + esc(p.nickname || label) + "</small>";
  }

  function renderQuestion(d) {
    show("match");
    const q = d.question;
    $("meSide").innerHTML = sideHtml(d.me, "");
    $("oppSide").innerHTML = sideHtml(d.opponent, "");
    if (q.index !== curIndex || answered) {
      curIndex = q.index;
      answered = false;
      $("qNum").textContent = (q.index + 1) + "/" + q.total;
      $("qCat").textContent = q.category;
      $("qText").textContent = q.text;
      rememberQid(q.qid);
      $("choices").innerHTML = q.choices.map((c, i) => '<button class="choice" data-i="' + i + '">' + esc(c) + "</button>").join("");
      $("choices").querySelectorAll(".choice").forEach((b) => b.addEventListener("click", () => answer(Number(b.dataset.i))));
    }
    qTotalMs = (d.question && d.question.timeMs) || 20000;
    qDeadline = Date.now() + d.remainingMs;
    $("oppProgress").textContent = d.mode === "live" ? "منافسك أجاب عن " + d.opponent.answered + " من 5 · مباراة مباشرة 🔴" : "تلعب ضد جولة مسجلة لمنافس من " + (cmap()[d.opponent.country] || {}).name;
    clearInterval(tickTimer);
    tickTimer = setInterval(tick, 150);
    tick();
  }
  var qTotalMs = 20000;
  function tick() {
    const rem = Math.max(0, qDeadline - Date.now());
    const sec = Math.ceil(rem / 1000);
    $("timer").textContent = sec;
    $("timer").classList.toggle("low", sec <= 3);
    $("timeFill").style.width = (rem / (qTotalMs || 20000)) * 100 + "%";
    if (rem <= 0 && !answered) answer(-1);
  }

  async function answer(choice) {
    if (answered) return;
    answered = true;
    clearInterval(tickTimer);
    const btns = [...$("choices").querySelectorAll(".choice")];
    btns.forEach((b) => (b.disabled = true));
    try {
      const { data } = await api("/api/answer", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ index: curIndex, choice }) });
      if (data.autoBanned) { showAutoBan(data.error); return; }
      if (data.tooFast) {
        // إجابة أسرع من الحد البشري: السيرفر لم يسجّلها، نعيد تفعيل الخيارات
        toast(data.error || "إجابة سريعة جداً، خذ وقتك في القراءة!");
        answered = false;
        btns.forEach((b) => (b.disabled = false));
        clearInterval(tickTimer);
        tickTimer = setInterval(tick, 150);
        return;
      }
      if (data.sessionReset) { answered = false; poll(); return; }
      if (data.feedback) {
        // الإجابة الصحيحة تُرسل فقط بعد تسجيل إجابة هذا السؤال: نلوّن اختيار اللاعب
        if (choice >= 0 && btns[choice]) btns[choice].classList.add(data.feedback.ok ? "correct" : "wrong");
        // عند الإجابة الخاطئة أو انتهاء الوقت: نلوّن الإجابة الصحيحة بالأخضر
        const ci = data.feedback.correctIndex;
        if (!data.feedback.ok && Number.isInteger(ci) && btns[ci] && ci !== choice) btns[ci].classList.add("correct");
      }
      setTimeout(() => {
        answered = false;
        curIndex = -1;
        if (data.status === "playing") renderQuestion(data);
        else if (data.status === "waiting_opponent") { show("waitopp"); poll(); }
        else if (data.status === "finished") renderResult(data);
        else poll();
      }, 1100);
    } catch (e) {
      answered = false;
      poll();
    }
  }

  function shareText(outcome, c) {
    const url = location.origin + "/";
    const verb = outcome === "win" ? "فزت" : outcome === "draw" ? "تعادلت" : "لعبت";
    return verb + " لصالح " + c.name + " " + c.flag + " في كأس العرب للأسئلة! ادخل الآن وادعم بلدك 🏆\n" + url;
  }


  // ---------- Telegram subscribe prompt (after 2 completed matches) ----------
  const TG_URL = "https://t.me/Alaadin32";
  function countCompletedMatch(matchId) {
    let n = parseInt(playerStore.getItem("aqc_matches_played") || "0", 10) || 0;
    if (matchId && playerStore.getItem("aqc_last_counted_match") === matchId) return n;
    n += 1;
    playerStore.setItem("aqc_matches_played", String(n));
    if (matchId) playerStore.setItem("aqc_last_counted_match", matchId);
    return n;
  }
  function tgCardHtml() {
    return '<div class="tg-card" id="tgCard">' +
      '<button class="tg-close" id="tgClose" aria-label="إغلاق">✕</button>' +
      '<div class="tg-icon">📢</div>' +
      '<div class="tg-text"><b>تابع نتائج المسابقة أولاً بأول على تيليجرام 📢</b>' +
      '<a class="btn tg-btn" href="' + TG_URL + '" target="_blank" rel="noopener noreferrer">اشترك في قناة @Alaadin32 على تيليجرام</a></div>' +
      "</div>";
  }
  function maybeShowTelegram(played) {
    const old = $("tgCard");
    if (old) old.remove();
    if (played < 2) return;
    if (sessionStorage.getItem("aqc_tg_dismissed") === "1") return;
    $("resultCard").insertAdjacentHTML("beforeend", tgCardHtml());
    $("tgClose").onclick = () => { sessionStorage.setItem("aqc_tg_dismissed", "1"); const el = $("tgCard"); if (el) el.remove(); };
  }

  async function renderResult(d) {
    clearInterval(tickTimer);
    clearTimeout(pollTimer);
    show("result");
    await loadTournament();
    const r = d.result;
    const c = cmap()[d.me.country] || { name: d.me.country, flag: "" };
    const o = cmap()[r.opponent.country] || { name: r.opponent.country, flag: "" };
    const title = r.outcome === "void" ? "لم تُحتسب الجولة ⚠️" : r.outcome === "win" ? "فوز 🎉" : r.outcome === "draw" ? "تعادل 🤝" : "خسارة";
    const rank = countryRankFresh(c);
    const kindNote = r.opponent.kind === "live" ? "مباراة مباشرة" : r.opponent.kind === "recorded" ? "ضد جولة مسجلة لمنافس" : "ضد منافس";
    $("resultCard").innerHTML =
      '<div class="res-title ' + r.outcome + '">' + title + "</div>" +
      '<div class="res-pts">' + (r.voided ? esc(r.voidMessage || "لم تُحتسب هذه الجولة") : r.points > 0 ? "+" + r.points + " نقاط لـ" + esc(c.name) + " " + c.flag : "لم تُضف نقاط هذه المرة") + (r.counted ? "" : " (البطولة انتهت)") + "</div>" +
      '<div class="duel"><div class="p"><div class="flag">' + c.flag + "</div><b>" + esc(c.name) + '</b><div class="sc">' + r.me.correct + '/5</div><div class="tm">' + (r.me.totalMs / 1000).toFixed(1) + " ث</div></div>" +
      '<div class="x">ضد<br><small>' + kindNote + "</small></div>" +
      '<div class="p"><div class="flag">' + o.flag + "</div><b>" + esc(o.name) + '</b><div class="sc">' + r.opponent.correct + '/5</div><div class="tm">' + (r.opponent.totalMs / 1000).toFixed(1) + " ث</div></div></div>" +
      '<div class="rankbox">' + c.flag + " " + esc(c.name) + " · الترتيب العام: " + rank.overallRank + " من 22 · المجموعة " + rank.group + ": المركز " + rank.groupRank + "<br>مجموع نقاط الدولة: " + rank.totalPoints + "</div>" +
      '<div class="share-row"><button class="btn gold" id="shareBtn">📤 مشاركة</button><button class="btn ghost" id="shareX">𝕏</button><button class="btn ghost" id="shareWa">واتساب</button></div>' +
      '<div class="actions"><button class="btn primary" id="againBtn">⚔️ العب مرة أخرى</button><button class="btn ghost" id="homeBtn">الرئيسية</button></div>';
    if (r.autoBanned) {
      const banNote = document.createElement("div");
      banNote.className = "rankbox";
      banNote.textContent = r.autoBanMessage;
      $("resultCard").prepend(banNote);
    }
    $("reviewCard").innerHTML = '<b>مراجعة الأسئلة</b><div class="review">' + r.review.map((x, i) => "<div><span>" + (i + 1) + ". " + esc(x.text) + '</span><span>' + (x.your ? "✅" : "❌") + " " + esc(x.answer) + "</span></div>").join("") + "</div>";
    renderStandings($("resultStandings"));
    const text = shareText(r.outcome, c);
    $("shareBtn").onclick = async () => {
      if (navigator.share) { try { await navigator.share({ text }); return; } catch (e) {} }
      try { await navigator.clipboard.writeText(text); toast("تم نسخ نص المشاركة ✅"); } catch (e) { toast(text); }
    };
    $("shareX").onclick = () => window.open("https://twitter.com/intent/tweet?text=" + encodeURIComponent(text), "_blank");
    $("shareWa").onclick = () => window.open("https://wa.me/?text=" + encodeURIComponent(text), "_blank");
    $("againBtn").onclick = () => { show("home"); startPlay(); };
    $("homeBtn").onclick = () => show("home");
    maybeShowTelegram(countCompletedMatch(d.matchId));
  }
  function countryRankFresh(c) {
    const ov = T.overall.find((r) => r.id === c.id);
    const g = T.groups[c.group].find((r) => r.id === c.id);
    return { overallRank: ov.rank, totalPoints: ov.total, groupRank: g.rank, group: c.group };
  }

  window.addEventListener("storage", (e) => {
    if (T && finalRestricted() && e.key === finalKey() && e.newValue && T.countrySelection.allowed.includes(e.newValue)) {
      lockFinalCountry(e.newValue);
      renderCountries();
    }
  });
  loadTournament();
  setInterval(() => { if (!$("screen-home").hidden) loadTournament(); }, 20000);

  // استئناف مباراة جارية بعد تحديث الصفحة
  api("/api/status").then(({ data }) => {
    if (data && (data.status === "playing" || data.status === "waiting_opponent")) handleState(data);
  }).catch(() => {});
})();


// Mandatory follow-to-unlock gate for @Alaadin32 on X
(function initFollowGate() {
  const KEY = "arab_quiz_followed_x";
  const gate = document.getElementById("followGate");
  const btn = document.getElementById("followXBtn");
  const statusEl = document.getElementById("followStatus");
  const playBtn = document.getElementById("playBtn");
  if (!gate || !btn || !playBtn) return;

  function unlock() {
    try { localStorage.setItem(KEY, "1"); } catch (_) {}
    gate.hidden = true;
    playBtn.disabled = false;
    playBtn.textContent = "⚔️ العب الآن";
  }

  let already = false;
  try { already = localStorage.getItem(KEY) === "1"; } catch (_) {}
  if (already) {
    unlock();
    return;
  }

  btn.addEventListener("click", () => {
    if (statusEl) statusEl.hidden = false;
    setTimeout(() => {
      if (statusEl) statusEl.textContent = "تم التحقق! استمتع باللعب ✅";
      setTimeout(unlock, 600);
    }, 2200);
  });
})();
