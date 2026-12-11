# Put Matchwork online (no coding tools needed)

You need one free account (Cloudflare) and one file: `matchwork-worker.js`. Jobs come from The Muse and company career pages, which need no keys. Everything happens in your web browser. About 10 minutes.

Cloudflare sometimes renames its menus. If a label below doesn't match exactly, look for the closest one.

## 2. Make a free Cloudflare account
Sign up at https://dash.cloudflare.com/sign-up.

## 3. Create the Worker
1. In the Cloudflare dashboard, open **Workers & Pages** (it may be under **Compute**).
2. Click **Create**, then create a Worker and choose **Start with Hello World**.
3. Name it `matchwork` and click **Deploy**.

## 4. Paste in Matchwork
1. On your new Worker's page, click **Edit code**.
2. In the code editor, select everything in the main file and delete it.
3. Open `matchwork-worker.js` in any text editor (Notepad, TextEdit, VS Code), select all, copy, and paste it into the Cloudflare editor.
4. Click **Deploy**.

## 5. Turn on the free AI
1. Go back to your Worker's page and open **Settings**, then **Bindings**.
2. Click **Add binding** and choose **Workers AI**.
3. For the variable name, type `AI` exactly (capital letters). Save.

## 6. Optional: a free The Muse key
Matchwork works without it. A free key raises The Muse's limit from 500 to 3,600 requests an hour.
1. Get a key at https://www.themuse.com/developers/api/v2.
2. In your Worker's **Settings**, open **Variables and Secrets**, click **Add**, choose **Secret**, name it `MUSE_API_KEY`, paste the key, and deploy.

If you set up Matchwork with Adzuna before, you can delete the `ADZUNA_APP_ID` and `ADZUNA_APP_KEY` secrets. They're no longer used.

## 7. Check it works
Open your Worker's address with `/api/health` on the end, for example:

`https://matchwork.YOUR-NAME.workers.dev/api/health`

It should say `"note":"All set"`. If it says what's missing, redo that step.

Then open the address without `/api/health`. That's your public Matchwork link. Anyone can use it, with no account.

To test every job source live, open your address with `/test` on the end and press **Run check**. Any ✗ shows which source is down or has changed.

## Optional: save results to stretch your free limits
This lets repeat searches reuse results instead of using up your Adzuna allowance.
1. In the dashboard, open **Storage & Databases**, then **KV**, and create a namespace called `matchwork-cache`.
2. Back in your Worker's **Settings**, open **Bindings**, click **Add binding**, choose **KV namespace**, name it `CACHE`, and pick `matchwork-cache`.

## Updating Matchwork later
When you get a new `matchwork-worker.js`, repeat step 4. Your AI binding and keys stay saved.

## Good to know
- Each visitor gets 15 searches per hour. Repeat searches within an hour reuse saved results.
- Jobs come from The Muse (free public API) and a list of company career pages on Greenhouse and Lever. To add or remove companies, edit the `BOARDS` list near the middle of `matchwork-worker.js`.
- Listings from The Muse show a "The Muse" label linking back to them, as their terms ask. Keep it.
- Cloudflare's free AI allowance resets at 7 pm Eastern. When it runs out, Matchwork still searches and ranks; it just skips the AI steps.
