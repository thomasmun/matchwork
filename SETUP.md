# Put Matchwork online

Matchwork runs on a free Cloudflare account. Jobs come from company career pages, Workable and Himalayas, none of which need a key. There are two ways to set it up.

Cloudflare sometimes renames its menus. If a label below doesn't match exactly, look for the closest one.

## Option A: deploy from GitHub (updates automatically)

1. Put this folder in a GitHub repository.
2. In the Cloudflare dashboard, open **Workers & Pages**, click **Create**, and choose **Import a repository**, or open an existing Worker and go to **Settings**, then **Builds**, then **Connect**.
3. Pick the repository and the `main` branch. Leave **Build command** empty, set **Deploy command** to `npx wrangler deploy`, and turn off preview builds.
4. Save. Every change you commit to `main` now goes live in about a minute.

`wrangler.toml` already sets the Workers AI binding, the AI models and logging. With this option, add any new binding (like the KV cache below) to `wrangler.toml`, not the dashboard, or the next deploy will drop it.

## Option B: paste one file (no GitHub)

1. In **Workers & Pages**, click **Create**, create a Worker with **Start with Hello World**, name it `matchwork` and click **Deploy**.
2. Click **Edit code**, delete everything in the main file, paste in all of `matchwork-worker.js` and click **Deploy**.
3. Open **Settings**, then **Bindings**. Click **Add binding**, choose **Workers AI**, name it `AI` (capital letters) and save.

To update later, paste the new `matchwork-worker.js` the same way.

## Check it works

- Open your Worker's address with `/api/health` on the end. It should say `"note":"All set"`.
- Open your address with `/test` on the end and press **Run check**. ✓ means working, an amber ! means busy or briefly blocked, and ✗ means broken.
- Your plain address (like `https://matchwork.YOUR-NAME.workers.dev`) is your public link. Anyone can use it, with no account.

## Optional: a cache that survives restarts

Matchwork already caches results in memory. A KV namespace keeps them longer, so repeat searches use fewer job-site requests and AI.

1. In the dashboard, open **Storage & Databases**, then **KV**, and create a namespace called `matchwork-cache`. Copy its ID.
2. Option A: in `wrangler.toml`, uncomment the `[[kv_namespaces]]` lines and paste the ID. Option B: in **Settings**, then **Bindings**, add a **KV namespace** binding named `CACHE`.

## Good to know

- Each visitor gets 15 searches an hour. Repeat searches within an hour reuse saved results and don't count.
- The free plan includes 10,000 AI neurons a day for all visitors combined. Matchwork uses Llama 3.1 8B to make that last, and caches each job's skill reading. When the allowance runs out, search and scoring keep working without the AI steps until it resets at midnight UTC (7 pm Eastern).
- Built-in companies are in `BOARDS` (`src/worker.js`) and `DEFAULT_BOARDS` (`public/index.html`). Big employers are in `BIG` in `src/worker.js`.
- Workday sites sometimes show a bot check instead of jobs. When that happens, Matchwork shows that company's careers-page button instead.
- If you set up Matchwork before, you can delete any `ADZUNA_APP_ID`, `ADZUNA_APP_KEY` or `MUSE_API_KEY` secrets. They're no longer used.
