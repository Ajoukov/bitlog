const wrappedBtn = $("#wrapped-btn");
const wrappedEl = $("#wrapped");
const wrappedCard = $("#wrapped-card");
const wrappedSlidesEl = $("#wrapped-slides");
const wrappedProgress = $("#wrapped-progress");
let wrappedUser = null;
let wrappedIndex = 0;

const WRAPPED_IMAGE_WIDTH = 1080;
const SVG_NS = "http://www.w3.org/2000/svg";
const WRAPPED_REVEAL_MS = 1200;
const WRAPPED_SWIPE_PX = 40;
const WRAPPED_RELEASE_DAYS = 7;
const WRAPPED_STOPWORDS = new Set(`
  a an the and or but so of to in on at for with from by up out off about into over after before then than
  as is am are was were be been being i me my mine myself we us our you your he him his she her it its they them
  their this that these those there here what which who whom when where why how not no yes do did does done doing
  have has had having get got gets getting go went going goes just very really too also all any some more most much
  many lot lots can could will would should im i'm ive i've it's dont don't didn't isn't wasn't can't won't
  today day tonight yesterday back like one two now still again bit bits
`.trim().split(/\s+/));

function wrappedSeasonYear() {
  const now = new Date();
  return now.getMonth() === 0 && now.getDate() <= WRAPPED_RELEASE_DAYS ? now.getFullYear() - 1 : null;
}

function wrappedRange(year) {
  return { start: new Date(year, 0, 1), end: new Date(year, 11, 31) };
}

function updateWrappedButton() {
  const year = wrappedSeasonYear();
  wrappedBtn.hidden = year === null || !wrappedUser || wrappedUser !== window.BitlogAccount.name();
  if (!wrappedBtn.hidden) wrappedBtn.textContent = `${year} wrapped`;
}

