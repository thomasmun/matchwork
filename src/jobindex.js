// Matchwork's company index.
// A scheduled job (every minute) checks a small batch of company job boards on Greenhouse, Lever and Ashby, keeps
// their US and remote openings in Cloudflare D1, and searches look through that stored index instead of checking
// a handful of companies live. Built to stay inside Cloudflare's free plan:
//   - each run checks INDEX_BATCH boards (default 15), well under the 50 outside requests a run may make
//   - one row per company (its jobs stored together), rewritten only when its openings change
//   - a full-text table of job titles per company, so a search reads only the companies that match
// Boards that disappear are dropped after 3 failed checks. New boards are found from search results and from
// companies visitors add, so the index keeps growing on its own.

import { SEED } from './seed.js';

const H = 3600e3, DAY = 24 * H;
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS companies (key TEXT PRIMARY KEY, sys TEXT NOT NULL, token TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
     next INTEGER NOT NULL DEFAULT 0, checked INTEGER NOT NULL DEFAULT 0, fails INTEGER NOT NULL DEFAULT 0, njobs INTEGER NOT NULL DEFAULT 0,
     hash TEXT NOT NULL DEFAULT '', jobs TEXT NOT NULL DEFAULT '[]', active INTEGER NOT NULL DEFAULT 1)`,
  `CREATE INDEX IF NOT EXISTS companies_next ON companies(active, next)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS titles USING fts5(key UNINDEXED, t, tokenize = 'porter unicode61')`,
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`
];
const SYSTEMS = ['greenhouse', 'lever', 'ashby'];
const TOKEN_RE = /^[a-z0-9][a-z0-9_.%-]{1,59}$/i;
const keyOf = (sys, token) => sys + ':' + token;

let ready = false;
async function ensure(env) {
  if (ready) return;
  await env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)));
  ready = true;
}
const getMeta = async (env, k) => { const r = await env.DB.prepare('SELECT v FROM meta WHERE k = ?').bind(k).first(); return r ? JSON.parse(r.v) : null; };
const setMeta = (env, k, v) => env.DB.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind(k, JSON.stringify(v));

// ---------- adding companies ----------
const pretty = t => decodeURIComponent(String(t)).replace(/[-_.]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase()).trim();
function rowsToInsert(list) {
  return list.filter(([sys, token]) => SYSTEMS.includes(sys) && TOKEN_RE.test(String(token || '')))
    .map(([sys, token, name, first]) => { token = sys === 'ashby' ? String(token) : String(token).toLowerCase();
      return { k: keyOf(sys, token), s: sys, t: token, n: String(name || '').slice(0, 80), x: first ? 0 : 1 }; });
}
// One statement no matter how many rows; rows that already exist cost nothing
export async function addCompanies(env, list) {
  if (!env.DB) return 0;
  const rows = rowsToInsert(list);
  if (!rows.length) return 0;
  await ensure(env);
  const r = await env.DB.prepare(`INSERT OR IGNORE INTO companies (key, sys, token, name, next)
    SELECT json_extract(value, '$.k'), json_extract(value, '$.s'), json_extract(value, '$.t'), json_extract(value, '$.n'), json_extract(value, '$.x') FROM json_each(?)`)
    .bind(JSON.stringify(rows)).run();
  return (r.meta && r.meta.changes) || 0;
}
// Job-board links inside other listings ("apply at boards.greenhouse.io/acme") point to more companies to index
const LINKS = [['greenhouse', /(?:job-boards|boards)(?:\.eu)?\.greenhouse\.io\/(?:embed\/job_board\?for=)?([A-Za-z0-9_.-]+)/gi],
  ['lever', /jobs(?:\.eu)?\.lever\.co\/([A-Za-z0-9_.-]+)/gi], ['ashby', /jobs\.ashbyhq\.com\/([A-Za-z0-9_.%-]+)/gi]];
export function boardsInText(text) {
  const out = [];
  for (const [sys, re] of LINKS) for (const m of String(text || '').matchAll(re)) if (!/^(embed|v1|api|jobs?)$/i.test(m[1])) out.push([sys, m[1]]);
  return out;
}

async function seedStep(env) {
  const done = await getMeta(env, 'seeded');
  if (done && done.v === 1 && done.done) return null;
  const all = [];
  for (const sys of SYSTEMS) for (const line of String(SEED[sys] || '').split('\n')) { const [t, n] = line.split('|'); if (t) all.push([sys, t, n || '', !!n]); }
  const at = (done && done.v === 1 && done.at) || 0, chunk = all.slice(at, at + 2500);
  await addCompanies(env, chunk);
  const next = at + chunk.length;
  await setMeta(env, 'seeded', { v: 1, at: next, done: next >= all.length, total: all.length }).run();
  return { added: chunk.length, at: next, total: all.length };
}

