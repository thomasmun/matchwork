# Matchwork

**AI job matching that refuses to make things up.** Upload a resume, pick the kinds of roles you want, and Matchwork searches live job sources, scores every opening against your resume, reviews the resume itself, and tracks your applications. It's free, with no account needed.

**Live:** https://matchwork.tommun76.workers.dev · **System check:** https://matchwork.tommun76.workers.dev/test

Designed and built by **Thomas Mun**, Media Arts & Design, James Madison University.

---

## The problem

Most AI job tools generate confident text: "You're a strong fit," "This role values your leadership." Much of it can't be traced back to anything real. For a student applying to internships, a wrong claim is worse than no claim. It sends you after the wrong jobs and puts things on your resume you can't back up.

## The design rule

**Every claim Matchwork shows must point to its source.**

| What you see | Where it comes from | How it's kept honest |
| --- | --- | --- |
| Job listings (title, company, pay, location, dates) | Read directly from the job source | The AI never writes job details |
| Skills a job asks for | AI reads the description | Each skill must be quoted word for word from the posting, or it's thrown out. A fixed skill list fills gaps, matching exact words only |
| Skills you have | AI reads your resume | Same quote check against your resume text |
| Match score | Fixed, visible rules | Skills 35, focus 20, location 15, eligibility 10, nice-to-haves 10, pay 5, interests 5, minus points for the wrong experience level |
| Degrees, clearances, licenses | Quoted from the posting | Shown as requirements to check, never counted as skills to "build" |
| Pay | Read from the posting | Benefit amounts and company figures are skipped; monthly and weekly rates stay as written |
| Resume grade and issues | Rule-based checks on your text | Same resume, same grade, every time. Issues quote the lines they refer to |
| Best-fit roles and strengths by field | AI suggestions | Each must quote your resume. Unbacked claims are removed and the count of removed claims is shown |
| Companies with no readable job list | Official careers page | Shown as a labeled link, never as invented listings |

When something can't be found or the AI is unavailable, Matchwork says so plainly instead of filling the gap.

## Features

- **Matching:** job type (internship, part time, contract, full time), experience level, work arrangement (in person, hybrid, remote), places, focus. Jobs outside your focus, or whose job type isn't stated, are kept out of the main list and shown behind "Show hidden". An optional education level (high school, college, graduate and above) moves jobs that ask for more schooling, read sentence by sentence from the posting, behind "Show hidden" too.
- **Company index:** a background job checks company job boards on Greenhouse, Lever and Ashby every minute (15 at a time) and keeps their US and remote openings in a Cloudflare D1 database. It starts from public lists of about 17,000 boards, drops boards that no longer exist, and adds new ones it finds in search results and in companies visitors add. Every search looks through the whole index.
- **Job sources:** company boards on Greenhouse, Lever, Ashby and SmartRecruiters; Workday career sites; Amazon Jobs; Workable's job search (on-site jobs in any US city from thousands of employers); remote jobs from Himalayas. 50 built-in companies across 24 fields, and anyone can add a company by name.
- **Resume review:** grade, score breakdown, "fix first" list, section-by-section notes, roles you're most competitive for, strengths by field, downloadable report.
- **Resume report:** strongest and weakest skills across your top matches, and what to improve.
- **Application tracker:** save jobs and move them through Saved → Applied → Interviewing → Offer → Closed, with notes. Drag and drop or menus.
- **Privacy:** resumes, matches and the tracker stay in the visitor's own browser. Backup and restore moves them between devices.
- **System check:** `/test` tests every job source live and shows what's working.

## How it's built

- **Front end:** one HTML file, plain JavaScript and CSS, no framework. Resume reading in the browser with pdf.js and mammoth.
- **Back end:** a Cloudflare Worker with a D1 database for the company index. Each search is sent as two requests at once (job boards, and company career pages), so each half gets its own allowance of outside requests and results appear as soon as the first half is back. It searches the sources, checks company names, and runs AI tasks with **Cloudflare Workers AI** (Llama 3.1 8B, with Llama 3.2 3B as a fallback). Skill reading is cached per job, so a job any visitor's search already read costs nothing again.
- **Cost:** $0. Runs entirely on Cloudflare's free plan.

### Working within free-plan limits

- Each search is two requests, each capped under Cloudflare's limit of 50 outside calls. One checks every company you added plus up to 20 built-in companies picked to fit your search, then spends what's left on full job descriptions. The other searches Workable and Himalayas with more keywords and places.
- Results are cached for an hour in a KV namespace that Wrangler creates on the first deploy. Only finished searches and AI results are written to KV, which keeps it inside the free plan's 1,000 writes a day. Repeat searches don't count against limits.
- Each visitor gets 15 searches an hour, so one person can't use up everyone's allowance.
- If the AI's daily allowance runs out, search and scoring still work without the AI steps, and the page says so.

## Known limits

- **On-site jobs** come from Workable's job search plus the companies Matchwork tracks or that you add, so small employers that use none of these systems won't appear.

- **Workday, Amazon and Workable search** have no official public API. Matchwork reads the same data their own careers pages load, which can change without notice. Workday sites sometimes show a bot check instead of jobs; when that happens, Matchwork shows that company's careers-page button instead. `/test` shows when a source breaks.
- **AI allowance:** the free plan includes 10,000 AI neurons a day for all visitors combined. When it runs out, search and scoring keep working without the AI steps until it resets at midnight UTC.
- **Google, Apple, Meta and other companies with custom career sites** can't be read. Matchwork links to their official careers search instead.
- **The resume grade is rule-based.** It measures structure, results and wording. It can't judge how compelling a story is.
- **No accounts.** Data lives in one browser unless you use backup and restore.

## Files

| File | What it does |
| --- | --- |
| `public/index.html` | The website: design, resume reading, scoring, resume review, tracker |
| `src/worker.js` | The server: job sources, company lookup, AI tasks, system check |
| `src/jobindex.js` | The company index: the every-minute check, the D1 tables and the index search |
| `src/seed.js` | The starting list of company job boards, with credits to the public lists it came from |
| `wrangler.toml` | Cloudflare settings for deploying from this folder |

## Deploy your own

1. Install Node.js (LTS), then in this folder run `npm install` and `npx wrangler login`.
2. In `wrangler.toml`, keep the Workers AI binding named `AI` and the KV binding named `CACHE` (Wrangler creates the namespace for you).
3. Run `npm run deploy`, then open `/test` and press **Run check**.
4. Optional: turn on visitor counts by pasting a Cloudflare Web Analytics token at the bottom of `public/index.html`.

Built-in companies live in one place: `DEFAULT_BOARDS` in `public/index.html`. Big employers with custom career sites are in `BIG` in `src/worker.js`.

## Credits

Listings also come from [Workable](https://jobs.workable.com) and [Himalayas](https://himalayas.app); all other listings come from each company's own careers site. Matchwork isn't affiliated with any of them.
