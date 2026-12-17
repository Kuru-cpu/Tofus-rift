# Tofu's RIFT

League of Legends stats site powered by the Riot API. Your key stays on the server.

## Run on your computer
1. Install Node 18+ (nodejs.org).
2. Copy `.env.example` to `.env`, put your key after `RIOT_KEY=`.
3. `node server.js`, then open http://localhost:3000

## Put it on the internet (Render example)
1. Make a free GitHub account and a new repository. Upload everything in this folder
   (the `.env` file is NOT included and must never be uploaded).
2. Make a free account at render.com, choose New > Web Service, and connect that repository.
3. Settings: Runtime Node, Build Command empty, Start Command `node server.js`.
4. Under Environment, add `RIOT_KEY` with your key as the value.
5. Deploy. Render gives you a public link like https://tofus-rift.onrender.com

## Important: Riot keys
- A development key expires every 24 hours, so the site will stop working daily until you paste a new one
  in Render's Environment settings. It is meant for testing, not a public site.
- For a real public launch, register your product at developer.riotgames.com and apply for a
  production key. Follow Riot's API terms and policies.
- Keep the Riot legal notice in the page footer.