// ---------- reading one company's board ----------
const US_STATES = new Set('AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC'.split(' '));
const STATE_NAMES = /\b(alabama|alaska|arizona|arkansas|california|colorado|connecticut|delaware|florida|georgia|hawaii|idaho|illinois|indiana|iowa|kansas|kentucky|louisiana|maine|maryland|massachusetts|michigan|minnesota|mississippi|missouri|montana|nebraska|nevada|new hampshire|new jersey|new mexico|new york|north carolina|north dakota|ohio|oklahoma|oregon|pennsylvania|rhode island|south carolina|south dakota|tennessee|texas|utah|vermont|virginia|washington|west virginia|wisconsin|wyoming)\b/;
const US_CITIES = /\b(new york|nyc|san francisco|sf bay|bay area|los angeles|seattle|boston|chicago|austin|denver|atlanta|miami|dallas|houston|philadelphia|washington,? d\.?c|arlington|mclean|reston|palo alto|mountain view|menlo park|san jose|san diego|portland|phoenix|nashville|minneapolis|pittsburgh|salt lake|raleigh|charlotte|detroit|columbus|brooklyn|cambridge, ma|santa monica|irvine|oakland)\b/;
const FOREIGN = /\b(uk|united kingdom|london|england|ireland|dublin|europe|emea|germany|berlin|munich|france|paris|spain|madrid|barcelona|italy|netherlands|amsterdam|poland|warsaw|portugal|lisbon|sweden|stockholm|denmark|norway|finland|switzerland|zurich|austria|belgium|czech|romania|ukraine|israel|tel aviv|india|bangalore|bengaluru|hyderabad|pune|mumbai|delhi|singapore|japan|tokyo|korea|seoul|china|shanghai|beijing|hong kong|taiwan|australia|sydney|melbourne|new zealand|canada|toronto|vancouver|montreal|ontario|mexico|brazil|são paulo|sao paulo|argentina|colombia|chile|latam|apac|philippines|manila|vietnam|indonesia|malaysia|south africa|nigeria|kenya|egypt|uae|dubai|saudi|turkey|istanbul)\b/;
export function usJob(loc) {
  const l = String(loc || '').toLowerCase();
  if (!l.trim()) return false;
  if (/united states|\busa?\b|\bus-|u\.s\./.test(l) || US_CITIES.test(l) || STATE_NAMES.test(l)) return true;
  if ([...String(loc).matchAll(/(?:,|\s-)\s*([A-Z]{2})\b/g)].some(m => US_STATES.has(m[1]))) return true;
  if (/remote|anywhere|distributed/.test(l)) return !FOREIGN.test(l) || /north america|americas/.test(l);
  return false;
}
const isoDay = s => { const t = Date.parse(s || ''); return isNaN(t) ? 0 : Math.floor(t / DAY); };
const short = c => { c = String(c || '').toLowerCase(); return /intern/.test(c) ? 'i' : /part/.test(c) ? 'p' : /contract|freelance|temp/.test(c) ? 'c' : /full/.test(c) ? 'f' : ''; };
const unhtml = s => String(s || '').replace(/&amp;/g, '&').replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
const MAX_BYTES = 1.5e6, MAX_JOBS = 400;

