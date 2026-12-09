# Public Domain Image Search API

One web address that searches about 15 museum and library collections at once
and sends back one combined list of public domain pictures, as JSON.
It runs for free on Cloudflare Workers.

## Put it online (one time, about 5 minutes)

1. Make a free account at <https://dash.cloudflare.com/sign-up>.
2. In the left menu, open **Workers & Pages**, then click **Create application**.
3. Choose **Import a repository** (or the **GitHub** button). Sign in to GitHub when asked and pick **public-domain**.
4. On the settings screen:
   - **Project name:** `pd-search-api` (it must be exactly this)
   - **Root directory / Path** (sometimes under *Advanced settings*): `api`
   - Leave everything else as it is.
5. Click **Deploy** (or **Save and Deploy**) and wait about a minute.
6. Cloudflare shows your address, like `https://pd-search-api.YOURNAME.workers.dev`.
   Open it with `/search?q=owl` on the end to see it work.

After that, every change merged into the repository updates the API by itself.

## How to use it

| Address | What you get |
| --- | --- |
| `/search?q=owl` | Pictures from every collection, mixed together |
| `/search?q=owl&sources=met,nasa` | Only those collections |
| `/search?q=owl&limit=8` | Up to 8 pictures per collection (1 to 40, default 16) |
| `/source/met?q=owl` | One collection only |
| `/sources` | Every collection, its id, and whether it returns pictures |

Each picture looks like this:

```json
{
  "source": "met",
  "sourceName": "Metropolitan Museum of Art",
  "title": "Owl",
  "artist": "Katsushika Hokusai",
  "date": "ca. 1830",
  "thumb": "https://...small.jpg",
  "full": "https://...large.jpg",
  "link": "https://www.metmuseum.org/art/collection/search/...",
  "via": null
}
```

The `/search` answer has `items` (all pictures, mixed so no single collection fills the top)
and `sources` (one entry per collection with `status` = `ok`, `error` or `link-only`,
the `total` found when the collection reports it, and a `searchUrl` to open the same search on its website).
Collections that have no open API (`link-only`) still give you a `searchUrl`.

### Example: use it from any web page

```html
<script>
fetch('https://pd-search-api.YOURNAME.workers.dev/search?q=owl&limit=6')
  .then(r => r.json())
  .then(data => {
    for (const p of data.items) {
      const img = document.createElement('img');
      img.src = p.thumb;
      img.title = p.title + ' (' + p.sourceName + ')';
      document.body.append(img);
    }
  });
</script>
```

Any website or app can call it (CORS is open). Answers can be cached for an hour.

## Notes

- Always check a picture's `link` before reusing it: each collection decides its own rights.
- Getty is slow (often 15 to 20 seconds). Leave it out with `sources=` if your app needs a fast answer.
- Digital Commonwealth works here even though browsers can't read it directly.
- The Smithsonian key is the same public api.data.gov key used on the website. To use another,
  add a secret named `SI_API_KEY` in the Worker's **Settings > Variables and Secrets**.
- Openverse limits apps that haven't signed up. The API uses Openverse's free key when the Worker has
  two secrets, `OPENVERSE_CLIENT_ID` and `OPENVERSE_CLIENT_SECRET`, in **Settings > Variables and Secrets**.
- Cloudflare's free plan allows 100,000 requests a day. Each `/search` runs each collection as its
  own small request, so a full search counts as about 16 of those.

## For developers

```sh
cd api
npm install
npm run dev     # local server on http://localhost:8787
npm test        # offline tests with fake museum answers
npm run deploy  # needs `npx wrangler login` first
```

All the collection code is in `src/index.js`. It mirrors the `preview…` functions in `pd-search.html`;
when one changes, change the other too.
