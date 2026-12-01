/* -------- small utils -------- */
function decodeHTML(s) {
  if (!s) return "";
  const el = document.createElement("textarea");
  el.innerHTML = s;
  return el.value;
}
const $ = (sel) => document.querySelector(sel);
// const api = (path) => `https://bitlog.us/api${path}`;
// const api = (path) => `http://18.118.32.133/api${path}`;
// const api = (path) => `https://18.118.32.133/api${path}`;
const api = (path) => `/api${path}`;

async function loadSavedLogin() {
  try {
    const r = await fetch(api("/saved_login"));

    if (!r.ok)
      return;

    const j = await r.json();

    if (typeof j.name === "string")
      nameEl.value = j.name;

    if (typeof j.password === "string")
      passEl.value = j.password;
  } catch {
  }
}

async function cachedGet(url) {
  const zone = window.BitlogAccount.timeZone();
  const headers = window.BitlogAccount.authHeaders();
  if (window.BitlogAccount.signedIn() && zone)
    headers["X-Bitlog-Time-Zone"] = zone;
  const r = await fetch(url, { headers });
  if (!r.ok) throw new Error(`GET ${url} failed: ${r.status}`);
  return r.json();
}

/* inputs / targets */
const nameEl = $("#name");
const passEl = $("#password");
const textEl = $("#text");
const msgEl = $("#msg");
const wordCountEl = $("#word-count");
const wordCountMobileEl = $("#word-count-mobile");
const whoEl = $("#who");
const usersUl = $("#users");
const allUl = $("#all-timeline"); // latest entries
const rightEntries = $("#right-entries");
const rightStreaks = $("#right-streaks");
const streaksUl = $("#streaks");
const rightPanel = $("#right");
const ul = $("#timeline");
const userModal = $("#user-modal");
const modalUsers = $("#modal-users");
const modalSearch = $("#modal-search");
const sidebarSearch = $("#sidebar-search");

/* user -> last active epoch (built before loadUsers) */
let userLastActive = new Map();
let heatmapYear = null;

/* ---------- word counting (client guard only) ---------- */

// function countWords(s) {
//   const m = String(s || "").match(/\b[\w’'-]+\b/gu);
//   return m ? m.length : 0;
// }