function setWrappedUser(name) {
  wrappedUser = name;
  updateWrappedButton();
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function shortDate(day, year) {
  const d = new Date(day * DAY_MS);
  const options = { month: "short", day: "numeric", timeZone: "UTC" };
  if (d.getUTCFullYear() !== year) options.year = "numeric";
  return d.toLocaleString("en-US", options).toLowerCase();
}

function monthName(month, style) {
  return new Date(Date.UTC(2000, month, 1)).toLocaleString("en-US", { month: style, timeZone: "UTC" }).toLowerCase();
}

function countBy(items, key, size) {
  const counts = new Array(size).fill(0);
  for (const item of items) counts[key(item)]++;
  return counts;
}

function argmax(values) {
  return values.indexOf(Math.max(...values));
}

function plural(n, word) {
  return `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;
}

function longestRun(days) {
  let best = { len: 0 };
  let len = 0;
  let start = null;
  days.forEach((d, i) => {
    if (i > 0 && d === days[i - 1] + 1) len++;
    else { len = 1; start = d; }
    if (len > best.len) best = { len, start, end: d };
  });
  return best;
}

function entryWords(text) {
  return [...visibleText(text).matchAll(WORD_RE)].map((m) => m[1].toLowerCase().replace(/’/g, "'"));
}

function topWords(entries, n) {
  const counts = new Map();
  for (const e of entries) {
    for (const w of entryWords(e.text)) {
      if (w.length < 3 || /^\d+$/.test(w) || WRAPPED_STOPWORDS.has(w)) continue;
      counts.set(w, (counts.get(w) || 0) + 1);
    }
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n);
}

function postingPersona(hour) {
  if (hour >= 5 && hour < 12) return "early bird";
  if (hour >= 12 && hour < 17) return "afternoon logger";
  if (hour >= 17 && hour < 21) return "evening logger";
  return "night owl";
}

function mentions(e, user) {
  return entryWords(e.text).flatMap((w) => w.split(/[-']/)).includes(user.toLowerCase());
}

function topMention(pairs) {
  const tally = new Map();
  for (const [user, e] of pairs) {
    const t = tally.get(user) || { user, n: 0, latest: e };
    t.n++;
    if (e.date > t.latest.date) t.latest = e;
    tally.set(user, t);
  }
  return [...tally.values()].sort((a, b) => b.n - a.n || b.latest.date - a.latest.date)[0] ?? null;
}

function hourLabel(hour) {
  return new Date(2000, 0, 1, hour).toLocaleString("en-US", { hour: "numeric" }).toLowerCase();
}

async function wrappedStats(name, year) {
  const [dayToEntry, all] = await Promise.all([
    fetch_calendar(name),
    cachedGet(api("/all_recent?limit=5000")),
  ]);
  const range = wrappedRange(year);
  const start = localDateToUnixDay(range.start);
  const end = localDateToUnixDay(range.end);
  const inYear = (d) => d >= start && d <= end;

  const entries = Object.values(dayToEntry).filter((e) => inYear(e.date)).sort((a, b) => a.date - b.date);
  if (!entries.length) return null;

  const days = entries.map((e) => e.date);
  const joined = Math.min(...Object.keys(dayToEntry).map(Number));
  const possible = end - Math.max(start, joined) + 1;
  const wordCounts = entries.map((e) => countWords(e.text));
  const hours = countBy(entries, (e) => new Date(e.ts * 1000).getHours(), 24);
  const months = countBy(days, (d) => new Date(d * DAY_MS).getUTCMonth(), 12);
  const weekdays = countBy(days, (d) => new Date(d * DAY_MS).getUTCDay(), 7);
  const best = entries
    .map((e, i) => ({ e, score: scoreEntry(e.text), words: wordCounts[i] }))
    .sort((a, b) => b.score - a.score || b.words - a.words || b.e.date - a.e.date)[0];

  const othersBits = latestEntries(all.entries || []).filter((e) => inYear(e.date) && e.user !== name);
  const perUser = new Map();
  for (const e of othersBits) perUser.set(e.user, (perUser.get(e.user) || 0) + 1);
  const yearDays = [...perUser].map(([user, n]) => ({ user, n }));
  const others = [...new Set((all.entries || []).map((e) => e.user))].filter((u) => u !== name);

  const peakHour = argmax(hours);
  const peakMonth = argmax(months);
  return {
    name,
    year,
    range,
    start,
    dayToEntry,
    first: entries[0],
    days: days.length,
    possible,
    sinceJoined: joined > start,
    streak: longestRun(days),
    words: wordCounts.reduce((a, b) => a + b, 0),
    fullTen: wordCounts.filter((w) => w >= 10).length,
    top: topWords(entries, 5),
    hours,
    peakHour,
    persona: postingPersona(peakHour),
    months,
    peakMonth,
    weekday: new Date(Date.UTC(2000, 0, 2 + argmax(weekdays))).toLocaleString("en-US", { weekday: "long", timeZone: "UTC" }).toLowerCase(),
    best,
    mentioned: topMention(entries.flatMap((e) => others.filter((u) => mentions(e, u)).map((u) => [u, e]))),
    mentionedBy: topMention(othersBits.filter((e) => mentions(e, name)).map((e) => [e.user, e])),
    rank: 1 + yearDays.filter((u) => u.n > days.length).length,
    people: yearDays.length + 1,
    everyoneDays: yearDays.reduce((a, u) => a + u.n, days.length),
  };
}

function slide(...children) {
  const s = el("section", "wrapped-slide");
  s.append(...children);
  return s;
}

function quote(text) {
  const q = el("blockquote", "wrapped-quote");
  renderEntryText(q, text);
  return q;
}

function bars(values, labels) {
  const max = Math.max(...values, 1);
  const peak = argmax(values);
  const chart = el("div");
  const row = el("div", "wrapped-bars");
  values.forEach((v, i) => {
    const bar = el("span", i === peak ? "peak" : "");
    bar.style.setProperty("--v", v / max);
    row.append(bar);
  });
  chart.append(row);
  if (labels) {
    const labelRow = el("div", "wrapped-bar-labels");
    for (const l of labels) labelRow.append(el("span", "", l));
    chart.append(labelRow);
  }
  return chart;
}

function statGrid(pairs) {
  const dl = el("dl", "wrapped-stats");
  for (const [label, value] of pairs) {
    const item = el("div");
    item.append(el("dt", "", label), el("dd", "", value));
    dl.append(item);
  }
  return dl;
}

function topList(top) {
  const ol = el("ol", "wrapped-top");
  for (const [word, n] of top) {
    const li = el("li");
    li.append(el("span", "", word), el("span", "wrapped-muted", `${n}×`));
    ol.append(li);
  }
  return ol;
}

function monthWall(s, { compact = false, reveal = false } = {}) {
  const wall = el("div", `wrapped-wall${compact ? " wrapped-wall-compact" : ""}${reveal ? " wrapped-reveal" : ""}`);
  const heat = entryHeat(s.dayToEntry);
  const lit = [];
  for (let m = 0; m < 12; m++) {
    const first = new Date(s.range.start.getFullYear(), s.range.start.getMonth() + m, 1);
    const daysInMonth = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
    const grid = el("div", "wrapped-month-grid");
    for (let d = 1; d <= daysInMonth; d++) {
      const date = new Date(first.getFullYear(), first.getMonth(), d);
      const cell = el("span", "day");
      const { w } = heat(date);
      if (w > 0) {
        cell.dataset.w = String(w);
        lit.push(cell);
      }
      if (d === 1) cell.style.gridColumnStart = String(date.getDay() + 1);
      grid.append(cell);
    }
    const month = el("div", "wrapped-month");
    month.append(el("span", "wrapped-month-name", monthName(first.getMonth(), "short")), grid);
    wall.append(month);
  }
  lit.forEach((cell, i) => cell.style.setProperty("--delay", `${Math.round((i * WRAPPED_REVEAL_MS) / lit.length)}ms`));
  return wall;
}

function entryMeta(e, extra) {
  return [unixDayToISO(e.date), plural(countWords(e.text), "word"), extra].filter(Boolean).join(" - ");
}

function drawGlow(ctx, w, h, at, radii, hsl, alpha) {
  ctx.save();
  ctx.translate(at[0] * w, at[1] * h);
  ctx.scale(radii[0] * w, radii[1] * h);
  const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
  g.addColorStop(0, `hsl(${hsl} / ${alpha})`);
  g.addColorStop(0.6, `hsl(${hsl} / 0)`);
  ctx.fillStyle = g;
  ctx.fillRect(-at[0] / radii[0], -at[1] / radii[1], 1 / radii[0], 1 / radii[1]);
  ctx.restore();
}

function wrappedCanvas(slideEl) {
  const box = slideEl.getBoundingClientRect();
  const style = getComputedStyle(slideEl);
  const pad = parseFloat(style.paddingLeft);
  const parts = [...slideEl.querySelectorAll(".wrapped-lead, .wrapped-stats, .wrapped-wall")].map((n) => n.getBoundingClientRect());
  const top = Math.min(...parts.map((r) => r.top)) - pad;
  const w = box.width;
  const h = Math.max(...parts.map((r) => r.bottom)) + pad - top;
  const scale = WRAPPED_IMAGE_WIDTH / w;

  const canvas = document.createElement("canvas");
  canvas.width = WRAPPED_IMAGE_WIDTH;
  canvas.height = Math.round(h * scale);
  const ctx = canvas.getContext("2d");
  ctx.scale(scale, scale);

  const hue = parseFloat(style.getPropertyValue("--wh"));
  ctx.fillStyle = style.backgroundColor;
  ctx.fillRect(0, 0, w, h);
  drawGlow(ctx, w, h, [0, 0], [1.2, 0.7], `${hue} 80% 60%`, 0.3);

  const at = (n) => {
    const r = n.getBoundingClientRect();
    return { x: r.left - box.left, y: r.top - top, w: r.width, h: r.height };
  };
  for (const n of slideEl.querySelectorAll(".wrapped-wall .day")) {
    const cs = getComputedStyle(n);
    const r = at(n);
    ctx.fillStyle = cs.backgroundColor;
    ctx.beginPath();
    ctx.roundRect(r.x, r.y, r.w, r.h, parseFloat(cs.borderTopLeftRadius));
    ctx.fill();
  }
  ctx.textBaseline = "middle";
  for (const n of slideEl.querySelectorAll(".wrapped-lead, .wrapped-stats dt, .wrapped-stats dd, .wrapped-month-name")) {
    const cs = getComputedStyle(n);
    const r = at(n);
    ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    ctx.letterSpacing = cs.letterSpacing === "normal" ? "0px" : cs.letterSpacing;
    ctx.fillStyle = cs.color;
    ctx.fillText(cs.textTransform === "uppercase" ? n.textContent.toUpperCase() : n.textContent, r.x, r.y + r.h / 2);
  }
  return canvas;
}

function wrappedImage(slideEl) {
  return document.fonts.ready.then(() => new Promise((resolve) => wrappedCanvas(slideEl).toBlob(resolve, "image/png")));
}

function setIcon(svg, name) {
  svg.firstChild.setAttribute("href", `icons.svg#${name}`);
}

function svgIcon(name) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", "20");
  svg.setAttribute("height", "20");
  svg.setAttribute("aria-hidden", "true");
  svg.append(document.createElementNS(SVG_NS, "use"));
  setIcon(svg, name);
  return svg;
}

