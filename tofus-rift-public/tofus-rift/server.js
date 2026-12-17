// Tofu's RIFT local server. Keeps your Riot key on your computer and never sends it to the browser.
const http = require('http'), fs = require('fs'), path = require('path');
try { // tiny .env loader, no packages needed
  for (const l of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
    const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
} catch {}
const KEY = process.env.RIOT_KEY, PORT = process.env.PORT || 3000;
if (!KEY) { console.error('Missing RIOT_KEY. Copy .env.example to .env and paste your key in it.'); process.exit(1); }
if (typeof fetch !== 'function') { console.error('Node 18 or newer is required. Run: node -v'); process.exit(1); }

const CLUSTER = { na1:'americas', br1:'americas', la1:'americas', la2:'americas', euw1:'europe', eun1:'europe', tr1:'europe', ru:'europe', me1:'europe', kr:'asia', jp1:'asia', oc1:'sea', ph2:'sea', sg2:'sea', th2:'sea', tw2:'sea', vn2:'sea' };

class ApiError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

async function riot(host, p, retry = true) {
  const r = await fetch(`https://${host}${p}`, { headers: { 'X-Riot-Token': KEY } });
  if (r.status === 429 && retry) {
    await new Promise(s => setTimeout(s, (+r.headers.get('retry-after') || 2) * 1000));
    return riot(host, p, false);
  }
  if (r.status === 404) throw new ApiError(404, 'Not found. Check the name, tag and region.');
  if (r.status === 401 || r.status === 403) throw new ApiError(502, 'Riot rejected the key. Development keys expire every 24 hours: regenerate it at developer.riotgames.com and update .env.');
  if (r.status === 429) throw new ApiError(429, 'Riot rate limit hit. Wait a minute and try again.');
  if (!r.ok) throw new ApiError(502, `Riot returned ${r.status}.`);
  return r.json();
}

let DD = null; // champion id -> name map from Data Dragon (public, no key)
async function dd() {
  if (DD) return DD;
  const v = (await (await fetch('https://ddragon.leagueoflegends.com/api/versions.json')).json())[0];
  const c = await (await fetch(`https://ddragon.leagueoflegends.com/cdn/${v}/data/en_US/champion.json`)).json();
  const byKey = {}, byId = {}, list = [];
  for (const k in c.data) { byKey[c.data[k].key] = { name: c.data[k].name, id: c.data[k].id }; byId[c.data[k].id] = c.data[k].name; list.push({ id: c.data[k].id, name: c.data[k].name, title: c.data[k].title, tags: c.data[k].tags }); }
  return (DD = { v, byKey, byId, list: list.sort((a, b) => a.name.localeCompare(b.name)) });
}

async function lookup(name, tag, region) {
  const cl = CLUSTER[region];
  if (!cl) throw new ApiError(400, 'Unknown region.');
  const big = `${cl}.api.riotgames.com`, small = `${region}.api.riotgames.com`;
  const [d, acct] = await Promise.all([dd(), riot(big, `/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(name)}/${encodeURIComponent(tag)}`)]);
  const p = acct.puuid;
  const [sum, league, mast, ids] = await Promise.all([
    riot(small, `/lol/summoner/v4/summoners/by-puuid/${p}`),
    riot(small, `/lol/league/v4/entries/by-puuid/${p}`),
    riot(small, `/lol/champion-mastery/v4/champion-masteries/by-puuid/${p}/top?count=6`),
    riot(big, `/lol/match/v5/matches/by-puuid/${p}/ids?count=10&type=ranked`),
  ]);
  const raw = await Promise.all(ids.map(id => riot(big, `/lol/match/v5/matches/${id}`).catch(() => null)));
  const matches = raw.filter(Boolean).map(x => {
    const m = x.info, me = m.participants.find(q => q.puuid === p);
    if (!me) return null;
    const team = m.participants.filter(q => q.teamId === me.teamId);
    const tk = team.reduce((a, q) => a + q.kills, 0), td = team.reduce((a, q) => a + q.totalDamageDealtToChampions, 0);
    return { champ: me.championName, win: me.win, k: me.kills, d: me.deaths, a: me.assists,
      cs: me.totalMinionsKilled + me.neutralMinionsKilled, mins: m.gameDuration / 60, vision: me.visionScore,
      kp: tk ? (me.kills + me.assists) / tk : 0, dmg: td ? me.totalDamageDealtToChampions / td : 0, role: me.teamPosition };
  }).filter(Boolean);
  const solo = league.find(e => e.queueType === 'RANKED_SOLO_5x5');
  return {
    name: acct.gameName, tag: acct.tagLine, level: sum.summonerLevel, icon: sum.profileIconId, version: d.v,
    rank: solo ? { tier: solo.tier, div: solo.rank, lp: solo.leaguePoints, w: solo.wins, l: solo.losses } : null,
    mastery: mast.map(m => ({ ...(d.byKey[m.championId] || { name: 'Champion ' + m.championId, id: '' }), level: m.championLevel, points: m.championPoints })),
    matches,
  };
}


// ---- Home screen: live patch, top players, and champion stats from their recent games ----
const metaCache = {};
async function pool(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]).catch(() => null); }
  }));
  return out;
}
async function meta(region) {
  const hit = metaCache[region];
  if (hit && Date.now() - hit.t < 30 * 60 * 1000) return hit.d; // cached 30 min to save your rate limit
  const cl = CLUSTER[region];
  if (!cl) throw new ApiError(400, 'Unknown region.');
  const big = `${cl}.api.riotgames.com`, small = `${region}.api.riotgames.com`;
  const d = await dd();
  const lg = await riot(small, '/lol/league/v4/challengerleagues/by-queue/RANKED_SOLO_5x5');
  const top = lg.entries.sort((a, b) => b.leaguePoints - a.leaguePoints).slice(0, 10);
  const players = (await pool(top, 4, async e => {
    const puuid = e.puuid || (await riot(small, `/lol/summoner/v4/summoners/${e.summonerId}`)).puuid;
    const a = await riot(big, `/riot/account/v1/accounts/by-puuid/${puuid}`);
    return { puuid, name: a.gameName, tag: a.tagLine, lp: e.leaguePoints, w: e.wins, l: e.losses };
  })).filter(Boolean);
  const idLists = await pool(players.slice(0, 8), 4, p => riot(big, `/lol/match/v5/matches/by-puuid/${p.puuid}/ids?count=4&type=ranked`));
  const ids = [...new Set(idLists.filter(Boolean).flat())];
  const games = (await pool(ids, 5, id => riot(big, `/lol/match/v5/matches/${id}`))).filter(Boolean);
  const st = {}, get = id => st[id] || (st[id] = { id, pick: 0, win: 0, ban: 0 });
  for (const g of games) {
    for (const p of g.info.participants) { const c = get(p.championName); c.pick++; if (p.win) c.win++; }
    for (const t of g.info.teams) for (const b of t.bans) { const ch = d.byKey[b.championId]; if (ch) get(ch.id).ban++; }
  }
  const n = games.length || 1;
  const champs = Object.values(st).map(c => ({ id: c.id, name: d.byId[c.id] || c.id, pick: c.pick / n, ban: c.ban / n, win: c.pick >= 3 ? c.win / c.pick : null, games: c.pick }))
    .sort((a, b) => (b.pick + b.ban) - (a.pick + a.ban)).slice(0, 12);
  const data = { version: d.v, patch: d.v.split('.').slice(0, 2).join('.'), region, sample: { games: games.length, players: Math.min(8, players.length) },
    players: players.map(({ puuid, ...r }) => r), champs };
  metaCache[region] = { t: Date.now(), d: data };
  return data;
}