const WORD_RE =
  /(?:^|[^\p{L}\p{M}\p{N}_])([\p{L}\p{N}_][\p{L}\p{M}\p{N}_]*(?:[’'-][\p{L}\p{M}\p{N}_]+)*)/gu;
const LINK_RE = /\[([^\]\n]+)\]\(((?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:[/?#][^\s)]*)?)\)/gi;
const MAX_LINKS = 1;
const MAX_URL_CHARS = 100;
const MAX_TEXT_CHARS = 120;
textEl.maxLength = MAX_TEXT_CHARS + MAX_URL_CHARS + 4;

function visibleText(s) {
  return htmlToText(String(s ?? "")).replace(LINK_RE, "$1");
}

function countWords(s) {
  let n = 0;
  for (const _ of visibleText(s).matchAll(WORD_RE)) n++;
  return n;
}

function entryLimitError(s) {
  const links = [...s.matchAll(LINK_RE)];
  if (links.length > MAX_LINKS) return `max ${MAX_LINKS} link`;
  if (links.some((m) => m[2].length > MAX_URL_CHARS)) return `links can be at most ${MAX_URL_CHARS} characters`;
  if ([...visibleText(s)].length > MAX_TEXT_CHARS) return `max ${MAX_TEXT_CHARS} characters`;
  return null;
}

function renderEntryText(el, s) {
  const text = decodeHTML(s || "");
  let last = 0;
  for (const m of text.matchAll(LINK_RE)) {
    el.append(text.slice(last, m.index));
    const a = document.createElement("a");
    a.href = /^https?:\/\//i.test(m[2]) ? m[2] : `https://${m[2]}`;
    a.target = "_blank";
    a.rel = "noopener noreferrer nofollow";
    a.textContent = m[1];
    el.append(a);
    last = m.index + m[0].length;
  }
  el.append(text.slice(last));
}

/* live counter under the textarea */
function updateWordCount() {
  const w = countWords(textEl.value);
  for (const el of [wordCountEl, wordCountMobileEl]) {
    el.textContent = `${w}/10 word${w === 1 ? "" : "s"}`;
    el.classList.toggle("over", w > 10);
  }
}

/* ---------- interestingness scoring for heatmap ---------- */
function scoreEntry(text) {
  const plain = visibleText(text);
  const matches = [...plain.matchAll(WORD_RE)].map(m => m[1]);
  const words = matches.length;
  if (words === 0) return 0;

  // 1. Word count (0–2 pts)
  const wcScore = Math.min(words / 5, 2);

  // 2. Average word length (0–2.5 pts)
  const avgLen = matches.reduce((s, w) => s + w.length, 0) / words;
  const avgScore = Math.min(Math.max((avgLen - 3) / 2, 0), 2.5);

  // 3. Unique word ratio (0–2 pts)
  const unique = new Set(matches.map(w => w.toLowerCase()));
  const uniqScore = (unique.size / words) * 2;

  // 4. Event density (0–2 pts) — sentence-like segments
  const segments = plain.split(/[.;!?]+/).filter(s => s.trim().length > 0).length;
  const densityScore = Math.min(Math.max((segments - 1) / 3, 0), 2);

  // 5. Specificity (0–1.5 pts) — caps not at sentence start + digits in words
  let specCount = 0;
  const sentences = plain.split(/[.;!?]+/).filter(s => s.trim().length > 0);
  const sentenceStartWords = new Set();
  for (const sent of sentences) {
    const first = [...sent.trim().matchAll(WORD_RE)];
    if (first.length > 0) sentenceStartWords.add(first[0][1]);
  }
  for (const w of matches) {
    if (/\d/.test(w)) { specCount++; continue; }
    if (/^\p{Lu}/u.test(w) && !sentenceStartWords.has(w)) specCount++;
  }
  const specScore = Math.min(specCount * 0.3, 1.5);

  const total = wcScore + avgScore + uniqScore + densityScore + specScore;
  return Math.round(Math.min(total, 10));
}
/* ---------- date helpers ---------- */
const DAY_MS = 86400000;
const pad2 = (n) => String(n).padStart(2, "0");
function ordinalSuffix(n) {
  const j = n % 10;
  const k = n % 100;
  if (j === 1 && k !== 11) return "st";
  if (j === 2 && k !== 12) return "nd";
  if (j === 3 && k !== 13) return "rd";
  return "th";
}
function localDateToUnixDay(d) {
  return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS);
}
const JOURNAL_OFFSET_MS = 18 * 60 * 60 * 1000;

function journalToday() {
  const d = new Date(Date.now() - JOURNAL_OFFSET_MS);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function localUnixDay(daysAgo = 0) {
  const d = journalToday();
  d.setDate(d.getDate() - daysAgo);
  return localDateToUnixDay(d);
}
function unixDayToISO(day) {
  const d = new Date(day * DAY_MS);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}
function updateEntryDateLabels() {
  $("#today-date").textContent = `today (${unixDayToISO(localUnixDay(0))})`;
  $("#yesterday-date").textContent = `yesterday (${unixDayToISO(localUnixDay(1))})`;
}

/* Start-of-week (Sunday) in local time */
function startOfWeekLocal(d) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const dow = x.getDay(); // 0=Sun
  x.setDate(x.getDate() - dow);
  return x;
}

/* ---------- submit ---------- */
async function submit() {
  updateEntryDateLabels();
  const name = window.BitlogAccount.name();
  const text = textEl.value.trim();

  if (!name) return msg("name required");
  const w = countWords(text);
  if (w === 0) return msg("entry text required");
  if (w > 10) return msg(`max 10 words (have ${w})`);
  const limitError = entryLimitError(text);
  if (limitError) return msg(limitError);
  const selected = $('input[name="entry-date"]:checked').value;
  const date = selected === "custom"
    ? $("#recovery-date").valueAsNumber / DAY_MS
    : localUnixDay(Number(selected));
  
  if (!Number.isInteger(date))
    return msg("select a valid date");
  try {
    const res = await fetch(api("/entry"), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...window.BitlogAccount.authHeaders() },
      body: JSON.stringify({ text, date, time_zone: window.BitlogAccount.timeZone() }),
    });
    const ct = res.headers.get("content-type") || "";
    const body = ct.includes("application/json")
      ? await res.json()
      : { ok: false, message: (await res.text()).slice(0, 200) };
    if (res.status === 401) window.BitlogAccount.sessionExpired();
    if (!res.ok || body.ok === false)
      throw new Error(body.message || res.statusText);
    if (body.recovery_used)
      window.BitlogAccount.consumeRecovery();
    const dayStr = unixDayToISO(body.date);
    msg(`saved for ${dayStr} (${w} word${w === 1 ? "" : "s"})`);
    fireworks();

    textEl.value = "";
    resizeEntryText();
    updateWordCount();
    await load(name);
  } catch (e) {
    msg(String(e.message || e));
  }
}

/* ---------- fireworks on a successful post ---------- */
function fireworks() {
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;

  const W = window.innerWidth;
  const H = window.innerHeight;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const canvas = document.createElement("canvas");
  canvas.id = "fireworks";
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  document.body.appendChild(canvas);
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);

  const accent =
    getComputedStyle(document.body).getPropertyValue("--accent").trim() || "#8b9cf7";
  const colors = [accent, "#f7b267", "#f4845f", "#c77dff", "#7fd1ff", "#ffffff"];

  // Launch from around the entry box so it reads as "your post went up".
  const box = $("#entry-box")?.getBoundingClientRect();
  const cx = box ? box.left + box.width / 2 : W / 2;
  const cy = box ? Math.max(box.top, 40) : H / 3;

  const particles = [];
  function burst(x, y, n) {
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const speed = 1.5 + Math.random() * 3.5;
      particles.push({
        x, y,
        vx: Math.cos(a) * speed,
        vy: Math.sin(a) * speed - 1,
        r: 1.2 + Math.random() * 1.6,
        life: 1,
        decay: 0.012 + Math.random() * 0.014,
        color: colors[i % colors.length],
      });
    }
  }
  burst(cx, cy, 55);
  setTimeout(() => burst(cx - Math.min(W * 0.18, 160), cy + 30, 40), 160);
  setTimeout(() => burst(cx + Math.min(W * 0.18, 160), cy + 20, 40), 320);

  const start = performance.now();
  function frame(t) {
    ctx.clearRect(0, 0, W, H);
    let alive = false;
    for (const p of particles) {
      if (p.life <= 0) continue;
      alive = true;
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.05;      // gravity
      p.vx *= 0.985;     // drag
      p.vy *= 0.985;
      p.life -= p.decay;
      ctx.globalAlpha = Math.max(p.life, 0);
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fill();
    }
    if (alive || t - start < 400) requestAnimationFrame(frame);
    else canvas.remove();
  }
  requestAnimationFrame(frame);
}

/* newest journal day first; within a day, most recent post first */
function byDateThenTs(a, b) {
  return (b.date - a.date) || (b.ts - a.ts);
}

/* ---------- per-user views ---------- */
async function load(name) {
  if (!name) return;
  heatmapYear = null;
  whoEl.textContent = decodeHTML(`@${name}`);
  rightPanel.style.display = "";
  rightEntries.style.display = "";
  rightStreaks.style.display = "none";
  await Promise.all([loadTimeline(name), loadCalendar(name), loadAll()]);
}

function entries_to_dayToEntry(entries) {

  const dayToEntry = Object.create(null);
  for (const e of entries) {
    const key = e.date;
    if (!dayToEntry[key] || e.ts > dayToEntry[key].ts)
      dayToEntry[key] = e;
  }
  return dayToEntry;
}

async function fetch_calendar(name) {
  let entries = [];
  try {
    const j = await cachedGet(api(`/calendar/${encodeURIComponent(name)}`));
    if (Array.isArray(j.entries)) entries = j.entries;
  } catch {
    /* ignore; show empty grid */
  }
  return entries_to_dayToEntry(entries);
}

function timelineEntryLabel(e) {
  const dayStr = unixDayToISO(e.date);
  const wc = countWords(e.text);
  let label = `${dayStr} - ${String(wc).padStart(2, "\u00a0")} word${wc === 1 ? "\u00a0" : "s"}`;
  if (e.recovered)
    label += " - recovered";
  return label;
}

async function loadTimeline(name) {
  console.log("loadTimeline: IN");
  ul.innerHTML = "";
  const dayToEntry = await fetch_calendar(name);
  // console.log(dayToEntry);
  const entries = Object.values(dayToEntry).sort(byDateThenTs);
  // console.log(entries);

  entries.forEach((e) => {
    const li = document.createElement("li");

    const d = document.createElement("span");
    d.className = "date";
    d.textContent = timelineEntryLabel(e);

    const t = document.createElement("span");
    t.className = "txt";
    renderEntryText(t, e.text);
    t.style.marginLeft = "5px";

    li.appendChild(d);
    li.appendChild(document.createTextNode(" "));
    li.appendChild(t);
    ul.appendChild(li);
  });
}

/* ---------- GitHub-style heatmap ---------- */
/* Auto-scroll calendar to rightmost side */
function scrollCalendarToRight() {
  const grid = $("#calendar");
  if (grid) grid.scrollLeft = grid.scrollWidth - grid.clientWidth;
}

new ResizeObserver(scrollCalendarToRight).observe($("#calendar"));

function renderYearPicker(days, rerender) {
  const box = $("#years");
  const years = days.map((d) => new Date(d * DAY_MS).getUTCFullYear());
  const options = [];
  for (let y = Math.min(...years); y <= Math.max(...years); y++)
    options.push(y);
  options.push(null);
  if (!options.includes(heatmapYear))
    heatmapYear = null;
  box.innerHTML = "";
  for (const y of options) {
    const b = document.createElement("button");
    b.textContent = y === null ? "1Y" : String(y);
    if (y === heatmapYear) b.className = "active";
    b.addEventListener("click", () => {
      if (heatmapYear === y) return;
      heatmapYear = y;
      rerender();
    });
    box.appendChild(b);
  }
}

/* ---------- shared calendar grid builder ---------- */
function setupCalendarGrid(grid, year) {
  const CELL = 12;
  const GAP = 3;
  const SPACER = 8;

  grid.innerHTML = "";

  const today = journalToday();
  const start = year === null ? new Date(today.getFullYear() - 1, today.getMonth(), today.getDate() + 1) : new Date(year, 0, 1);
  const end = year === null ? today : new Date(year, 11, 31);
  const firstSunday = startOfWeekLocal(start);
  const weeks = Math.floor((localDateToUnixDay(end) - localDateToUnixDay(firstSunday)) / 7) + 1;
  const allDays = [];
  let cur = new Date(firstSunday);
  for (let i = 0; i < weeks * 7; i++) {
    allDays.push(new Date(cur.getFullYear(), cur.getMonth(), cur.getDate()));
    cur.setDate(cur.getDate() + 1);
  }

  // Split weeks at month boundaries into columns
  // Each column: { days: [{row, date}], month, year }
  let columns = [];
  for (let w = 0; w < weeks; w++) {
    const weekDays = allDays.slice(w * 7, w * 7 + 7);
    let curMonth = weekDays[0].getMonth();
    let curYear = weekDays[0].getFullYear();
    let col = { days: [], month: curMonth, year: curYear };

    for (let d = 0; d < 7; d++) {
      const day = weekDays[d];
      const m = day.getMonth();
      if (m !== curMonth) {
        columns.push(col);
        curMonth = m;
        curYear = day.getFullYear();
        col = { days: [], month: curMonth, year: curYear };
      }
      col.days.push({ row: d, date: day });
    }
    columns.push(col);
  }
  columns = columns
    .map((c) => ({ ...c, days: c.days.filter((d) => d.date >= start && d.date <= end) }))
    .filter((c) => c.days.length);

  // Build grid-template-columns with spacers between months
  const colDefs = [];
  const colToGridCol = [];
  const monthLabels = [];
  let gridCol = 1;
  let prevMonth = -1;
  let prevYear = -1;

  for (let i = 0; i < columns.length; i++) {
    const c = columns[i];
    const isNewMonth = c.month !== prevMonth || c.year !== prevYear;

    if (isNewMonth && prevMonth !== -1) {
      colDefs.push(SPACER + "px");
      gridCol++;
    }

    if (isNewMonth) {
      monthLabels.push({
        gridCol,
        label: new Date(c.year, c.month, 1).toLocaleString("en-US", { month: "short" }),
      });
    }

    colToGridCol.push(gridCol);
    colDefs.push(CELL + "px");
    gridCol++;
    prevMonth = c.month;
    prevYear = c.year;
  }

  grid.style.display = "grid";
  grid.style.gridAutoFlow = "";
  grid.style.gridTemplateRows = "auto repeat(7, " + CELL + "px)";
  grid.style.gridTemplateColumns = colDefs.join(" ");
  grid.style.gap = GAP + "px";

  // Place month labels in row 1
  for (const ml of monthLabels) {
    const lbl = document.createElement("span");
    lbl.className = "month-label";
    lbl.textContent = ml.label;
    lbl.style.gridRow = "1";
    lbl.style.gridColumn = String(ml.gridCol);
    grid.appendChild(lbl);
  }

  return { columns, colToGridCol };
}

/* We render weeks as columns and days (Sun..Sat) as rows. */
async function loadCalendar(name) {
  const grid = $("#calendar");
  const dayToEntry = await fetch_calendar(name);
  renderYearPicker(Object.keys(dayToEntry).map(Number), () => loadCalendar(name));
  const { columns, colToGridCol } = setupCalendarGrid(grid, heatmapYear);

  for (let c = 0; c < columns.length; c++) {
    for (const { row, date } of columns[c].days) {
      const key = localDateToUnixDay(date);
      const score = dayToEntry[key] ? scoreEntry(dayToEntry[key].text) : 0;

      const cell = document.createElement("div");
      cell.className = "day";
      if (score > 0) cell.setAttribute("data-w", String(score));
      const monthName = date.toLocaleString("en-US", { month: "long" });
      const dayNum = date.getDate();
      const yearNum = date.getFullYear();
      const ord = ordinalSuffix(dayNum);
      cell.title = `score ${score}/10 on ${monthName} ${dayNum}${ord} ${yearNum}`;
      cell.style.gridRow = String(row + 2);
      cell.style.gridColumn = String(colToGridCol[c]);

      grid.appendChild(cell);
    }
  }
  scrollCalendarToRight();
}

/* ---------- global users + recent ---------- */
async function fetchUserLastActive() {
  userLastActive = new Map();
  try {
    const j = await cachedGet(api("/all_recent?limit=5000"));
    const entries = Array.isArray(j.entries) ? j.entries : [];
    for (const e of entries) {
      const prev = userLastActive.get(e.user) || 0;
      if (e.ts > prev) userLastActive.set(e.user, e.ts);
    }
    maybeCelebrateAnniversary(entries);
  } catch { /* ignore */ }
}

/* ---------- one-year celebration ---------- */
/* One line per day of birthday week (day 365 through 372 since the first post). */
const ANNIVERSARY_LINES = [
  "happy birthday, bitlog. one year of ten-word days.",
  "365 days ago somebody typed the first ten words. still going.",
  "a year of tiny entries adds up to a pretty big diary.",
  "one lap around the sun, logged ten words at a time.",
  "the heatmap is a full year wide now. look how far it scrolls.",
  "a year in, and still nothing is encrypted. cheers.",
  "day 371. the streaks are getting serious.",
  "last day of birthday week. regular programming resumes tomorrow.",
];

function maybeCelebrateAnniversary(entries) {
  if (!entries.length) return;
  let firstDay = Infinity;
  const users = new Set();
  for (const e of entries) {
    if (e.date < firstDay) firstDay = e.date;
    if (e.user) users.add(e.user);
  }
  const daysSince = localUnixDay(0) - firstDay;
  if (daysSince < 365 || daysSince > 372) return;

  document.body.classList.add("anniversary");
  document.title = "bitlog 🎂";

  const line = ANNIVERSARY_LINES[Math.min(daysSince - 365, ANNIVERSARY_LINES.length - 1)];
  const banner = $("#banner");
  banner.textContent =
    `🎂 ${line} ${entries.length} entries from ${users.size} people since ${unixDayToISO(firstDay)}.`;
  banner.hidden = false;
}

async function loadUsers() {
  usersUl.innerHTML = "";
  modalUsers.innerHTML = "";
  try {
    const j = await cachedGet(api("/users"));
    const users = (j.users || []).sort((a, b) =>
      (userLastActive.get(b) || 0) - (userLastActive.get(a) || 0)
    );

    // Modal: @everyone first
    const evLi = document.createElement("li");
    evLi.textContent = "@everyone";
    evLi.addEventListener("click", () => {
      nameEl.value = "";
      showEveryone();
      closeModal();
    });
    modalUsers.appendChild(evLi);

    users.forEach((u) => {
      // Sidebar list
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.textContent = decodeHTML("@" + u);
      a.href = "#";
      a.addEventListener("click", (ev) => {
        ev.preventDefault();
        load(u);
      });
      li.appendChild(a);
      usersUl.appendChild(li);

      // Modal list
      const mLi = document.createElement("li");
      mLi.textContent = "@" + u;
      mLi.addEventListener("click", () => {
        load(u);
        closeModal();
      });
      modalUsers.appendChild(mLi);
    });
  } catch {
    /* ignore */
  }
}

function filterSidebarUsers(q) {
  const term = q.toLowerCase();
  usersUl.querySelectorAll("li").forEach((li) => {
    li.style.display = li.textContent.toLowerCase().includes(term) ? "" : "none";
  });
}

async function loadAll() {
  allUl.innerHTML = "";
  const j = await cachedGet(api("/all_recent?limit=200"));

  let data = Array.isArray(j.entries) ? j.entries : [];
  const byUser = new Map();
  for (const e of data) {
    let user_entries = byUser.get(e.user);
    if (!user_entries) {
      user_entries = [];
      byUser.set(e.user, user_entries);
    }
    user_entries.push(e);
  }
  const merged = [];
  for (const userEntries of byUser.values()) {
    const dayToEntry = entries_to_dayToEntry(userEntries);
    merged.push(...Object.values(dayToEntry));
  }
  const entries = merged.sort(byDateThenTs);
  console.log(entries);
  entries.forEach((e) => {
    const dayStr = unixDayToISO(e.date);

    const li = document.createElement("li");
    const meta = document.createElement("span");
    meta.className = "meta";

    const name = document.createElement("a");
    name.textContent = decodeHTML("@" + e.user);
    name.href = "#";
    name.addEventListener("click", (ev) => {
      ev.preventDefault();
      load(e.user);
    });

    meta.appendChild(document.createTextNode(`${dayStr} - `));
    meta.appendChild(name);

    const txt = document.createElement("span");
    txt.className = "txt";
    renderEntryText(txt, e.text);

    li.appendChild(meta);
    li.appendChild(txt);
    allUl.appendChild(li);
  });
}

/* ---------- global heatmap (all users) ---------- */
async function loadGlobalCalendar() {
  const grid = $("#calendar");
  if (!grid) return;

  const j = await cachedGet(api("/all_recent?limit=5000"));
  const entries = Array.isArray(j.entries) ? j.entries : [];

  // Build day -> set(users) so each user counts at most once per day
  const dayToUsers = new Map();
  for (const e of entries) {
    let set = dayToUsers.get(e.date);
    if (!set) { set = new Set(); dayToUsers.set(e.date, set); }
    if (e.user) set.add(e.user);
  }
  renderYearPicker([...dayToUsers.keys()], loadGlobalCalendar);
  const { columns, colToGridCol } = setupCalendarGrid(grid, heatmapYear);

  for (let c = 0; c < columns.length; c++) {
    for (const { row, date } of columns[c].days) {
      const contributors = dayToUsers.get(localDateToUnixDay(date))?.size || 0;

      const cell = document.createElement("div");
      cell.className = "day";
      if (contributors > 0) {
        let shade;
        if (contributors === 1) shade = 2;
        else if (contributors === 2) shade = 5;
        else if (contributors === 3) shade = 7;
        else if (contributors === 4) shade = 9;
        else shade = 10;
        cell.setAttribute("data-w", String(shade));
      }

      const monthName = date.toLocaleString("en-US", { month: "long" });
      const dayNum = date.getDate();
      const yearNum = date.getFullYear();
      const ord = ordinalSuffix(dayNum);
      cell.title = `${contributors} ${contributors === 1 ? "contributor" : "contributors"} on ${monthName} ${dayNum}${ord} ${yearNum}`;
      cell.style.gridRow = String(row + 2);
      cell.style.gridColumn = String(colToGridCol[c]);

      grid.appendChild(cell);
    }
  }
  scrollCalendarToRight();
}

function htmlToText(s) {
  const doc = new DOMParser().parseFromString(String(s ?? ""), "text/html");
  return doc.body.textContent ?? "";
}

/* ---------- global timeline (all users) ---------- */
async function loadGlobalTimeline() {
  ul.innerHTML = "";
  const j = await cachedGet(api("/all_recent?limit=5000"));

  let data = Array.isArray(j.entries) ? j.entries : [];
  const byUser = new Map();
  for (const e of data) {
    let user_entries = byUser.get(e.user);
    if (!user_entries) {
      user_entries = [];
      byUser.set(e.user, user_entries);
    }
    user_entries.push(e);
  }
  const merged = [];
  for (const userEntries of byUser.values()) {
    const dayToEntry = entries_to_dayToEntry(userEntries);
    merged.push(...Object.values(dayToEntry));
  }
  const entries = merged.sort(byDateThenTs);

  entries.forEach((e) => {
    const li = document.createElement("li");

    const d = document.createElement("span");
    d.className = "date";
    d.appendChild(
      document.createTextNode(
        `${timelineEntryLabel(e)} - `
      )
    );
    const name = document.createElement("a");
    name.textContent = decodeHTML("@" + e.user);
    name.href = "#";
    name.addEventListener("click", (ev) => {
      ev.preventDefault();
      load(e.user);
    });
    d.appendChild(name);

    const t = document.createElement("span");
    t.className = "txt";
    renderEntryText(t, e.text);
    t.style.marginLeft = "5px";

    li.appendChild(d);
    li.appendChild(document.createTextNode(" "));
    li.appendChild(t);
    ul.appendChild(li);
  });
}

/* ---------- view toggling ---------- */
async function showEveryone() {
  heatmapYear = null;
  whoEl.textContent = decodeHTML("@everyone");
  rightEntries.style.display = "none";
  rightStreaks.style.display = "";
  rightPanel.style.display = "";
  await Promise.all([loadGlobalCalendar(), loadGlobalTimeline(), loadStreaks()]);
}

/* ---------- streak computation ---------- */
async function loadStreaks() {
  streaksUl.innerHTML = "";
  try {
    const j = await cachedGet(api("/all_recent?limit=5000"));
    const entries = Array.isArray(j.entries) ? j.entries : [];
    const userDays = new Map();
    for (const e of entries) {
      let set = userDays.get(e.user);
      if (!set) { set = new Set(); userDays.set(e.user, set); }
      set.add(e.date);
    }

    const today = localUnixDay(0);
    const yesterday = localUnixDay(1);
    // The form lets you backfill "yesterday", so a streak is only dead once
    // posting for yesterday right now (in this browser's journal day) could
    // no longer reconnect it. That means the streak's most recent day may be
    // as old as the day before yesterday and still count.
    const oldestRecoverableHead = yesterday - 1;

    const streaks = [];
    for (const [user, days] of userDays) {
      let day = today;
      while (day >= oldestRecoverableHead && !days.has(day)) day--;
      if (day < oldestRecoverableHead) { streaks.push({ user, streak: 0 }); continue; }
      let streak = 0;
      while (days.has(day)) {
        streak++;
        day--;
      }
      streaks.push({ user, streak });
    }

    streaks.sort((a, b) => b.streak - a.streak);

    for (const s of streaks) {
      if (s.streak === 0) continue;
      const li = document.createElement("li");

      const name = document.createElement("a");
      name.className = "streak-user";
      name.textContent = "@" + s.user;
      name.href = "#";
      name.addEventListener("click", (ev) => {
        ev.preventDefault();
        load(s.user);
      });

      const count = document.createElement("span");
      count.className = "streak-count";
      count.textContent = s.streak + " day" + (s.streak === 1 ? "" : "s");

      li.appendChild(name);
      li.appendChild(count);
      streaksUl.appendChild(li);
    }
  } catch { /* ignore */ }
}

/* ---------- user-picker modal ---------- */
const MOBILE_MQ = "(max-width: 640px), (orientation: landscape) and (max-height: 500px) and (min-width: 500px)";
function isMobile() {
  return window.matchMedia(MOBILE_MQ).matches;
}

function resizeEntryText() {
  if (!isMobile()) {
    textEl.style.height = "";
    return;
  }
  textEl.style.height = "auto";
  textEl.style.height = `${textEl.scrollHeight}px`;
}

function openModal() {
  modalSearch.value = "";
  filterModalUsers("");
  userModal.classList.add("open");
  modalSearch.focus();
}

function closeModal() {
  userModal.classList.remove("open");
  modalSearch.value = "";
  filterModalUsers("");
}

function filterModalUsers(q) {
  const term = q.toLowerCase();
  modalUsers.querySelectorAll("li").forEach((li) => {
    li.style.display = li.textContent.toLowerCase().includes(term) ? "" : "none";
  });
}

/* close on backdrop click */
userModal.addEventListener("click", (e) => {
  if (e.target === userModal) closeModal();
});

/* search filtering */
modalSearch.addEventListener("input", (e) => {
  filterModalUsers(e.target.value);
});

/* desktop sidebar search */
sidebarSearch.addEventListener("input", (e) => {
  filterSidebarUsers(e.target.value);
});

/* #who tap opens modal on mobile */
whoEl.addEventListener("click", () => {
  if (isMobile()) openModal();
});

/* ---------- messages & wiring ---------- */
function msg(s) {
  msgEl.textContent = decodeHTML(s);
}

/* wire up */
$("#submit").addEventListener("click", submit);
$("#text").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    submit();
  }
});
$("#entry-date").addEventListener("change", async (event) => {
  if (event.target.name !== "entry-date") return;

  const picker = $("#recovery-date");
  picker.hidden = $('input[name="entry-date"]:checked').value !== "custom";
  if (picker.hidden) return;

  picker.max = unixDayToISO(localUnixDay(0));

  try {
    const name = window.BitlogAccount.name();
    const j = await cachedGet(api(`/calendar/${encodeURIComponent(name)}`));
    if (j.entries?.length)
      picker.min = unixDayToISO(Math.min(...j.entries.map(e => Number(e.date))));
  } catch {
    // The backend still validates the first allowed date.
  }
});
textEl.addEventListener("input", resizeEntryText);
textEl.addEventListener("input", updateWordCount);
window.addEventListener("resize", resizeEntryText);
const everyoneBtn = $("#everyone-btn");
if (everyoneBtn) everyoneBtn.addEventListener("click", (e) => {
  e.preventDefault();
  nameEl.value = "";
  showEveryone();
});
document.addEventListener("DOMContentLoaded", async () => {
  updateEntryDateLabels();
  resizeEntryText();
  updateWordCount();

  const who = new URLSearchParams(location.search).get("u") || "";
  if (who) {
    await load(who);
  }
  if (!who) {
    await showEveryone();
  }
  await fetchUserLastActive();
  await loadUsers();
});