function shareButton(label, iconName, action) {
  const b = el("button");
  const circle = el("span", "wrapped-share-icon");
  const icon = svgIcon(iconName);
  const text = el("span", "wrapped-share-label", label);
  circle.append(icon);
  b.append(circle, text);
  b.type = "button";
  b.setAttribute("aria-label", `${label} image`);
  let timer;
  b.addEventListener("click", async () => {
    const result = await action(b.closest(".wrapped-slide")).catch(() => "failed");
    if (!result) return;
    setIcon(icon, result === "failed" ? iconName : "check");
    text.textContent = result;
    clearTimeout(timer);
    timer = setTimeout(() => {
      setIcon(icon, iconName);
      text.textContent = label;
    }, 1500);
  });
  return b;
}

function shareRow(s) {
  const filename = `bitlog-wrapped-${s.year}-${s.name}.png`;
  const copy = shareButton("copy", "copy", async (slideEl) => {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": wrappedImage(slideEl) })]);
    return "copied!";
  });
  copy.hidden = !(window.ClipboardItem && navigator.clipboard?.write);
  const save = shareButton("save", "download", async (slideEl) => {
    const blob = await wrappedImage(slideEl);
    const file = new File([blob], filename, { type: "image/png" });
    if (isMobile() && navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file] }).catch(() => {});
      return null;
    }
    const a = el("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    return "saved!";
  });
  const row = el("div", "wrapped-share");
  row.append(copy, save);
  return row;
}

