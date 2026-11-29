# Meal Saver

Type the week's meals and get one shopping list for the family, priced at Kroger, Walmart, Sam's Club and Publix. It opens from an icon on the phone's home screen, so nobody needs a Claude account.

## What it does

- Finds a reference recipe for each meal (Spoonacular if you add a key, otherwise the free TheMealDB).
- Asks Claude to scale the recipes, merge duplicate ingredients, and estimate prices at all four stores.
- Swaps in **live Kroger prices**, including sale prices, from your Kroger store when Kroger is set up.
- Shows the total at each store, the cheapest store for every item, and the best two-store split.
- Lets you untick items you already have, copy a list grouped by store, save favorite meals and a pantry list.
- A family passcode keeps strangers out. A daily cap (20 lists by default) keeps AI costs in check.

Walmart, Sam's Club and Publix prices are estimates. None of them offers a free public price API.

## Setup (about 30 minutes, one time)

### 1. Create the accounts

| Account | What it's for | Where |
|---|---|---|
| GitHub | Holds the code | github.com |
| Vercel (free Hobby plan) | Runs the app | vercel.com, sign in with GitHub |
| Anthropic API | Claude, pay per use | console.anthropic.com, create an API key and add a small amount of credit |
| Upstash Redis (free) | Saves favorites and the pantry list | Easiest from Vercel: Storage > Marketplace > Upstash Redis |
| Kroger Developer (free, optional) | Live Kroger prices | developer.kroger.com, register an app with the Product scope |
| Spoonacular (free tier, optional) | Better recipe matches | spoonacular.com/food-api |

### 2. Put the code on GitHub

Create a new private repository and upload this folder (or use `git push`).

### 3. Deploy on Vercel

1. In Vercel, choose **Add New > Project** and import the repository. Leave the framework as **Other**.
2. Under **Settings > Environment Variables**, add the settings from `.env.example`:
   - `FAMILY_PASSCODE`: a passcode you'll both use
   - `ANTHROPIC_API_KEY`: your Anthropic key
   - `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`: added for you if you connect Upstash from Vercel
   - Optional: `KROGER_CLIENT_ID`, `KROGER_CLIENT_SECRET`, `KROGER_LOCATION_ID`, `SPOONACULAR_API_KEY`
3. Redeploy so the settings take effect. Vercel gives you a web address like `meal-saver.vercel.app`.

### 4. Find your Kroger store ID (for live prices)

After adding the Kroger client ID and secret, open this in a browser with the passcode header, or run it from a terminal:

```
curl -H "x-family-code: YOUR_PASSCODE" "https://YOUR-APP.vercel.app/api/kroger-stores?zip=40067"
```

Copy the `id` of your usual store into `KROGER_LOCATION_ID`, then redeploy.

### 5. Add it to the phone

- **iPhone:** open the address in Safari, tap Share, then **Add to Home Screen**.
- **Android:** open it in Chrome, tap the menu, then **Add to Home screen** or **Install app**.

Enter the family passcode once; the phone remembers it.

## Try it on your computer first (optional)

Needs Node.js 20 or newer.

```
cp .env.example .env.local     # then fill in FAMILY_PASSCODE and ANTHROPIC_API_KEY
npm start                      # open http://localhost:3000
npm test                       # runs the tests with fake Claude and Kroger servers
```

Locally, saved data goes to `data/store.json`.

## Files

```
public/           the phone app (screens, styles, icons, install files)
api/plan.js       builds a priced list: recipes -> Claude -> live Kroger prices
api/data.js       favorites, pantry list and the last list built
api/kroger-stores.js  finds Kroger store IDs near a ZIP code
lib/              Claude, Kroger, recipe lookups, storage and passcode helpers
server.js         local test server (Vercel doesn't use it)
test/             automated tests
```

## Ideas for later

- Weekly-ad sale prices for Publix and Walmart (paid data services).
- "Meals from this week's sales" suggestions.
- Logging each trip's total to the family budget sheet.