// ---- Patch changes: compares Riot's public game data (Data Dragon) between the last two patches ----
let CHG = null;
const STAT = { hp:'Health', hpperlevel:'Health per level', mp:'Mana', mpperlevel:'Mana per level', movespeed:'Move speed', armor:'Armor', armorperlevel:'Armor per level', spellblock:'Magic resist', spellblockperlevel:'Magic resist per level', attackrange:'Attack range', hpregen:'Health regen', hpregenperlevel:'Health regen per level', mpregen:'Mana regen', mpregenperlevel:'Mana regen per level', crit:'Crit', critperlevel:'Crit per level', attackdamage:'Attack damage', attackdamageperlevel:'Attack damage per level', attackspeedperlevel:'Attack speed per level', attackspeed:'Attack speed' };
const ISTAT = { FlatPhysicalDamageMod:'Attack damage', FlatMagicDamageMod:'Ability power', FlatHPPoolMod:'Health', FlatMPPoolMod:'Mana', FlatArmorMod:'Armor', FlatSpellBlockMod:'Magic resist', PercentAttackSpeedMod:'Attack speed', FlatCritChanceMod:'Crit chance', FlatMovementSpeedMod:'Move speed', PercentMovementSpeedMod:'Move speed', PercentLifeStealMod:'Life steal', FlatHPRegenMod:'Health regen', FlatMPRegenMod:'Mana regen' };
const rnd = n => Math.round(n * 1000) / 1000;
const plain = t => (t || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
async function changes() {
  if (CHG && Date.now() - CHG.t < 6 * 3600 * 1000) return CHG.d;
  const vs = await (await fetch('https://ddragon.leagueoflegends.com/api/versions.json')).json();
  const mm = v => v.split('.').slice(0, 2).join('.'), cur = vs[0], prev = vs.find(v => mm(v) !== mm(cur));
  const get = async (v, f) => (await (await fetch(`https://ddragon.leagueoflegends.com/cdn/${v}/data/en_US/${f}.json`)).json()).data;
  const [cc, pc, ci, pi] = await Promise.all([get(cur, 'champion'), get(prev, 'champion'), get(cur, 'item'), get(prev, 'item')]);
  const champs = [];
  for (const id in cc) {
    if (!pc[id]) { champs.push({ id, name: cc[id].name, changes: ['New champion'] }); continue; }
    const ch = [];
    for (const k in STAT) if (cc[id].stats[k] !== pc[id].stats[k]) ch.push(`${STAT[k]} ${rnd(pc[id].stats[k])} → ${rnd(cc[id].stats[k])}`);
    if (ch.length) champs.push({ id, name: cc[id].name, changes: ch });
  }
  const sr = x => x && x.gold && x.gold.purchasable && x.maps && x.maps['11'] && x.name;
  const items = [], added = [], removed = [];
  const pct = k => k.startsWith('Percent') || k === 'FlatCritChanceMod';
  for (const id in ci) {
    if (!sr(ci[id])) continue;
    if (!pi[id]) { added.push(ci[id].name); continue; }
    const a = pi[id], b = ci[id], ch = [];
    if (a.gold.total !== b.gold.total) ch.push(`Cost ${a.gold.total} → ${b.gold.total}`);
    const keys = new Set([...Object.keys(a.stats || {}), ...Object.keys(b.stats || {})]);
    for (const k of keys) {
      const x = (a.stats || {})[k] || 0, y = (b.stats || {})[k] || 0;
      if (x === y) continue;
      const lab = ISTAT[k] || k.replace(/^(Flat|Percent)/, '').replace(/Mod$/, '').replace(/([A-Z])/g, ' $1').trim();
      ch.push(pct(k) ? `${lab} ${rnd(x * 100)}% → ${rnd(y * 100)}%` : `${lab} ${rnd(x)} → ${rnd(y)}`);
    }
    if (plain(a.description) !== plain(b.description)) ch.push('Effect text changed');
    if (ch.length) items.push({ name: b.name, changes: ch });
  }
  for (const id in pi) if (sr(pi[id]) && !sr(ci[id])) removed.push(pi[id].name);
  const data = { from: mm(prev), to: mm(cur), champs: champs.slice(0, 40), items: items.slice(0, 40), added, removed };
  CHG = { t: Date.now(), d: data };
  return data;
}

// ---- Champion guides: Riot's own champion data (abilities, tips for and against) ----
const GUIDE = {};
async function guide(id) {
  const d = await dd();
  if (!d.list.some(c => c.id === id)) throw new ApiError(404, 'Champion not found.');
  if (GUIDE[id] && GUIDE[id].v === d.v) return GUIDE[id].d;
  const r = await fetch(`https://ddragon.leagueoflegends.com/cdn/${d.v}/data/en_US/champion/${id}.json`);
  if (!r.ok) throw new ApiError(502, 'Could not load this guide right now.');
  const c = (await r.json()).data[id];
  const out = { version: d.v, id, name: c.name, title: c.title, tags: c.tags, info: c.info, allytips: c.allytips, enemytips: c.enemytips,
    passive: { name: c.passive.name, description: plain(c.passive.description), image: c.passive.image.full },
    spells: c.spells.map(s => { const res = (s.resource || '').replace(/\{\{[^}]*\}\}/g, '').trim();
      return { name: s.name, description: plain(s.description), cd: s.cooldownBurn, cost: s.costBurn === '0' ? '' : (s.costBurn + ' ' + res).trim(), range: s.rangeBurn, image: s.image.full }; }) };
  GUIDE[id] = { v: d.v, d: out };
  return out;
}