function wrappedSlides(s) {
  const lead = (t) => el("p", "wrapped-lead", t);
  const big = (t, extra = "") => el("p", `wrapped-big ${extra}`.trim(), t);
  const line = (t) => el("p", "wrapped-line", t);
  const meta = (t) => el("p", "wrapped-meta", t);
  const topWord = s.top[0]?.[0] ?? "none yet";
  const since = s.sinceJoined ? "you joined" : shortDate(s.start, s.year);
  const mentionSlide = (text, m) => m && slide(
    lead(text),
    big(`@${m.user}`, "wrapped-word"),
    line(`in ${plural(m.n, "bit")}. the latest:`),
    quote(m.latest.text),
    meta(entryMeta(m.latest)),
  );

  return [
    slide(
      lead(`@${s.name}`),
      big(String(s.year)),
      line("your year on bitlog, ten words at a time."),
      el("p", "wrapped-hint", "tap the sides or use the arrow keys"),
    ),
    slide(
      lead("your first bit of the year"),
      quote(s.first.text),
      meta(entryMeta(s.first)),
    ),
    slide(
      lead("you showed up on"),
      big(s.days.toLocaleString()),
      line(`days, ${Math.round((100 * s.days) / s.possible)}% of the ${s.possible} since ${since}.`),
      monthWall(s, { reveal: true }),
    ),
    slide(
      lead("your longest streak was"),
      big(s.streak.len.toLocaleString()),
      line(s.streak.len === 1
        ? "day. every streak starts somewhere."
        : `days in a row, ${shortDate(s.streak.start, s.year)} to ${shortDate(s.streak.end, s.year)}.`),
    ),
    slide(
      lead("you wrote"),
      big(s.words.toLocaleString()),
      line(`words. ${plural(s.fullTen, "bit")} used all ten.${s.top.length ? " the words you came back to most:" : ""}`),
      topList(s.top),
    ),
    slide(
      lead("your busiest month was"),
      big(monthName(s.peakMonth, "long"), "wrapped-word"),
      bars(s.months, s.months.map((_, m) => monthName(m, "narrow"))),
      line(`${plural(s.months[s.peakMonth], "day")} logged. ${s.weekday} was your favorite day to post.`),
    ),
    slide(
      lead("you're a"),
      big(s.persona, "wrapped-word"),
      bars(s.hours, ["12a", "", "", "", "", "", "6a", "", "", "", "", "", "12p", "", "", "", "", "", "6p", "", "", "", "", ""]),
      line(`most of your bits land around ${hourLabel(s.peakHour)}.`),
    ),
    slide(
      lead("your highest-scoring bit"),
      quote(s.best.e.text),
      meta(entryMeta(s.best.e, `scored ${s.best.score}/10`)),
    ),
    mentionSlide("who you mentioned most", s.mentioned),
    mentionSlide("who mentioned you most", s.mentionedBy),
    slide(
      lead("by days logged, you ranked"),
      big(`#${s.rank}`),
      line(`of ${s.people.toLocaleString()} ${s.people === 1 ? "person" : "people"}. together, everyone logged ${s.everyoneDays.toLocaleString()} days this year.`),
    ),
    slide(
      lead(`@${s.name}'s ${s.year} on bitlog`),
      statGrid([
        ["days logged", s.days.toLocaleString()],
        ["longest streak", plural(s.streak.len, "day")],
        ["words", s.words.toLocaleString()],
        ["top word", topWord],
        ["busiest month", monthName(s.peakMonth, "long")],
        ["you're a", s.persona],
      ]),
      monthWall(s, { compact: true }),
      shareRow(s),
    ),
  ].filter(Boolean);
}

