// Matchwork backend: serves the site, searches company career pages, Workable and Himalayas, and runs a fixed set of AI tasks on Cloudflare Workers AI.
// The browser can't send arbitrary prompts: only the tasks below exist.

import { runIndex, searchIndex, indexStats, addCompanies, boardsInText } from './jobindex.js';

const PAGE = '<p>Deploy this folder with <code>npx wrangler deploy</code> so the website in /public is served.</p>';
const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: HEADERS });

// ---------- small helpers ----------
const mem = new Map();   // per-isolate cache (best effort)
const hits = new Map();  // per-isolate rate limiting (best effort)

function limited(ip, kind, max, windowMs) {
  const key = kind + ':' + ip, now = Date.now();
  const recent = (hits.get(key) || []).filter(t => now - t < windowMs);
  if (recent.length >= max) { hits.set(key, recent); return true; }
  recent.push(now); hits.set(key, recent);
  if (hits.size > 5000) hits.clear();
  return false;
}

async function cacheGet(env, key) {
  const m = mem.get(key);
  if (m && m.exp > Date.now()) return m.value;
  if (env.CACHE) {
    try { const v = await env.CACHE.get(key, 'json'); if (v) { mem.set(key, { value: v, exp: Date.now() + 3600e3 }); return v; } } catch {}
  }
  return null;
}
// KV's free plan allows 1,000 writes a day, so only finished searches and AI results are saved there.
// Raw job-source lists stay in memory. If KV refuses a write (daily limit), this copy stops trying for an hour.
let kvOffUntil = 0;
async function cachePut(env, key, value, ttlSeconds = 3600, toKV = true) {
  mem.set(key, { value, exp: Date.now() + ttlSeconds * 1000 });
  if (mem.size > 500) mem.delete(mem.keys().next().value);
  if (toKV && env.CACHE && Date.now() > kvOffUntil) { try { await env.CACHE.put(key, JSON.stringify(value), { expirationTtl: Math.max(60, ttlSeconds) }); } catch { kvOffUntil = Date.now() + 3600e3; } }
}

async function readBody(req, maxBytes = 80000) {
  const text = await req.text();
  if (text.length > maxBytes) throw Object.assign(new Error('too_large'), { status: 413 });
  try { return JSON.parse(text || '{}'); } catch { throw Object.assign(new Error('bad_json'), { status: 400 }); }
}
const str = (v, max) => String(v ?? '').slice(0, max);
const strip = s => String(s || '').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();

// ---------- router ----------
export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const ip = req.headers.get('cf-connecting-ip') || 'local';
    try {
      if (url.pathname === '/api/search' && req.method === 'POST') return await search(req, env, ip, ctx);
      if (url.pathname === '/api/ai' && req.method === 'POST') return await ai(req, env, ip);
      if (url.pathname === '/api/company' && req.method === 'POST') return await findCompany(req, env, ip);
      if (url.pathname === '/api/selftest') return await selftest(env, ip);
      if (url.pathname === '/test') return new Response(TEST_PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } });
      if (url.pathname === '/api/health') return json({ ok: true, jobs: true, ai: !!env.AI, index: await indexStats(env), note: !env.AI ? 'Add a Workers AI binding named AI' : 'All set' });
      if (url.pathname.startsWith('/api/')) return json({ error: 'not_found' }, 404);
      if (env.ASSETS) return env.ASSETS.fetch(req);
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) return new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } });
      return new Response('Not found', { status: 404 });
    } catch (e) {
      return json({ error: e.message || 'server_error' }, e.status || 500);
    }
  },
  // Every minute: check the next batch of company job boards for the index (see jobindex.js)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runIndex(env).catch(e => console.log('index run failed', e && e.message)));
  }
};

// ---------- job search (company career pages, Workable, Himalayas) ----------
// The built-in company list lives in one place: DEFAULT_BOARDS in public/index.html. The browser sends the
// companies to check with each search (built-in ones picked for the search, plus any the visitor added).

const US_STATES = new Set('AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC'.split(' '));
const LEVEL_NAMES = { entry: ['Entry Level', 'Internship'], mid: ['Mid Level'], senior: ['Senior Level', 'Management'] };
const lower = s => String(s || '').toLowerCase();

function htmlToText(html) {
  let s = String(html || '');
  for (let i = 0; i < 2 && /&lt;|&gt;/.test(s); i++) s = decode(s); // Greenhouse double-encodes
  s = s.replace(/<\s*(br|\/p|\/div|\/h\d|\/li)\s*\/?>/gi, '\n').replace(/<\s*li[^>]*>/gi, '• ').replace(/<[^>]+>/g, '');
  return decode(s).replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
}
function decode(s) {
  return String(s).replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&');
}
function levelOfTitle(t) {
  t = String(t || '');
  if (/\bintern(ship)?s?\b|\b(entry[- ]?level|junior|jr\.?|associate|assistant|trainee|apprentice|new grads?|graduate|coordinator)\b/i.test(t)) return 'entry';
  if (/\b(senior|sr\.?|manager|director|head of|lead|principal|staff|vp|vice president|chief|executive director|supervisor|architect)\b/i.test(t)) return 'senior';
  if (/\b(ii|iii|mid[- ]?level|intermediate|experienced)\b/i.test(t)) return 'mid';
  return '';
}
const wordRe = k => new RegExp('(^|[^a-z0-9])' + k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + 's?([^a-z0-9]|$)', 'i');
const relevance = (text, kws) => kws.reduce((n, k) => n + (k && wordRe(k).test(lower(text)) ? 1 : 0), 0);
function placeOk(loc, places, remote) {
  const l = lower(loc);
  if (/remote|anywhere|flexible/.test(l)) return remote || !places.length;
  if (/^\d+ locations?$/.test(l.trim())) return true; // Workday hides multi-city lists; the posting itself shows them
  if (places.length) return places.some(p => l.includes(lower(p.split(',')[0]).trim()));
  // no places: US only
  return /united states|\busa?\b/.test(l) || [...String(loc || '').matchAll(/,\s*([A-Z]{2})\b/g)].some(m => US_STATES.has(m[1]));
}

async function cachedJSON(env, key, url, ttl = 3600) {
  const hit = await cacheGet(env, key);
  if (hit) return hit;
  const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Matchwork/1.0' } });
  if (r.status === 429) throw Object.assign(new Error('rate_limited'), { status: 429 });
  if (!r.ok) throw Object.assign(new Error('source_error'), { status: r.status });
  const data = await readJSON(r);
  await cachePut(env, key, data, ttl, false);
  return data;
}
// A web page instead of data usually means the site showed a bot check
async function readJSON(r) {
  const body = await r.text();
  if (/^\s*</.test(body)) throw Object.assign(new Error('blocked'), { status: 'blocked' });
  return JSON.parse(body);
}

