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
| Match score | Fixed, visible rules | Skills 40, location 20, eligibility 15, nice-to-haves 10, pay 10, interests 5, minus points for the wrong experience level |
| Resume grade and issues | Rule-based checks on your text | Same resume, same grade, every time. Issues quote the lines they refer to |
| Best-fit roles and strengths by field | AI suggestions | Each must quote your resume. Unbacked claims are removed and the count of removed claims is shown |
| Companies with no readable job list | Official careers page | Shown as a labeled link, never as invented listings |

When something can't be found or the AI is unavailable, Matchwork says so plainly instead of filling the gap.

## Features

- **Matching:** job type (internship, part time, contract, full time), experience level, work arrangement (in person, hybrid, remote), places, focus.
- **Job sources:** company boards on Greenhouse, Lever, Ashby and SmartRecruiters; Workday career sites; Amazon Jobs; Workable's job search (on-site jobs in any US city from thousands of employers); remote jobs from Himalayas. 50 built-in companies across 24 fields, and anyone can add a company by name.
- **Resume review:** grade, score breakdown, "fix first" list, section-by-section notes, roles you're most competitive for, strengths by field, downloadable report.
- **Resume report:** strongest and weakest skills across your top matches, and what to improve.
- **Application tracker:** save jobs and move them through Saved → Applied → Interviewing → Offer → Closed, with notes. Drag and drop or menus.
- **Privacy:** resumes, matches and the tracker stay in the visitor's own browser. Backup and restore moves them between devices.
- **System check:** `/test` tests every job source live and shows what's working.

## How it's built

- **Front end:** one HTML file, plain JavaScript and CSS, no framework. Resume reading in the browser with pdf.js and mammoth.
- **Back end:** a Cloudflare Worker. It searches the sources, checks company names, and runs AI tasks with **Cloudflare Workers AI** (Llama 3.1 8B, with Llama 3.2 3B as a fallback). Skill reading is cached per job, so a job any visitor's search already read costs nothing again.
- **Cost:** $0. Runs entirely on Cloudflare's free plan.

### Working within free-plan limits

- Each search is one request, capped under Cloudflare's limit on outside calls. Matchwork checks every company you added plus up to 20 built-in companies picked to fit your search, then spends what's left on full job descriptions.
- Results are cached for an hour, and repeat searches don't count against limits.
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
| `matchwork-worker.js` | Website and server in one file, for pasting into the Cloudflare dashboard (see SETUP.md) |
| `wrangler.toml` | Cloudflare settings for deploying from this folder |

## Deploy your own

1. Install Node.js (LTS), then in this folder run `npm install` and `npx wrangler login`.
2. In `wrangler.toml`, keep the Workers AI binding named `AI`.
4. Optional: create a KV namespace named `CACHE` so saved results survive restarts.
5. Run `npm run deploy`, then open `/test` and press **Run check**.

Built-in companies live in `BOARDS` (`src/worker.js`) and `DEFAULT_BOARDS` (`public/index.html`). Big employers are in `BIG` in `src/worker.js`.

## Credits

Listings also come from [Workable](https://jobs.workable.com) and [Himalayas](https://himalayas.app); all other listings come from each company's own careers site. Matchwork isn't affiliated with any of them.