function showWrappedSlide(i) {
  const slides = [...wrappedSlidesEl.children];
  wrappedIndex = Math.max(0, Math.min(i, slides.length - 1));
  slides.forEach((s, j) => s.classList.toggle("active", j === wrappedIndex));
  [...wrappedProgress.children].forEach((p, j) => p.classList.toggle("done", j <= wrappedIndex));
  $("#wrapped-prev").hidden = wrappedIndex === 0;
  $("#wrapped-next").hidden = wrappedIndex === slides.length - 1;
}

function setWrappedSlides(slides) {
  wrappedSlidesEl.replaceChildren(...slides);
  wrappedProgress.replaceChildren(...slides.map(() => el("span")));
  showWrappedSlide(0);
}

async function openWrapped() {
  const name = wrappedUser;
  const year = wrappedSeasonYear();
  const notice = (text) => [slide(el("p", "wrapped-lead", `@${name}`), el("p", "wrapped-line", text))];
  wrappedEl.hidden = false;
  document.body.classList.add("wrapped-open");
  wrappedCard.focus();
  setWrappedSlides([slide(el("p", "wrapped-line", "unwrapping…"))]);
  let slides;
  try {
    const s = await wrappedStats(name, year);
    slides = s ? wrappedSlides(s) : notice(`no bits in ${year}. see you next january.`);
  } catch {
    slides = notice("couldn't load your wrapped. try again in a bit.");
  }
  if (wrappedEl.hidden || name !== wrappedUser) return;
  setWrappedSlides(slides);
}

function closeWrapped() {
  wrappedEl.hidden = true;
  document.body.classList.remove("wrapped-open");
  wrappedBtn.focus();
}

wrappedBtn.addEventListener("click", openWrapped);
document.addEventListener("bitlog:account", () => {
  updateWrappedButton();
  if (!wrappedEl.hidden && wrappedBtn.hidden) closeWrapped();
});
$("#wrapped-close").addEventListener("click", closeWrapped);
wrappedEl.addEventListener("click", (e) => {
  if (e.target === wrappedEl) closeWrapped();
});

function wrappedSideStep(e) {
  const r = wrappedCard.getBoundingClientRect();
  return e.clientX - r.left < r.width / 3 ? -1 : 1;
}

let swipeStartX = null;
let swiped = false;

wrappedCard.addEventListener("pointerdown", (e) => {
  swipeStartX = e.clientX;
  swiped = false;
});
wrappedCard.addEventListener("pointerup", (e) => {
  if (swipeStartX === null) return;
  const dx = e.clientX - swipeStartX;
  swipeStartX = null;
  if (Math.abs(dx) < WRAPPED_SWIPE_PX) return;
  swiped = true;
  showWrappedSlide(wrappedIndex + (dx < 0 ? 1 : -1));
});
wrappedCard.addEventListener("click", (e) => {
  if (swiped) {
    swiped = false;
    return;
  }
  if (e.target.closest("a, button:not(.wrapped-nav)")) return;
  const nav = e.target.closest(".wrapped-nav");
  showWrappedSlide(wrappedIndex + (nav ? (nav.id === "wrapped-prev" ? -1 : 1) : wrappedSideStep(e)));
});
wrappedCard.addEventListener("pointermove", (e) => {
  wrappedCard.dataset.side = wrappedSideStep(e) < 0 ? "prev" : "next";
});
wrappedCard.addEventListener("pointerleave", () => {
  delete wrappedCard.dataset.side;
});
document.addEventListener("keydown", (e) => {
  if (wrappedEl.hidden) return;
  if (e.key === "Escape") closeWrapped();
  else if (e.key === "ArrowLeft") showWrappedSlide(wrappedIndex - 1);
  else if (e.key === "ArrowRight" || e.key === " ") {
    e.preventDefault();
    showWrappedSlide(wrappedIndex + 1);
  }
});
document.addEventListener("focusin", (e) => {
  if (!wrappedEl.hidden && !wrappedEl.contains(e.target)) wrappedCard.focus();
});