// Find a company's open jobs from its name: big-company directory first, then public job boards
async function findCompany(req, env, ip) {
  if (limited(ip, 'co', 20, 60 * 60e3)) return json({ error: 'too_many' }, 429);
  const b = await readBody(req, 500);
  const name = strip(str(b.name, 60));
  if (name.length < 2) return json({ error: 'bad_name' }, 400);
  const probe = { keywords: [], types: [], levels: [], places: [], remote: true };
  const count = async (sys, token, nm) => { try { return (await boardJobs(env, sys, token, nm, probe)).length; } catch { return -1; } };
  const big = bigFind(name);
  if (big) {
    const [nm, , o] = big;
    for (const [sys, token] of [['workday', o.wd], ['amazon', o.amazon && 'amazon'], ['smartrecruiters', o.sr]]) {
      if (!token) continue;
      const n = await count(sys, token, nm);
      if (n > 0) return json({ found: { sys, token, name: nm, count: n } });
    }
    if (o.link) return json({ found: { sys: 'link', token: o.link, name: nm, count: null } });
  }
  const base = name.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9 ]/g, '').trim();
  const core = base.replace(/ (inc|llc|co|corp|corporation|company|group|technologies|labs)$/, '');
  const slugs = [...new Set([base.replace(/ /g, ''), base.replace(/ /g, '-'), core.replace(/ /g, '')])].filter(s => s.length >= 2).slice(0, 3);
  const tries = [];
  for (const s of slugs) for (const sys of ['greenhouse', 'lever', 'ashby']) tries.push([sys, s]);
  tries.push(['smartrecruiters', name.replace(/[^A-Za-z0-9]/g, '')]);
  const res = await Promise.all(tries.map(async ([sys, s]) => ({ sys, token: s, count: await count(sys, s, name) })));
  const best = res.filter(r => r.count >= 0 && !(r.sys === 'smartrecruiters' && r.count === 0)).sort((a, b) => b.count - a.count)[0];
  if (best && best.count >= 0 && ['greenhouse', 'lever', 'ashby'].includes(best.sys)) await addCompanies(env, [[best.sys, best.token, name, true]]).catch(() => {});
  if (best && best.count > 0) return json({ found: { ...best, name } });
  return json({ found: best ? { ...best, name } : null }); // a real board with no openings right now still counts
}

// Big employers that run their own hiring sites. "wd" = Workday (Matchwork reads it directly),
// "amazon" = Amazon's public job search, "link" = Matchwork can't read it, so it links to the official careers search.
const BIG = [
  ['Google', ['alphabet'], { link: 'https://www.google.com/about/careers/applications/jobs/results/?q=' }],
  ['Apple', [], { link: 'https://jobs.apple.com/en-us/search?search=' }],
  ['Amazon', ['aws', 'amazon web services'], { amazon: 1, link: 'https://www.amazon.jobs/en/search?base_query=' }],
  ['Meta', ['facebook', 'instagram'], { link: 'https://www.metacareers.com/jobs?q=' }],
  ['Microsoft', ['linkedin'], { link: 'https://careers.microsoft.com/' }],
  ['Netflix', [], { link: 'https://explore.jobs.netflix.net/careers?query=' }],
  ['Tesla', [], { link: 'https://www.tesla.com/careers/search/?query=' }],
  ['IBM', [], { link: 'https://www.ibm.com/careers/search?q=' }],
  ['Uber', [], { link: 'https://www.uber.com/us/en/careers/list/?query=' }],
  ['NVIDIA', [], { wd: 'nvidia.wd5.myworkdayjobs.com|nvidia|NVIDIAExternalCareerSite', link: 'https://www.nvidia.com/en-us/about-nvidia/careers/' }],
  ['Salesforce', ['slack', 'tableau'], { wd: 'salesforce.wd12.myworkdayjobs.com|salesforce|External_Career_Site', link: 'https://careers.salesforce.com/en/jobs/?search=' }],
  ['Adobe', [], { wd: 'adobe.wd5.myworkdayjobs.com|adobe|external_experienced', link: 'https://careers.adobe.com/us/en' }],
  ['Intel', [], { wd: 'intel.wd1.myworkdayjobs.com|intel|External', link: 'https://jobs.intel.com/' }],
  ['Nike', ['jordan', 'converse'], { wd: 'nike.wd1.myworkdayjobs.com|nike|nke', link: 'https://careers.nike.com/' }],
  ['Target', [], { wd: 'target.wd5.myworkdayjobs.com|target|targetcareers', link: 'https://corporate.target.com/careers' }],
  ['Walmart', ['sams club'], { link: 'https://careers.walmart.com/' }],
  ['Disney', ['walt disney', 'espn', 'pixar', 'marvel', 'abc', 'hulu'], { wd: 'disney.wd5.myworkdayjobs.com|disney|disneycareer', link: 'https://jobs.disneycareers.com/' }],
  ['Capital One', [], { wd: 'capitalone.wd12.myworkdayjobs.com|capitalone|Capital_One', link: 'https://www.capitalonecareers.com/' }],
  ['Boeing', [], { wd: 'boeing.wd1.myworkdayjobs.com|boeing|EXTERNAL_CAREERS', link: 'https://jobs.boeing.com/' }],
  ['Mastercard', [], { wd: 'mastercard.wd1.myworkdayjobs.com|mastercard|CorporateCareers', link: 'https://careers.mastercard.com/' }],
  ['Comcast', ['nbcuniversal', 'xfinity', 'nbc'], { link: 'https://jobs.comcast.com/en/search-jobs' }],
  ['CVS Health', ['cvs', 'aetna'], { wd: 'cvshealth.wd1.myworkdayjobs.com|cvshealth|CVS_Health_Careers', link: 'https://jobs.cvshealth.com/' }],
  ['Warner Bros. Discovery', ['warner bros', 'hbo', 'cnn', 'discovery'], { wd: 'warnerbros.wd5.myworkdayjobs.com|warnerbros|global', link: 'https://careers.wbd.com/' }],
  ['Visa', [], { link: 'https://corporate.visa.com/en/jobs/' }],
  ['Bosch', ['bosch group', 'robert bosch'], { sr: 'BoschGroup', link: 'https://www.bosch.com/careers/' }],
  ['JPMorgan Chase', ['jpmorgan', 'chase', 'jp morgan'], { link: 'https://careers.jpmorgan.com/' }],
  ['Goldman Sachs', ['goldman'], { link: 'https://www.goldmansachs.com/careers/' }],
  ['Bank of America', ['bofa', 'merrill'], { link: 'https://careers.bankofamerica.com/' }],
  ['Deloitte', [], { link: 'https://apply.deloitte.com/' }],
  ['PwC', ['pricewaterhousecoopers'], { link: 'https://www.pwc.com/us/en/careers.html' }],
  ['EY', ['ernst and young', 'ernst & young'], { link: 'https://careers.ey.com/' }],
  ['KPMG', [], { link: 'https://www.kpmguscareers.com/' }],
  ['Accenture', [], { link: 'https://www.accenture.com/us-en/careers' }],
  ['McKinsey', ['mckinsey & company', 'mckinsey and company'], { link: 'https://www.mckinsey.com/careers/search-jobs?query=' }],
  ['Booz Allen Hamilton', ['booz allen'], { link: 'https://careers.boozallen.com/' }],
  ['Lockheed Martin', ['lockheed'], { link: 'https://www.lockheedmartinjobs.com/' }],
  ['Starbucks', [], { link: 'https://careers.starbucks.com/' }],
  ['Coca-Cola', ['coca cola', 'coke'], { link: 'https://careers.coca-colacompany.com/' }],
  ['PepsiCo', ['pepsi'], { link: 'https://www.pepsicojobs.com/' }],
  ['Procter & Gamble', ['p&g', 'procter and gamble'], { link: 'https://www.pgcareers.com/' }],
  ['Johnson & Johnson', ['j&j', 'johnson and johnson'], { link: 'https://www.careers.jnj.com/' }],
  ['Pfizer', [], { link: 'https://www.pfizer.com/about/careers' }],
  ['Samsung', [], { link: 'https://www.samsung.com/us/careers/' }],
  ['Sony', ['playstation'], { link: 'https://www.sony.com/en/SonyInfo/Careers/' }],
  ['Verizon', [], { link: 'https://www.verizon.com/about/careers' }],
  ['Home Depot', ['the home depot'], { link: 'https://careers.homedepot.com/' }],
  ['Costco', [], { link: 'https://www.costco.com/jobs.html' }],
  ['Marriott', [], { link: 'https://careers.marriott.com/' }],
  ['Kaiser Permanente', ['kaiser'], { link: 'https://www.kaiserpermanentejobs.org/' }]
];
const normName = s => String(s || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');
const bigFind = name => { const n = normName(name); return BIG.find(([nm, al]) => normName(nm) === n || al.some(a => normName(a) === n)); };

async function postCached(env, key, url, body, ttl = 3600) {
  const hit = await cacheGet(env, key);
  if (hit) return hit;
  const send = () => fetch(url, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'Matchwork/1.0' }, body: JSON.stringify(body) });
  let r = await send();
  if (r.status === 429) { await new Promise(s => setTimeout(s, 900)); r = await send(); } // "slow down": wait once and retry
  if (!r.ok) throw Object.assign(new Error('source_error'), { status: r.status });
  const data = await readJSON(r);
  await cachePut(env, key, data, ttl, false);
  return data;
}
const daysAgo = t => { const s = String(t || '').toLowerCase(); const now = Date.now();
  if (/today/.test(s)) return new Date(now).toISOString(); if (/yesterday/.test(s)) return new Date(now - 864e5).toISOString();
  const m = s.match(/(\d+)\+?\s*days?/); return m && !/\+/.test(s) ? new Date(now - +m[1] * 864e5).toISOString() : ''; };