async function readBoard(sys, token) {
  const url = sys === 'greenhouse' ? `https://boards-api.greenhouse.io/v1/boards/${token}/jobs`
    : sys === 'lever' ? `https://api.lever.co/v0/postings/${token}?mode=json`
    : `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(token)}`;
  const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 9000);
  let r;
  try { r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Matchwork/1.0 (+https://matchwork.tommun76.workers.dev)' }, signal: ac.signal }); }
  catch { clearTimeout(tm); return { status: 'retry' }; }
  clearTimeout(tm);
  if (r.status === 404 || r.status === 410) return { status: 'gone' };
  if (!r.ok) return { status: 'retry' };
  const len = +(r.headers.get('content-length') || 0);
  if (len > MAX_BYTES) { try { r.body && r.body.cancel(); } catch {} return { status: 'big' }; }
  const text = await r.text();
  if (text.length > MAX_BYTES) return { status: 'big' };
  let d; try { d = JSON.parse(text); } catch { return { status: 'retry' }; }
  let jobs = [], name = '';
  if (sys === 'greenhouse') {
    const list = (d && d.jobs) || [];
    name = (list[0] && list[0].company_name) || '';
    jobs = list.map(j => [String(j.id), unhtml(j.title), (j.location && j.location.name) || '', j.absolute_url || '', isoDay(j.first_published || j.updated_at), '']);
  } else if (sys === 'lever') {
    if (!Array.isArray(d)) return { status: 'gone' };
    jobs = d.map(j => [String(j.id), unhtml(j.text), [(j.categories && j.categories.location) || '', ...((j.categories && j.categories.allLocations) || [])].filter(Boolean).join('; ') + (j.workplaceType === 'remote' ? '; Remote' : ''),
      j.hostedUrl || '', j.createdAt ? Math.floor(j.createdAt / DAY) : 0, short(j.categories && j.categories.commitment)]);
  } else {
    if (!d || !Array.isArray(d.jobs)) return { status: 'gone' };
    jobs = d.jobs.filter(j => j.isListed !== false).map(j => [String(j.id), unhtml(j.title),
      [j.location, ...(j.secondaryLocations || []).map(x => x.location)].filter(Boolean).join('; ') + (j.isRemote ? '; Remote' : ''), j.jobUrl || '', isoDay(j.publishedAt), short(j.employmentType)]);
  }
  jobs = jobs.filter(j => j[1] && /^https:\/\//.test(j[3]) && usJob(j[2])).sort((a, b) => b[4] - a[4]).slice(0, MAX_JOBS);
  return { status: 'ok', jobs, name };
}
const hashOf = jobs => { let x = 0; for (const j of jobs) for (const c of j[0] + j[1] + j[2]) x = (x * 31 + c.charCodeAt(0)) | 0; return jobs.length + ':' + (x >>> 0).toString(36); };

// ---------- the scheduled run ----------
export async function runIndex(env) {
  if (!env.DB) return { skipped: 'no DB binding' };
  await ensure(env);
  const now = Date.now(), seeded = await seedStep(env);
  const batch = Math.max(1, Math.min(40, +env.INDEX_BATCH || 15));
  const { results: due } = await env.DB.prepare('SELECT key, sys, token, name, hash, fails, njobs FROM companies WHERE active = 1 AND next <= ? ORDER BY next LIMIT ?').bind(now, batch).all();
  const out = await Promise.all((due || []).map(async c => ({ c, r: await readBoard(c.sys, c.token).catch(() => ({ status: 'retry' })) })));
  const st = [], tally = { ok: 0, changed: 0, gone: 0, retry: 0, big: 0, jobs: 0 };
  const jitter = () => Math.floor(Math.random() * 2 * H);
  for (const { c, r } of out) {
    tally[r.status === 'ok' ? 'ok' : r.status]++;
    if (r.status === 'gone') {
      const f = c.fails + 1;
      st.push(env.DB.prepare('UPDATE companies SET fails = ?, active = ?, next = ?, checked = ? WHERE key = ?').bind(f, f >= 3 ? 0 : 1, now + f * DAY, now, c.key));
      if (c.njobs) st.push(env.DB.prepare('DELETE FROM titles WHERE key = ?').bind(c.key), env.DB.prepare("UPDATE companies SET jobs = '[]', njobs = 0, hash = '' WHERE key = ?").bind(c.key));
      continue;
    }
    if (r.status === 'retry') { st.push(env.DB.prepare('UPDATE companies SET next = ? WHERE key = ?').bind(now + H + jitter(), c.key)); continue; }
    if (r.status === 'big') { st.push(env.DB.prepare('UPDATE companies SET next = ?, checked = ? WHERE key = ?').bind(now + 7 * DAY, now, c.key)); continue; }
    tally.jobs += r.jobs.length;
    const name = c.name || r.name || pretty(c.token), next = now + (r.jobs.length ? 6 * H : 3 * DAY) + jitter(), h = hashOf(r.jobs);
    if (h === c.hash) { st.push(env.DB.prepare('UPDATE companies SET next = ?, checked = ?, fails = 0, name = ? WHERE key = ?').bind(next, now, name, c.key)); continue; }
    tally.changed++;
    st.push(env.DB.prepare('UPDATE companies SET next = ?, checked = ?, fails = 0, name = ?, hash = ?, njobs = ?, jobs = ? WHERE key = ?').bind(next, now, name, h, r.jobs.length, JSON.stringify(r.jobs), c.key));
    if (c.njobs || c.hash) st.push(env.DB.prepare('DELETE FROM titles WHERE key = ?').bind(c.key));
    if (r.jobs.length) st.push(env.DB.prepare('INSERT INTO titles (key, t) VALUES (?, ?)').bind(c.key, r.jobs.map(j => j[1]).join(' \n ')));
  }
  // Totals for the website, refreshed about once an hour (it reads every company row, so not every run)
  const last = await getMeta(env, 'stats');
  if (!last || now - last.at > H || seeded) {
    const s = await env.DB.prepare('SELECT COUNT(*) AS boards, SUM(active) AS active, SUM(CASE WHEN njobs > 0 THEN 1 ELSE 0 END) AS hiring, SUM(njobs) AS jobs, SUM(CASE WHEN checked > 0 THEN 1 ELSE 0 END) AS checked FROM companies').first();
    st.push(setMeta(env, 'stats', { at: now, boards: s.boards || 0, active: s.active || 0, hiring: s.hiring || 0, jobs: s.jobs || 0, checked: s.checked || 0 }));
  }
  st.push(setMeta(env, 'lastrun', { at: now, ...tally, checked: (due || []).length }));
  for (let i = 0; i < st.length; i += 50) await env.DB.batch(st.slice(i, i + 50));
  return { seeded, ...tally, checked: (due || []).length };
}

export async function indexStats(env) {
  if (!env.DB) return null;
  try { await ensure(env); const [s, l] = await Promise.all([getMeta(env, 'stats'), getMeta(env, 'lastrun')]); return s ? { ...s, lastRun: l } : { boards: 0, hiring: 0, jobs: 0, lastRun: l }; }
  catch { return null; }
}

// ---------- searching the index ----------
const ftsWord = k => String(k || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').trim().replace(/\s+/g, ' ');
// Returns jobs in the same shape the live company-board readers use, plus which boards the index already covers
export async function searchIndex(env, q, liveKeys) {
  const empty = { jobs: [], covered: new Set(), companies: 0 };
  if (!env.DB) return empty;
  try {
    await ensure(env);
    const words = [...new Set(q.match.map(ftsWord).filter(w => w.length > 1))].slice(0, 8);
    let covered = new Set();
    if (liveKeys.length) {
      const { results } = await env.DB.prepare(`SELECT key FROM companies WHERE key IN (SELECT value FROM json_each(?)) AND checked > ?`).bind(JSON.stringify(liveKeys), Date.now() - 12 * H).all();
      covered = new Set((results || []).map(r => r.key));
    }
    if (!words.length) return { ...empty, covered };
    const internOnly = q.types.length && q.types.every(t => t === 'internship');
    const match = '(' + words.map(w => `"${w}"`).join(' OR ') + ')' + (internOnly ? ' AND (intern* OR "co op" OR coop OR apprentice*)' : '');
    const { results: hits } = await env.DB.prepare('SELECT key FROM titles WHERE titles MATCH ? ORDER BY rank LIMIT 80').bind(match).all();
    const keys = (hits || []).map(h => h.key);
    if (!keys.length) return { ...empty, covered };
    // The database picks out the matching openings, so only those come back to the Worker
    const like = words.map(() => "lower(json_extract(j.value, '$[1]')) LIKE ?").join(' OR ');
    const intern = internOnly ? " AND (lower(json_extract(j.value, '$[1]')) LIKE '%intern%' OR lower(json_extract(j.value, '$[1]')) LIKE '%co-op%' OR lower(json_extract(j.value, '$[1]')) LIKE '%apprentic%')" : '';
    const { results: rows } = await env.DB.prepare(`SELECT c.key, c.sys, c.token, c.name, j.value AS job FROM companies c, json_each(c.jobs) j
      WHERE c.key IN (SELECT value FROM json_each(?)) AND c.active = 1 AND (${like})${intern} LIMIT 500`).bind(JSON.stringify(keys), ...words.map(w => '%' + w + '%')).all();
    const jobs = [], cos = new Set();
    for (const r of rows || []) {
      let x; try { x = JSON.parse(r.job); } catch { continue; }
      const [id, title, loc, url, day, ty] = x; cos.add(r.key);
      jobs.push({ sys: r.sys, token: r.token, id, co: r.name, title, loc, url, created: day ? new Date(day * DAY).toISOString() : '',
        commitment: { i: 'Internship', p: 'Part-time', c: 'Contract', f: 'Full-time' }[ty] || '', fromIndex: true });
    }
    return { jobs, covered, companies: cos.size };
  } catch (e) {
    return { ...empty, error: String(e && e.message || e) };
  }
}
