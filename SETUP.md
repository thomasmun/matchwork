# Put Matchwork online

Matchwork runs on a free Cloudflare account. Jobs come from company career pages, Workable and Himalayas, none of which need a key. It deploys from GitHub.

Cloudflare sometimes renames its menus. If a label below doesn't match exactly, look for the closest one.

## Deploy from GitHub (updates automatically)

1. Put this folder in a GitHub repository.
2. In the Cloudflare dashboard, open **Workers & Pages**, click **Create**, and choose **Import a repository**, or open an existing Worker and go to **Settings**, then **Builds**, then **Connect**.
3. Pick the repository and the `main` branch. Leave **Build command** empty, set **Deploy command** to `npx wrangler deploy`, and turn off preview builds.
4. Save. Every change you commit to `main` now goes live in about a minute.

`wrangler.toml` already sets the Workers AI binding, the KV cache, the AI models and logging. Add any new binding to `wrangler.toml`, not the dashboard, or the next deploy will drop it.

## Check it works

- Open your Worker's address with `/api/health` on the end. It should say `"note":"All set"`.
- Open your address with `/test` on the end and press **Run check**. ✓ means working, an amber ! means busy or briefly blocked, and ✗ means broken.
- Your plain address (like `https://matchwork.YOUR-NAME.workers.dev`) is your public link. Anyone can use it, with no account.

## The cache

`wrangler.toml` lists a KV namespace bound as `CACHE` with no ID. On the first deploy, Wrangler creates it for you (it shows up under **Storage & Databases**, then **KV**, named after the Worker) and keeps using it after that. Only finished searches and AI results are written to it, which keeps Matchwork inside the free plan's 1,000 KV writes a day.

If a deploy ever fails with a KV error, create a namespace by hand in **Storage & Databases** > **KV**, copy its ID, and add `id = "THE_ID"` under `binding = "CACHE"` in `wrangler.toml`.

## The company index

`wrangler.toml` also lists a D1 database (`DB`, named `matchwork-index`) and a schedule that runs every minute. Wrangler creates the database on the first deploy. Each run checks 10 company job boards (`INDEX_BATCH` in `wrangler.toml`) and the first full pass over the starting list takes about a day and a half, so the index fills up gradually. Open `/api/health` to see how many companies and jobs it holds, or `/test` for a check.

It's built to fit the free plan: about 30,000 database writes a day (the limit is 100,000), and searches only read the companies whose job titles match. If Cloudflare ever reports the Worker going over its CPU limit on the scheduled runs, lower `INDEX_BATCH`.

## Optional: visitor counts

1. In the dashboard, open **Analytics & Logs**, then **Web Analytics**, and add a site (choose the manual JavaScript snippet option).
2. Copy the token from the snippet it shows you.
3. At the bottom of `public/index.html`, paste the token between the quotes in `var token=''`, and commit.

## Good to know

- Each visitor gets 15 searches an hour. Repeat searches within an hour reuse saved results and don't count.
- The free plan includes 10,000 AI neurons a day for all visitors combined. Matchwork uses Llama 3.1 8B to make that last, and caches each job's skill reading. When the allowance runs out, search and scoring keep working without the AI steps until it resets at midnight UTC (7 pm Eastern).
- Built-in companies are in `DEFAULT_BOARDS` (`public/index.html`), the only copy. Big employers are in `BIG` in `src/worker.js`.
- Each search is sent as two requests (job boards, and company career pages). Each counts toward its own limit of 15 an hour per visitor, so one search still uses one of your 15.
- Workday sites sometimes show a bot check instead of jobs. When that happens, Matchwork shows that company's careers-page button instead.
- If you set up Matchwork before, you can delete any `ADZUNA_APP_ID`, `ADZUNA_APP_KEY` or `MUSE_API_KEY` secrets. They're no longer used.