const TOKEN_OK = { greenhouse: /^[a-z0-9_.-]{2,60}$/i, lever: /^[a-z0-9_.-]{2,60}$/i, ashby: /^[a-z0-9_.%-]{2,60}$/i, smartrecruiters: /^[a-z0-9_.-]{2,60}$/i,
  workday: /^[a-z0-9-]+\.wd\d{1,3}\.myworkdayjobs\.com\|[a-z0-9_-]{2,60}\|[a-z0-9_-]{2,80}$/i, amazon: /^amazon$/ };

// One company's open jobs from whichever system it uses
async function boardJobs(env, sys, token, name, q) {
  if (sys === 'greenhouse') {
    const d = await cachedJSON(env, 'gh:' + token, `https://boards-api.greenhouse.io/v1/boards/${token}/jobs`);
    return (d.jobs || []).map(j => ({ sys, token, id: String(j.id), co: name, title: decode(j.title || ''), loc: (j.location && j.location.name) || '', url: j.absolute_url || '', created: j.first_published || j.updated_at || '' }));
  }
  if (sys === 'lever') {
    const d = await cachedJSON(env, 'lv:' + token, `https://api.lever.co/v0/postings/${token}?mode=json`);
    return (Array.isArray(d) ? d : []).map(j => ({ sys, token, id: String(j.id), co: name, title: decode(j.text || ''), loc: (j.categories && j.categories.location) || '', url: j.hostedUrl || '', created: j.createdAt ? new Date(j.createdAt).toISOString() : '',
      commitment: (j.categories && j.categories.commitment) || '',
      desc: [j.descriptionPlain, ...(j.lists || []).map(l => (l.text || '') + '\n' + htmlToText(l.content)), j.additionalPlain].filter(Boolean).join('\n\n') }));
  }
  if (sys === 'ashby') {
    const d = await cachedJSON(env, 'ab:' + token, `https://api.ashbyhq.com/posting-api/job-board/${token}`);
    return (d.jobs || []).filter(j => j.isListed !== false).map(j => ({ sys, token, id: String(j.id), co: name, title: decode(String(j.title || '').trim()),
      loc: [j.location, ...(j.secondaryLocations || []).map(x => x.location)].filter(Boolean).join('; ') + (j.isRemote ? '; Remote' : ''), url: j.jobUrl || '', created: j.publishedAt || '',
      commitment: String(j.employmentType || '').replace(/([a-z])([A-Z])/g, '$1-$2'), desc: j.descriptionPlain || htmlToText(j.descriptionHtml || '') }));
  }
  if (sys === 'smartrecruiters') {
    const kw = (q && q.keywords[0]) || '';
    const d = await cachedJSON(env, 'sr:' + token + ':' + kw, `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(token)}/postings?limit=100${kw ? '&q=' + encodeURIComponent(kw) : ''}`);
    return (d.content || []).map(j => { const l = j.location || {};
      return { sys, token, id: String(j.id), co: name, title: decode(j.name || ''), loc: [l.city, l.region, l.country && String(l.country).toUpperCase() === 'US' ? 'US' : l.country].filter(Boolean).join(', ') + (l.remote ? '; Remote' : ''),
        url: `https://jobs.smartrecruiters.com/${encodeURIComponent(token)}/${j.id}`, created: j.releasedDate || '', commitment: (j.typeOfEmployment && j.typeOfEmployment.label) || '' }; });
  }
  if (sys === 'workday') {
    const [host, tenant, site] = token.split('|');
    const terms = [...new Set([((q && q.types.includes('internship')) ? 'intern' : ''), ...((q && q.keywords.slice(0, 2)) || [])].filter(Boolean))].slice(0, 2);
    let err = null;
    const lists = await Promise.all((terms.length ? terms : ['']).map(t => postCached(env, `wd:${token}:${t}`, `https://${host}/wday/cxs/${tenant}/${site}/jobs`, { appliedFacets: {}, limit: 20, offset: 0, searchText: t }).catch(e => { err = e; return {}; })));
    if (err && lists.every(d => !d.jobPostings)) throw err;
    const seen = new Set();
    return lists.flatMap(d => d.jobPostings || []).filter(j => j.externalPath && !seen.has(j.externalPath) && seen.add(j.externalPath)).map(j => ({
      sys, token, id: j.externalPath, co: name, title: decode(j.title || ''), loc: j.locationsText || '', url: `https://${host}/${site}${j.externalPath}`, created: daysAgo(j.postedOn) }));
  }
  if (sys === 'amazon') {
    const kw = ((q && q.types.includes('internship')) ? 'intern ' : '') + ((q && q.keywords[0]) || '');
    const d = await cachedJSON(env, 'amz:' + kw, `https://www.amazon.jobs/en/search.json?result_limit=30&base_query=${encodeURIComponent(kw.trim())}&country=USA`);
    return (d.jobs || []).map(j => ({ sys, token, id: String(j.id_icims || j.id), co: 'Amazon', title: decode(j.title || ''), loc: j.normalized_location || [j.city, j.state].filter(Boolean).join(', '),
      url: j.job_path ? 'https://www.amazon.jobs' + j.job_path : '', created: j.posted_date ? new Date(j.posted_date).toISOString() : '',
      desc: [j.description, j.basic_qualifications && 'Basic qualifications:\n' + j.basic_qualifications, j.preferred_qualifications && 'Preferred qualifications:\n' + j.preferred_qualifications].filter(Boolean).map(htmlToText).join('\n\n') }));
  }
  return [];
}
async function jobDetail(env, j) {
  if (j.sys === 'greenhouse') { const d = await cachedJSON(env, `gh:${j.token}:${j.id}`, `https://boards-api.greenhouse.io/v1/boards/${j.token}/jobs/${j.id}`, 6 * 3600); return htmlToText(d.content); }
  if (j.sys === 'smartrecruiters') { const d = await cachedJSON(env, `sr:${j.token}:${j.id}`, `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(j.token)}/postings/${j.id}`, 6 * 3600);
    const s = (d.jobAd && d.jobAd.sections) || {}; if (d.postingUrl) j.url = d.postingUrl; return ['jobDescription', 'qualifications', 'additionalInformation'].map(k => s[k] && htmlToText(s[k].text)).filter(Boolean).join('\n\n'); }
  if (j.sys === 'workday') { const [host, tenant, site] = j.token.split('|'); const d = await cachedJSON(env, `wd:${j.token}:${j.id}`, `https://${host}/wday/cxs/${tenant}/${site}${j.id}`, 6 * 3600);
    const p = d.jobPostingInfo || {}; if (p.externalUrl) j.url = p.externalUrl; if (p.startDate && !j.created) j.created = p.startDate; if (p.timeType) j.commitment = p.timeType; return htmlToText(p.jobDescription || ''); }
  if (j.sys === 'lever') { const d = await cachedJSON(env, `lv:${j.token}:${j.id}`, `https://api.lever.co/v0/postings/${j.token}/${j.id}`, 6 * 3600);
    return [d.descriptionPlain, ...(d.lists || []).map(l => (l.text || '') + '\n' + htmlToText(l.content)), d.additionalPlain].filter(Boolean).join('\n\n'); }
  if (j.sys === 'ashby') { const d = await cachedJSON(env, 'ab:' + j.token, `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(j.token)}`);
    const p = (d.jobs || []).find(x => String(x.id) === String(j.id)) || {}; return p.descriptionPlain || htmlToText(p.descriptionHtml || ''); }
  return '';
}