// ---- Public-site safety: per-visitor rate limit and a short cache so traffic can't burn your Riot limits ----
const hits = new Map(), lkCache = new Map();
const clientIp = req => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
function limited(ip, max, ms) {
  const now = Date.now(), a = (hits.get(ip) || []).filter(t => now - t < ms);
  a.push(now); hits.set(ip, a);
  return a.length > max;
}
setInterval(() => { const now = Date.now(); for (const [k, a] of hits) if (!a.some(t => now - t < 60000)) hits.delete(k); }, 60000).unref();

const TYPES = { '.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.png':'image/png', '.svg':'image/svg+xml', '.txt':'text/plain; charset=utf-8' };
const PUB = path.join(__dirname, 'public');

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  if (u.pathname === '/api/changes') {
    try { const c = await changes(); res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(c)); }
    catch (e) { console.error(e); res.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Could not load patch changes right now.' })); }
    return;
  }
  if (u.pathname === '/api/champions') {
    try { const d = await dd(); res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ version: d.v, champs: d.list })); }
    catch (e) { console.error(e); res.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Could not load the champion list.' })); }
    return;
  }
  if (u.pathname === '/api/champion') {
    try { const g = await guide(u.searchParams.get('id') || ''); res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(g)); }
    catch (e) { const st = e instanceof ApiError ? e.status : 502; if (st === 502 && !(e instanceof ApiError)) console.error(e);
      res.writeHead(st, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: e instanceof ApiError ? e.message : 'Could not load this guide right now.' })); }
    return;
  }
  if (u.pathname === '/api/meta') {
    try {
      const data = await meta((u.searchParams.get('region') || 'na1').toLowerCase());
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    } catch (e) {
      const s = e instanceof ApiError ? e.status : 500;
      if (s === 500) console.error(e);
      res.writeHead(s, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: s === 500 ? 'Server error. See the terminal.' : e.message }));
    }
    return;
  }
  if (u.pathname === '/api/summoner') {
    try {
      const name = (u.searchParams.get('name') || '').trim(), tag = (u.searchParams.get('tag') || '').trim();
      if (!name || !tag) throw new ApiError(400, 'Enter a Riot ID like Name#TAG.');
      if (limited(clientIp(req), 15, 60000)) throw new ApiError(429, 'Too many searches. Please wait a minute and try again.');
      const region = (u.searchParams.get('region') || 'na1').toLowerCase(), ck = `${region}/${name.toLowerCase()}#${tag.toLowerCase()}`;
      let c = lkCache.get(ck);
      if (!c || Date.now() - c.t > 300000) { c = { t: Date.now(), d: await lookup(name, tag, region) }; if (lkCache.size > 500) lkCache.clear(); lkCache.set(ck, c); }
      const data = c.d;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    } catch (e) {
      const s = e instanceof ApiError ? e.status : 500;
      if (s === 500) console.error(e);
      res.writeHead(s, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: s === 500 ? 'Server error. See the terminal.' : e.message }));
    }
    return;
  }
  const f = path.normalize(path.join(PUB, u.pathname === '/' ? 'index.html' : u.pathname));
  if (!f.startsWith(PUB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404).end('Not found'); return; }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' }).end(fs.readFileSync(f));
}).listen(PORT, process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1'), () => console.log(`Tofu's RIFT running at http://localhost:${PORT}`));