async function boardSearch(env, q) {
  // The index covers thousands of companies; boards it checked in the last 12 hours aren't fetched again live
  const liveKeys = (q.boards || []).filter(b => ['greenhouse', 'lever', 'ashby'].includes(b[0])).map(b => b[0] + ':' + b[1]);
  const idx = await searchIndex(env, q, liveKeys);
  q.indexCompanies = idx.companies;
  const live = (q.boards || []).filter(b => !idx.covered.has(b[0] + ':' + b[1]));
  const lists = await Promise.all(live.map(async ([sys, token, name]) => {
    try { return await boardJobs(env, sys, token, name, q); } catch {
      // a board that's missing or down is skipped; a big company we can't read right now gets its careers-page button
      const big = sys === 'workday' && BIG.find(b => b[2].wd === token);
      if (big && big[2].link) q.fallback.push({ name: big[0], link: big[2].link });
      return [];
    }
  }));
  const wantEntry = q.levels.includes('entry') || q.types.includes('internship');
  lists.push(idx.jobs);
  let jobs = lists.flat().filter(j => /^https:\/\//.test(j.url) && placeOk(j.loc, q.places, q.remote)).map(j => {
    const lv = levelOfTitle(j.title);
    const base = relevance(j.title, q.match);
    return { ...j, level: lv, base, rel: 2 * base + (wantEntry && lv === 'entry' ? 2 : 0) };
  }).filter(j => j.base > 0 && (!q.levels.length || !j.level || q.levels.includes(j.level)));
  if (q.types.length && q.types.every(t => t === 'internship')) jobs = jobs.filter(j => /\bintern/i.test(j.title));
  jobs.sort((a, b) => b.rel - a.rel || String(b.created).localeCompare(String(a.created)));
  // At most 3 openings per company, so one big employer can't fill the list
  const per = {};
  jobs = jobs.filter(j => { const k = j.sys + ':' + j.token; per[k] = (per[k] || 0) + 1; return per[k] <= 3; }).slice(0, 30);
  // Workers allow ~50 outside requests per visit: board lists first, then as many full descriptions as fit.
  // When the browser splits a search in two (part: 'boards'), the job-board searches run in a separate visit with their own allowance.
  const used = live.reduce((a, b) => a + (b[0] === 'workday' ? 2 : 1), 0) + (q.part === 'boards' ? 0 : 9);
  const budget = Math.max(0, Math.min(25, 46 - used));
  await Promise.all(jobs.filter(j => ['greenhouse', 'smartrecruiters', 'workday', 'lever', 'ashby'].includes(j.sys) && !j.desc).slice(0, budget).map(async j => {
    try { j.desc = await jobDetail(env, j); } catch {}
  }));
  return jobs.map(j => ({
    id: j.sys.slice(0, 2) + ':' + j.id, source: 'company', title: j.title, co: j.co, loc: j.loc, url: j.url, created: j.created,
    desc: String(j.desc || '').slice(0, 6000), level: j.level,
    type: /\bintern/i.test(j.title) ? 'internship' : /part[- ]?time/i.test(j.commitment || '') ? 'part-time' : /full[- ]?time/i.test(j.commitment || '') ? 'full-time' : /contract/i.test(j.commitment || '') ? 'contract' : '',
    rel: j.rel
  }));
}

// Himalayas: free public search of remote jobs (https://himalayas.app/api). Remote only.
async function himalayasSearch(env, q) {
  const terms = [...new Set(q.keywords.slice(0, q.part === 'feeds' ? 3 : 2))].filter(Boolean);
  const lists = await Promise.all((terms.length ? terms : ['']).map(t =>
    cachedJSON(env, 'hima:' + t, `https://himalayas.app/jobs/api/search?q=${encodeURIComponent(t)}&limit=20`).catch(() => ({}))));
  const seen = new Set(), wantEntry = q.levels.includes('entry') || q.types.includes('internship');
  return lists.flatMap(d => d.jobs || []).filter(j => j && j.guid && !seen.has(j.guid) && seen.add(j.guid)).map(j => {
    const where = (j.locationRestrictions || []).map(x => typeof x === 'string' ? x : (x && (x.name || x.country)) || '').filter(Boolean);
    const sen = (Array.isArray(j.seniority) ? j.seniority : [j.seniority]).filter(Boolean).join(' ').toLowerCase();
    const level = /entry|junior|intern/.test(sen) ? 'entry' : /mid/.test(sen) ? 'mid' : /senior|lead|manager|director|executive/.test(sen) ? 'senior' : levelOfTitle(j.title || '');
    const et = String(j.employmentType || '').toLowerCase();
    const pub = typeof j.pubDate === 'number' ? new Date(j.pubDate * (j.pubDate < 1e12 ? 1000 : 1)).toISOString() : (j.pubDate || '');
    const desc = htmlToText(j.description || j.excerpt || '').slice(0, 6000);
    return { id: 'hi:' + j.guid, source: 'himalayas', title: decode(j.title || ''), co: decode(j.companyName || ''),
      loc: (where.length ? where.join('; ') + '; ' : '') + 'Remote', desc, url: j.applicationLink || j.guid || '', created: pub, level,
      type: /intern/.test(et) || /\bintern/i.test(j.title || '') ? 'internship' : /part/.test(et) ? 'part-time' : /contract/.test(et) ? 'contract' : /full/.test(et) ? 'full-time' : '',
      us: !where.length || where.some(w => /united states|\busa?\b|north america|worldwide|anywhere/i.test(w)),
      base: relevance((j.title || '') + ' ' + desc, q.match),
      rel: relevance((j.title || '') + ' ' + desc, q.keywords) + 2 * relevance(j.title || '', q.keywords) + (wantEntry && level === 'entry' ? 2 : 0) };
  }).filter(x => x.title && /^https:\/\//.test(x.url) && x.us && x.base > 0 && (!q.levels.length || !x.level || q.levels.includes(x.level)))
    .sort((a, b) => b.rel - a.rel).slice(0, 20).map(({ us, base, ...x }) => x);
}

// Workable: searches every employer that hires through Workable, by keyword and location (no key needed).
// It's the same search Workable's own job site uses, so it isn't an official API; /test checks it.
const STATE_CODE = { alabama:'AL',alaska:'AK',arizona:'AZ',arkansas:'AR',california:'CA',colorado:'CO',connecticut:'CT',delaware:'DE','district of columbia':'DC',florida:'FL',georgia:'GA',hawaii:'HI',idaho:'ID',illinois:'IL',indiana:'IN',iowa:'IA',kansas:'KS',kentucky:'KY',louisiana:'LA',maine:'ME',maryland:'MD',massachusetts:'MA',michigan:'MI',minnesota:'MN',mississippi:'MS',missouri:'MO',montana:'MT',nebraska:'NE',nevada:'NV','new hampshire':'NH','new jersey':'NJ','new mexico':'NM','new york':'NY','north carolina':'NC','north dakota':'ND',ohio:'OH',oklahoma:'OK',oregon:'OR',pennsylvania:'PA','rhode island':'RI','south carolina':'SC','south dakota':'SD',tennessee:'TN',texas:'TX',utah:'UT',vermont:'VT',virginia:'VA',washington:'WA','west virginia':'WV',wisconsin:'WI',wyoming:'WY' };
async function workableSearch(env, q) {
  const own = q.part === 'feeds', kws = q.keywords.slice(0, own ? 4 : 2), places = q.places.length ? q.places.slice(0, own ? 3 : 2) : ['United States'];
  const combos = [];
  for (const p of places) for (const k of (kws.length ? kws : [''])) combos.push([k, p]);
  const lists = await Promise.all(combos.slice(0, own ? 9 : 4).map(async ([k, p]) => {
    const d = await cachedJSON(env, `wk:${k}|${p}`, `https://jobs.workable.com/api/v1/jobs?query=${encodeURIComponent(k)}&location=${encodeURIComponent(p)}`).catch(() => ({}));
    return (d.jobs || []).map(j => ({ j, place: p }));
  }));
  const seen = new Set(), wantEntry = q.levels.includes('entry') || q.types.includes('internship');
  return lists.flat().filter(({ j }) => j && j.id && !seen.has(j.id) && seen.add(j.id)).map(({ j, place }) => {
    const l = j.location || {}, st = STATE_CODE[lower(l.subregion || '')] || l.subregion || '';
    const us = /united states/i.test(l.countryName || '') || (j.locations || []).some(x => /united states/i.test(x));
    let loc = [l.city, st].filter(Boolean).join(', ') || (j.locations || [])[0] || '';
    const pc = place !== 'United States' ? lower(place.split(',')[0]).trim() : '';
    if (pc && !lower(loc).includes(pc)) loc += ` (near ${place.split(',')[0].trim()})`; // Workable matched it to the place searched
    const wp = lower(j.workplace || '');
    if (wp === 'remote') loc += '; Remote';
    const desc = ((wp === 'hybrid' ? 'Workplace: hybrid.\n' : wp === 'on_site' ? 'Workplace: on-site.\n' : '') + htmlToText(j.requirementsSection || '') + '\n\n' + htmlToText(j.description || '')).trim().slice(0, 6000);
    const et = lower(j.employmentType || ''), lv = levelOfTitle(j.title || '');
    return { id: 'wk:' + j.id, source: 'workable', title: decode(j.title || ''), co: decode((j.company && j.company.title) || ''), loc, desc, url: j.url || '', created: j.created || '', level: lv,
      type: /intern/.test(et) || /\bintern/i.test(j.title || '') ? 'internship' : /part/.test(et) ? 'part-time' : /contract|freelance/.test(et) ? 'contract' : /temp/.test(et) ? 'temporary' : /full/.test(et) ? 'full-time' : '',
      us, base: relevance((j.title || '') + ' ' + desc, q.match),
      rel: relevance((j.title || '') + ' ' + desc, q.keywords) + 2 * relevance(j.title || '', q.keywords) + (wantEntry && lv === 'entry' ? 2 : 0) };
  }).filter(x => x.us && x.title && /^https:\/\//.test(x.url) && x.base > 0 && (!q.levels.length || !x.level || q.levels.includes(x.level)) && (q.remote || !/; Remote$/.test(x.loc)))
    .sort((a, b) => b.rel - a.rel).slice(0, own ? 40 : 30).map(({ us, base, ...x }) => x);
}

const MATCH_STOP = new Set(['intern', 'interns', 'internship', 'internships', 'entry level', 'entry-level', 'junior', 'assistant', 'associate', 'student', 'students', 'part time', 'part-time', 'full time', 'full-time', 'remote', 'contract', 'temporary', 'new grad', 'graduate', 'trainee', 'apprentice', 'job', 'jobs', 'work']);
async function search(req, env, ip, ctx) {
  const b = await readBody(req, 6000);
  const arr = (v, n, m) => (Array.isArray(v) ? v : []).map(x => strip(str(x, m))).filter(Boolean).slice(0, n);
  const q = {
    keywords: [...new Set(arr(b.keywords, 12, 40).map(lower))],
    categories: arr(b.categories, 4, 40),
    levels: arr(b.levels, 3, 10).filter(l => LEVEL_NAMES[l]),
    places: arr(b.places, 5, 60),
    remote: !!b.remote,
    types: arr(b.types, 6, 20),
    boards: Array.isArray(b.boards) ? b.boards.filter(x => Array.isArray(x) && TOKEN_OK[x[0]] && TOKEN_OK[x[0]].test(String(x[1])))
      .slice(0, 26).map(x => [x[0], ['greenhouse', 'lever'].includes(x[0]) ? String(x[1]).toLowerCase() : String(x[1]), strip(str(x[2], 40)) || String(x[1])]) : null,
    part: ['boards', 'feeds'].includes(b.part) ? b.part : '',
    fallback: [],
  };
  // Words like "intern" or "assistant" describe the job type, not the field, so they can't make a job count as a match on their own.
  q.match = q.keywords.filter(k => !MATCH_STOP.has(k));
  if (!q.match.length) q.match = q.keywords;
  const key = 'search:' + JSON.stringify(q);
  const cached = await cacheGet(env, key);
  if (cached) return json({ ...cached, cached: true });
  // Each visitor: 15 searches per hour. Repeats served from saved results don't count.
  // A split search sends two requests (boards + feeds); each half has its own counter so one search still counts once.
  if (limited(ip, 'search' + (q.part === 'feeds' ? ':feeds' : ''), 15, 60 * 60e3)) return json({ error: 'too_many' }, 429);
  let company = [], hima = [], wk = [];
  const feeds = q.part !== 'boards', boards = q.part !== 'feeds';
  await Promise.all([
    feeds ? workableSearch(env, q).then(r => { wk = r; }).catch(() => {}) : null,
    feeds && q.remote ? himalayasSearch(env, q).then(r => { hima = r; }).catch(() => {}) : null,
    boards ? boardSearch(env, q).then(r => { company = r; }).catch(() => {}) : null
  ]);
  const seen = new Set(), results = [];
  for (const x of [...company, ...wk, ...hima]) { const k = lower(x.title + '|' + x.co); if (!seen.has(k)) { seen.add(k); results.push(x); } }
  const out = { results, fallback: q.fallback, counts: { himalayas: hima.length, workable: wk.length, company: company.length, index: q.indexCompanies || 0 } };
  // Job-board links in other listings are new companies for the index
  const found = boardsInText([...wk, ...hima].map(x => x.url + ' ' + String(x.desc || '').slice(0, 3000)).join('\n'));
  if (found.length && ctx) ctx.waitUntil(addCompanies(env, found).catch(() => {}));
  await cachePut(env, key, out, 3600);
  return json(out);
}

// ---------- AI tasks (Workers AI) ----------
const SYSTEM = 'You are Matchwork, a careful job-matching assistant. You only use the text you are given. You never invent facts, skills, experience, jobs or quotes. When asked for quotes you copy them character for character. You reply with one JSON object and nothing else.';

const TASKS = {
  resume: d => `Extract from RESUME. Every item needs "quote": exact words copied from RESUME that state it. Never guess or infer.
Skills must be concrete skills, tools or languages, never generic words like "experience" or "teamwork". Return {"year":{"value":"freshman|sophomore|junior|senior|graduate","quote":"..."} or null,"skills":[{"value":"short lowercase skill name","quote":"..."}],"interests":[{"value":"short lowercase","quote":"..."}]}.
RESUME: """${str(d.resume, 12000)}"""`,

  plan: d => `Plan a job search for this person. Return {"keywords":["short lowercase job-title words or skills, 1 to 3 words each"],"categories":["exact names from CATEGORIES"]} with 5 to 8 keywords and 1 to 3 categories.
Keywords are matched against job titles and descriptions, so use words that appear in real job titles (like "social media", "video", "content", "marketing", "designer", "editor").
Base them on the RESUME's strongest skills and experience${d.types && d.types.length ? ` and these job types: ${str(d.types.join(', '), 120)}` : ''}.${d.levels && d.levels.length ? ` Target this experience level: ${str(d.levels.join(' or '), 80)}. Never use senior, manager or director words unless senior level is listed.` : ''}${d.focus ? ` The person's FOCUS is "${str(d.focus, 100)}": the first keywords must target it.` : ''}
CATEGORIES: ${str((d.categories || []).join(' | '), 1200)}
PROFILE SKILLS: ${str((d.skills || []).join(', '), 600) || '(read them from the resume)'}
RESUME: """${str(d.resume, 6000) || '(none)'}"""`,

  extract: d => `For each JOB below, pull out what its text states. Return {"items":[{"id":"","required":[{"value":"short lowercase skill","quote":"exact words from that JOB"}],"nice":[{"value":"","quote":""}],"years":{"value":["freshman|sophomore|junior|senior|graduate|any"],"quote":""}}]}.
Only list concrete skills, tools or qualifications (like "video editing", "canva", "sql", "spanish"). Never list generic words like "experience", "skills", "teamwork" or "communication skills". Copy every quote exactly from that job's text. Use null or [] when the text does not state it. Never guess.
JOBS: ${JSON.stringify((d.jobs || []).slice(0, 10).map(j => ({ id: str(j.id, 40), text: str(j.text, 2500) })))}`,

  explain: d => `You explain job matches. Use ONLY the POSTING, PROFILE and RESUME below. Never state anything the posting does not say.
Return {"points":[{"claim":"why it fits, one sentence","quote":"exact words copied from POSTING","resume_quote":"exact words copied from RESUME that back the claim, or null"}],"gaps":[{"claim":"a gap for this person","quote":"exact words copied from POSTING"}],"ask":["up to 2 questions to ask the employer about things the POSTING does not state"]}.
Each quote must be copied character for character, at least 8 characters. Max 3 points, 2 gaps. Never claim anything about the person's experience unless resume_quote backs it.
PROFILE: ${str(d.profile, 800)}
SCORE: ${Number(d.score) || 0}/100; missing required skills: ${str((d.missing || []).join(', '), 300) || 'none'}.
RESUME: """${str(d.resume, 6000) || '(none uploaded)'}"""
POSTING: """${str(d.posting, 5000)}"""`,

  feedback: d => `You give resume feedback for job applications. Use ONLY the RESUME and the GAP SKILLS below.
Return {"improve":[{"point":"one specific, actionable sentence","quote":"exact words copied from RESUME that the advice is about, or null"}]} with 3 to 5 items.
Each item must either quote the RESUME exactly (advice about wording, results, numbers, order) or name one of the GAP SKILLS (advice about adding it). Do not invent experience the person has. Do not praise.
Only give advice that helps with the TARGET JOB TYPES and FOCUS. Never suggest skills outside the GAP SKILLS list.
TARGET JOB TYPES: ${str((d.types || []).join(', '), 120)}
FOCUS: ${str(d.focus, 100) || 'none'}
GAP SKILLS employers asked for that the resume lacks: ${str((d.gaps || []).join(', '), 600) || 'none'}
RESUME: """${str(d.resume, 9000)}"""`,

  review: d => `You review a RESUME for internship and entry-level applications. Use ONLY the RESUME.
Return {"roles":[{"title":"entry-level or intern job title","quote":"exact words copied from RESUME that make this person competitive for it"}],"fields":[{"field":"career field or industry, 1 to 4 words","strengths":[{"point":"one plain sentence about what the quote shows","quote":"exact words copied from RESUME"}],"next":["one specific next step to grow in this field"]}]}
Give 4 to 8 roles, 2 to 4 fields, 1 to 3 strengths and 2 to 3 next steps per field.
Rules: every quote is copied character for character from RESUME and is at least 8 characters. A strength point only restates what its quote shows: no numbers, tools or claims the quote does not contain, and no words like "proven", "extensive", "expert" or "strong focus". Next steps are advice (what to add, learn, measure or show), never claims about the person. Do not praise.
RESUME: """${str(d.resume, 9000)}"""`
};

async function runModel(env, prompt, maxTokens) {
  // 8B costs about 6x fewer neurons than 70B, so the free 10,000 a day lasts for many more searches
  const models = [env.MODEL || '@cf/meta/llama-3.1-8b-instruct-fp8-fast', env.FALLBACK_MODEL || '@cf/meta/llama-3.2-3b-instruct'];
  let last;
  for (const model of models) {
    try {
      const out = await env.AI.run(model, {
        messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt + '\n\nReply with JSON only. No prose, no code fences.' }],
        max_tokens: maxTokens || 1800,
        temperature: 0.1
      });
      const text = typeof out?.response === 'string' ? out.response : JSON.stringify(out?.response ?? out);
      const m = text.match(/\{[\s\S]*\}/);
      if (!m) throw new Error('no_json');
      return JSON.parse(m[0]);
    } catch (e) {
      last = e;
      if (/4006|neuron|allocation|quota/i.test(String(e && e.message))) throw Object.assign(new Error('ai_limit'), { status: 429 });
    }
  }
  throw Object.assign(new Error('ai_error'), { status: 502, cause: last });
}

async function ai(req, env, ip) {
  if (!env.AI) return json({ error: 'not_configured' }, 503);
  if (limited(ip, 'ai', 40, 10 * 60e3)) return json({ error: 'too_many' }, 429);
  const b = await readBody(req);
  const build = TASKS[b.task];
  if (!build) return json({ error: 'unknown_task' }, 400);
  // Skill reading is cached per job, so a job any visitor's search already read costs nothing again
  if (b.task === 'extract') {
    const jobs = (Array.isArray(b.data && b.data.jobs) ? b.data.jobs : []).slice(0, 10).map(j => ({ id: str(j.id, 40), text: str(j.text, 2500) }));
    const keys = await Promise.all(jobs.map(j => hash(j.text).then(h => 'ex:' + h)));
    const hits = await Promise.all(keys.map(k => cacheGet(env, k)));
    const need = jobs.filter((_, i) => !hits[i]);
    let fresh = [];
    if (need.length) {
      const r = await runModel(env, TASKS.extract({ jobs: need }), 1800);
      fresh = Array.isArray(r && r.items) ? r.items : [];
      await Promise.all(need.map(j => { const it = fresh.find(x => x && String(x.id) === j.id); return it ? cachePut(env, keys[jobs.indexOf(j)], { ...it, id: undefined }, 24 * 3600) : null; }));
    }
    const items = jobs.map((j, i) => hits[i] ? { ...hits[i], id: j.id } : fresh.find(x => x && String(x.id) === j.id)).filter(Boolean);
    return json({ result: { items }, cached: !need.length });
  }
  const prompt = build(b.data || {});
  const key = 'ai:' + b.task + ':' + await hash(prompt);
  const cached = await cacheGet(env, key);
  if (cached) return json({ result: cached, cached: true });
  const result = await runModel(env, prompt, b.task === 'review' ? 2400 : 1800);
  await cachePut(env, key, result, 6 * 3600);
  return json({ result });
}

async function hash(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].slice(0, 16).map(b => b.toString(16).padStart(2, '0')).join('');
}

// ---------- live self-test: /test ----------
// Checks every job source for real, right now, without using saved results.
async function selftest(env, ip) {
  if (limited(ip, 'test', 6, 60 * 60e3)) return json({ error: 'too_many' }, 429);
  const timed = async (name, kind, fn) => {
    const t0 = Date.now();
    try {
      const n = await Promise.race([fn(), new Promise((_, r) => setTimeout(() => r(new Error('timed out after 12s')), 12000))]);
      return { name, kind, ok: n > 0, count: n, ms: Date.now() - t0, note: n > 0 ? '' : 'Answered, but returned no jobs' };
    } catch (e) {
      if (e.status === 429) return { name, kind, ok: false, busy: true, count: 0, ms: Date.now() - t0, note: 'Busy right now (asked Matchwork to slow down). Not broken; try again in a minute' };
      if (e.status === 'blocked' || /Unexpected token '<'/.test(e.message || '')) return { name, kind, ok: false, busy: true, count: 0, ms: Date.now() - t0, note: 'Showed a bot check instead of jobs. Searches skip it and show its careers-page button instead' };
      return { name, kind, ok: false, count: 0, ms: Date.now() - t0, note: e.status ? `HTTP ${e.status}` : (e.message || 'failed') };
    }
  };
  const get = async url => { const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Matchwork/1.0' } }); if (!r.ok) throw Object.assign(new Error('http'), { status: r.status }); return r.json(); };
  const post = async (url, body) => { const r = await fetch(url, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'Matchwork/1.0' }, body: JSON.stringify(body) }); if (!r.ok) throw Object.assign(new Error('http'), { status: r.status }); return r.json(); };
  const checks = [
    timed('Workable', 'Job search (on-site, hybrid and remote)', async () => (await get('https://jobs.workable.com/api/v1/jobs?query=marketing&location=Chicago')).jobs.length),
    timed('Himalayas', 'Job search (remote jobs)', async () => (await get('https://himalayas.app/jobs/api/search?q=marketing&limit=20')).jobs.length),
    timed('Greenhouse (Stripe)', 'Company boards', async () => (await get('https://boards-api.greenhouse.io/v1/boards/stripe/jobs')).jobs.length),
    timed('Lever (Palantir)', 'Company boards', async () => (await get('https://api.lever.co/v0/postings/palantir?mode=json')).length),
    timed('Ashby (Ramp)', 'Company boards', async () => (await get('https://api.ashbyhq.com/posting-api/job-board/ramp')).jobs.length),
    timed('SmartRecruiters (Bosch)', 'Company boards', async () => (await get('https://api.smartrecruiters.com/v1/companies/BoschGroup/postings?limit=10')).content.length),
    timed('Amazon Jobs', 'Big company', async () => (await get('https://www.amazon.jobs/en/search.json?result_limit=10&base_query=intern&country=USA')).jobs.length),
    // Workday sites are checked a few at a time so they don't ask us to slow down
    (async () => { const all = BIG.filter(b => b[2].wd), h = new Date().getUTCHours(), wd = [all.find(b => b[0] === 'Capital One') || all[0], all[h % all.length]].filter((b, i, a) => a.indexOf(b) === i), out = [];
      for (let i = 0; i < wd.length; i += 3) out.push(...await Promise.all(wd.slice(i, i + 3).map(([nm, , o]) => timed(nm + ' (Workday)', 'Big company', async () => { const [h, t, s] = o.wd.split('|'); return (await post(`https://${h}/wday/cxs/${t}/${s}/jobs`, { appliedFacets: {}, limit: 5, offset: 0, searchText: '' })).jobPostings.length; }))));
      return out; })(),
    timed('Company index', 'Index of company job boards', async () => { const st = await indexStats(env); if (!st) throw new Error('No D1 database bound as DB'); return st.hiring || 0; }),
    timed('Workers AI', 'AI', async () => { if (!env.AI) throw new Error('No AI binding named AI'); const r = await env.AI.run(env.MODEL || '@cf/meta/llama-3.1-8b-instruct-fp8-fast', { messages: [{ role: 'system', content: 'You reply with one word.' }, { role: 'user', content: 'Reply with the word OK.' }], max_tokens: 5 }); return r ? 1 : 0; })
  ];
  const results = (await Promise.all(checks)).flat();
  return json({ at: new Date().toISOString(), passed: results.filter(r => r.ok).length, busy: results.filter(r => r.busy).length, total: results.length, results });
}
const TEST_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Matchwork · System check</title>
<style>body{margin:0;font:15px/1.5 Inter,system-ui,sans-serif;background:#e8e6e1;color:#1a1a18}main{max-width:760px;margin:0 auto;padding:32px 20px}h1{font-size:24px;margin:0 0 4px}p{color:#5b5852;margin:0 0 18px}
.box{background:#f7f6f3;border:1px solid #dbd7ce;border-radius:14px;overflow:hidden}.row{display:grid;grid-template-columns:28px 1fr auto;gap:10px;padding:11px 16px;border-top:1px solid #dbd7ce;align-items:center}.row:first-child{border-top:0}
.k{font-size:12px;color:#86827a}.n{font:500 13px ui-monospace,monospace;color:#5b5852;text-align:right}.ok{color:#1d8350;font-weight:700}.bz{color:#9a6208;font-weight:700}.no{color:#b3412a;font-weight:700}.sum{font-size:18px;font-weight:600;margin:16px 0}a{color:#2a5bd7}button{font:inherit;padding:9px 16px;border-radius:10px;border:0;background:#2a5bd7;color:#fff;font-weight:600;cursor:pointer}</style></head>
<body><main><h1>Matchwork system check</h1><p>Tests every job source live, right now. Takes about 10 seconds. <a href="/">Back to Matchwork</a></p><button id="go">Run check</button><div class="sum" id="sum"></div><div class="box" id="out" hidden></div></main>
<script>const $=i=>document.getElementById(i),e=s=>String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
$('go').onclick=async()=>{$('go').disabled=true;$('sum').textContent='Checking…';$('out').hidden=true;
 try{const r=await fetch('/api/selftest');const j=await r.json();if(!r.ok){$('sum').textContent=j.error==='too_many'?'Too many checks. Try again in an hour.':'Check failed: '+(j.error||r.status);return}
  $('sum').textContent=j.passed+' of '+j.total+' sources working'+(j.busy?' · '+j.busy+' busy (not broken)':'');
  $('out').innerHTML=j.results.map(x=>'<div class="row"><span class="'+(x.ok?'ok':x.busy?'bz':'no')+'">'+(x.ok?'✓':x.busy?'!':'✗')+'</span><span>'+e(x.name)+'<br><span class="k">'+e(x.kind)+(x.note?' · '+e(x.note):'')+'</span></span><span class="n">'+(x.ok?(x.kind==='AI'?'responding · ':x.count+' jobs · '):'')+x.ms+' ms</span></div>').join('');$('out').hidden=false}
 catch(err){$('sum').textContent='Could not reach the server.'}finally{$('go').disabled=false}};</script></body></html>`;
