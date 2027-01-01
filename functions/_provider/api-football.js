// API-Football v3 adapter (https://www.api-football.com/)
// Free plan: 100 requests/day -> protected with aggressive Cloudflare edge caching
// + in-memory stale-on-429 fallback so visitors stay fast and within quota.

const BASE_URL = 'https://v3.football.api-sports.io';

export const COMPETITIONS = [
  { id: 'pl', code: 'PL', apiId: 39, name: 'Premier League', area: 'England', emblem: 'https://media.api-sports.io/football/leagues/39.png' },
  { id: 'pd', code: 'PD', apiId: 140, name: 'La Liga', area: 'Spain', emblem: 'https://media.api-sports.io/football/leagues/140.png' },
  { id: 'bl1', code: 'BL1', apiId: 78, name: 'Bundesliga', area: 'Germany', emblem: 'https://media.api-sports.io/football/leagues/78.png' },
  { id: 'sa', code: 'SA', apiId: 135, name: 'Serie A', area: 'Italy', emblem: 'https://media.api-sports.io/football/leagues/135.png' },
  { id: 'fl1', code: 'FL1', apiId: 61, name: 'Ligue 1', area: 'France', emblem: 'https://media.api-sports.io/football/leagues/61.png' },
  { id: 'cl', code: 'CL', apiId: 2, name: 'UEFA Champions League', area: 'Europe', emblem: 'https://media.api-sports.io/football/leagues/2.png' },
  { id: 'ded', code: 'DED', apiId: 88, name: 'Eredivisie', area: 'Netherlands', emblem: 'https://media.api-sports.io/football/leagues/88.png' },
  { id: 'ppl', code: 'PPL', apiId: 94, name: 'Primeira Liga', area: 'Portugal', emblem: 'https://media.api-sports.io/football/leagues/94.png' },
  { id: 'elc', code: 'ELC', apiId: 40, name: 'Championship', area: 'England', emblem: 'https://media.api-sports.io/football/leagues/40.png' },
  { id: 'bsa', code: 'BSA', apiId: 71, name: 'Brasileirão Série A', area: 'Brazil', emblem: 'https://media.api-sports.io/football/leagues/71.png' },
  { id: 'ec', code: 'EC', apiId: 4, name: 'Euro Championship', area: 'Europe', emblem: 'https://media.api-sports.io/football/leagues/4.png' },
  { id: 'wc', code: 'WC', apiId: 1, name: 'FIFA World Cup', area: 'World', emblem: 'https://media.api-sports.io/football/leagues/1.png' },
];

const BY_CODE = new Map(COMPETITIONS.map((c) => [c.code.toUpperCase(), c]));
const BY_API_ID = new Map(COMPETITIONS.map((c) => [c.apiId, c]));

const STATUS_MAP = {
  TBD: 'scheduled',
  NS: 'scheduled',
  '1H': 'live',
  '2H': 'live',
  ET: 'live',
  P: 'live',
  LIVE: 'live',
  BT: 'ht',
  HT: 'ht',
  FT: 'ft',
  AET: 'ft',
  PEN: 'ft',
  PST: 'postponed',
  SUSP: 'postponed',
  INT: 'postponed',
  CANC: 'cancelled',
  ABD: 'cancelled',
  AWD: 'ft',
  WO: 'ft',
};

const memCache = new Map();
const inFlight = new Map();
let detectedMaxSeason = null;

function getKey(env) {
  if (!env || !env.API_FOOTBALL_KEY) {
    throw new Error('API_FOOTBALL_KEY is missing in server environment secrets');
  }
  return env.API_FOOTBALL_KEY;
}

// Compute current European football season (e.g. Jan 2027 -> 2026; Aug 2027 -> 2027).
function currentSeason(override) {
  if (override && /^\d{4}$/.test(String(override))) return Number(override);
  if (detectedMaxSeason) return detectedMaxSeason;
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + 1;
  return m >= 7 ? y : y - 1;
}

function parseAllowedSeason(errors) {
  if (!errors) return null;
  const msg = typeof errors === 'string' ? errors : JSON.stringify(errors);
  const range = msg.match(/try from\s+(\d{4})\s+to\s+(\d{4})/i);
  if (range) return Number(range[2]);
  return null;
}

function resolveLeague(codeOrId) {
  if (!codeOrId) return BY_CODE.get('PL');
  const s = String(codeOrId).trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return BY_API_ID.get(n) || { id: s, code: s, apiId: n, name: s, area: '', emblem: '' };
  }
  return BY_CODE.get(s.toUpperCase()) || BY_CODE.get('PL');
}

function shortCode(name) {
  const s = String(name || '?').replace(/[^A-Za-z0-9]/g, '');
  return s.slice(0, 3).toUpperCase() || '?';
}

async function afFetch(path, env, ttlSeconds = 300) {
  const url = `${BASE_URL}${path}`;
  const cacheKey = new Request(url, { method: 'GET' });
  const cfCache = typeof caches !== 'undefined' && caches.default ? caches.default : null;

  if (cfCache) {
    try {
      const hit = await cfCache.match(cacheKey);
      if (hit) {
        const cached = await hit.json();
        memCache.set(url, cached);
        return cached;
      }
    } catch { /* ignore cache read error */ }
  }

  if (inFlight.has(url)) return inFlight.get(url);

  const reqPromise = (async () => {
    const res = await fetch(url, {
      headers: {
        'x-apisports-key': getKey(env),
        accept: 'application/json',
      },
    });
    if (!res.ok) {
      if ((res.status === 429 || res.status >= 500) && memCache.has(url)) {
        return memCache.get(url);
      }
      const body = await res.text().catch(() => '');
      throw new Error(`API-Football HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    const data = await res.json();
    if (data && data.errors && Object.keys(data.errors).length > 0) {
      if (memCache.has(url)) return memCache.get(url);
      const err = new Error(`API-Football error: ${JSON.stringify(data.errors).slice(0, 200)}`);
      err.afErrors = data.errors;
      throw err;
    }
    memCache.set(url, data);

    if (cfCache && ttlSeconds > 0) {
      try {
        await cfCache.put(
          cacheKey,
          new Response(JSON.stringify(data), {
            headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${ttlSeconds}` },
          })
        );
      } catch { /* ignore cache write error */ }
    }
    return data;
  })().finally(() => {
    inFlight.delete(url);
  });

  inFlight.set(url, reqPromise);
  return reqPromise;
}

async function fetchWithSeasonFallback(buildPath, env, ttlSeconds) {
  const preferred = currentSeason(env && env.API_FOOTBALL_SEASON);
  try {
    return await afFetch(buildPath(preferred), env, ttlSeconds);
  } catch (err) {
    const maxAllowed = parseAllowedSeason(err && err.afErrors);
    if (maxAllowed && maxAllowed !== preferred) {
      detectedMaxSeason = maxAllowed;
      return afFetch(buildPath(maxAllowed), env, ttlSeconds);
    }
    throw err;
  }
}

function mapEventType(ev) {
  const t = String(ev.type || '').toLowerCase();
  const d = String(ev.detail || '').toLowerCase();
  if (t === 'goal') {
    if (d.includes('own goal')) return 'own_goal';
    if (d.includes('penalty')) return 'penalty_goal';
    return 'goal';
  }
  if (t === 'card') return d.includes('red') ? 'red' : 'yellow';
  if (t === 'subst') return 'sub';
  return 'goal';
}

function mapEvents(rawEvents, homeId) {
  if (!Array.isArray(rawEvents)) return [];
  return rawEvents.map((ev) => {
    const rawMin = ev.time && ev.time.elapsed != null ? Number(ev.time.elapsed) : null;
    const minute = rawMin != null && Number.isFinite(rawMin) && rawMin >= 0 ? rawMin : null;
    const extra = ev.time && ev.time.extra != null && Number(ev.time.extra) > 0 ? Number(ev.time.extra) : null;
    return {
      minute,
      extra,
      type: mapEventType(ev),
      team_side: ev.team && ev.team.id === homeId ? 'home' : 'away',
      player: (ev.player && ev.player.name) || '',
      assist: (ev.assist && ev.assist.name) || '',
    };
  });
}

function mapLineupSide(lu, isHome) {
  if (!lu || !Array.isArray(lu.startXI) || !lu.startXI.length) return null;
  const rows = new Map();
  lu.startXI.forEach((item) => {
    const p = item.player || {};
    const parts = String(p.grid || '1:1').split(':');
    const r = Math.max(1, Number(parts[0]) || 1);
    const c = Math.max(1, Number(parts[1]) || 1);
    if (!rows.has(r)) rows.set(r, []);
    rows.get(r).push({ p, c });
  });
  const maxRow = Math.max(...Array.from(rows.keys()), 4);
  const xi = [];
  for (const [r, list] of rows.entries()) {
    list.sort((a, b) => a.c - b.c);
    const frac = maxRow > 1 ? (r - 1) / (maxRow - 1) : 0;
    const x = isHome ? Math.round(9 + frac * 37) : Math.round(91 - frac * 37);
    list.forEach((entry, idx) => {
      const y = list.length === 1 ? 50 : Math.round(16 + (idx / (list.length - 1)) * 68);
      xi.push({
        n: entry.p.number != null ? entry.p.number : idx + 1,
        name: entry.p.name || '',
        x,
        y,
      });
    });
  }
  return {
    formation: lu.formation || '',
    xi,
    bench: Array.isArray(lu.substitutes) ? lu.substitutes.map((s) => (s.player && s.player.name) || '').filter(Boolean) : [],
  };
}

function parseStatVal(v) {
  if (v == null) return 0;
  if (typeof v === 'number') return v;
  const cleaned = String(v).replace('%', '').trim();
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function mapStats(rawStats, homeId) {
  if (!Array.isArray(rawStats) || rawStats.length < 2) return null;
  const homeObj = rawStats.find((s) => s.team && s.team.id === homeId) || rawStats[0];
  const awayObj = rawStats.find((s) => s !== homeObj) || rawStats[1];
  const pick = (obj, names) => {
    const arr = (obj && obj.statistics) || [];
    for (const name of names) {
      const found = arr.find((st) => String(st.type || '').toLowerCase() === name.toLowerCase());
      if (found && found.value != null) return parseStatVal(found.value);
    }
    return null;
  };
  const pair = (names) => {
    const h = pick(homeObj, names);
    const a = pick(awayObj, names);
    return (h != null || a != null) ? [h ?? 0, a ?? 0] : null;
  };
  const hy = pick(homeObj, ['Yellow Cards']) ?? 0;
  const hr = pick(homeObj, ['Red Cards']) ?? 0;
  const ay = pick(awayObj, ['Yellow Cards']) ?? 0;
  const ar = pick(awayObj, ['Red Cards']) ?? 0;
  const hasCards = pick(homeObj, ['Yellow Cards']) != null || pick(awayObj, ['Yellow Cards']) != null;

  const out = {
    possession: pair(['Ball Possession']),
    shots: pair(['Total Shots']),
    xG: pair(['expected_goals', 'Expected Goals']),
    corners: pair(['Corner Kicks']),
    cards: hasCards ? [hy + hr, ay + ar] : null,
  };
  return Object.values(out).some(Boolean) ? out : null;
}

export function mapFixture(raw) {
  const f = raw.fixture || {};
  const st = f.status || {};
  const lg = raw.league || {};
  const known = BY_API_ID.get(lg.id);
  const home = (raw.teams && raw.teams.home) || {};
  const away = (raw.teams && raw.teams.away) || {};
  const goals = raw.goals || {};
  const homeLu = Array.isArray(raw.lineups) ? mapLineupSide(raw.lineups.find((l) => l.team && l.team.id === home.id) || raw.lineups[0], true) : null;
  const awayLu = Array.isArray(raw.lineups) && raw.lineups.length > 1 ? mapLineupSide(raw.lineups.find((l) => l.team && l.team.id === away.id) || raw.lineups[1], false) : null;

  const status = STATUS_MAP[st.short] || 'scheduled';
  const played = status === 'live' || status === 'ht' || status === 'ft';

  return {
    id: String(f.id),
    league_id: known ? known.id : String(lg.id || 'unknown'),
    league_name: lg.name || (known ? known.name : ''),
    league_emblem: lg.logo || (known ? known.emblem : ''),
    kick_off_utc: f.date || '',
    status,
    minute: st.elapsed != null && st.elapsed > 0 ? st.elapsed : null,
    home_team: home.id != null ? String(home.id) : '',
    away_team: away.id != null ? String(away.id) : '',
    home_name: home.name || '',
    away_name: away.name || '',
    home_short: shortCode(home.name),
    away_short: shortCode(away.name),
    home_crest: home.logo || '',
    away_crest: away.logo || '',
    score_home: played ? (goals.home != null ? goals.home : 0) : null,
    score_away: played ? (goals.away != null ? goals.away : 0) : null,
    venue: (f.venue && f.venue.name) || '',
    broadcasters: [],
    events: mapEvents(raw.events, home.id),
    lineups: (homeLu && awayLu) ? { home: homeLu, away: awayLu } : null,
    stats: mapStats(raw.statistics, home.id),
  };
}

export async function getMatches(env, dayKey, competitionCodes) {
  const date = dayKey || new Date().toISOString().slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);
  const ttl = date === today ? 300 : 1800;
  const data = await afFetch(`/fixtures?date=${encodeURIComponent(date)}`, env, ttl);
  let fixtures = Array.isArray(data.response) ? data.response : [];

  if (competitionCodes) {
    const allowed = new Set(
      String(competitionCodes)
        .split(',')
        .map((c) => resolveLeague(c.trim()).apiId)
    );
    fixtures = fixtures.filter((fx) => fx.league && allowed.has(fx.league.id));
  } else {
    // Prioritize known top leagues first while keeping the list focused and clean.
    const topIds = new Set(COMPETITIONS.map((c) => c.apiId));
    const top = fixtures.filter((fx) => fx.league && topIds.has(fx.league.id));
    if (top.length > 0) fixtures = top;
  }

  return fixtures.map(mapFixture);
}

export async function getMatch(env, id) {
  const data = await afFetch(`/fixtures?id=${encodeURIComponent(id)}`, env, 180);
  const raw = (data.response || [])[0];
  if (!raw) throw new Error(`Fixture ${id} not found`);
  return mapFixture(raw);
}

export async function getStandings(env, competitionCode = 'PL') {
  const lg = resolveLeague(competitionCode);
  const data = await fetchWithSeasonFallback((season) => `/standings?league=${lg.apiId}&season=${season}`, env, 21600);
  const leagueObj = data && data.response && data.response[0] && data.response[0].league;
  const table = (leagueObj && leagueObj.standings && leagueObj.standings[0]) || [];
  return table.map((row) => ({
    league_id: lg.id,
    team_id: String(row.team.id),
    team_name: row.team.name,
    short: shortCode(row.team.name),
    crest: row.team.logo || '',
    p: row.all ? row.all.played : 0,
    w: row.all ? row.all.win : 0,
    d: row.all ? row.all.draw : 0,
    l: row.all ? row.all.lose : 0,
    gf: row.all && row.all.goals ? row.all.goals.for : 0,
    ga: row.all && row.all.goals ? row.all.goals.against : 0,
    pts: row.points != null ? row.points : 0,
  }));
}

export async function getCompetitions() {
  return COMPETITIONS.map(({ id, code, name, area, emblem }) => ({ id, code, name, area, emblem }));
}

export async function getTeams(env, competitionCode = 'PL') {
  const lg = resolveLeague(competitionCode);
  const data = await fetchWithSeasonFallback((season) => `/teams?league=${lg.apiId}&season=${season}`, env, 21600);
  return (data.response || []).map((item) => {
    const t = item.team || {};
    const v = item.venue || {};
    return {
      id: String(t.id),
      name: t.name || '',
      short: t.code || shortCode(t.name),
      color: '#2563EB',
      coach: '',
      venue: v.name || '',
      crest: t.logo || '',
    };
  });
}

export async function getTeam(env, teamId) {
  const [teamData, squadData] = await Promise.all([
    afFetch(`/teams?id=${encodeURIComponent(teamId)}`, env, 21600),
    afFetch(`/players/squads?team=${encodeURIComponent(teamId)}`, env, 21600).catch(() => ({ response: [] })),
  ]);
  const item = (teamData.response || [])[0] || {};
  const t = item.team || {};
  const v = item.venue || {};
  const players = (squadData.response && squadData.response[0] && squadData.response[0].players) || [];
  return {
    id: String(t.id || teamId),
    name: t.name || '',
    short: t.code || shortCode(t.name),
    color: '#2563EB',
    coach: '',
    venue: v.name || '',
    crest: t.logo || '',
    founded: t.founded || null,
    squad: players.map((p, i) => ({
      id: String(p.id),
      n: p.number != null ? p.number : i + 1,
      name: p.name || '',
      pos: p.position || '-',
      nationality: p.nationality || '',
    })),
  };
}

export async function getScorers(env, competitionCode = 'PL', limit = 10) {
  const lg = resolveLeague(competitionCode);
  const data = await fetchWithSeasonFallback((season) => `/players/topscorers?league=${lg.apiId}&season=${season}`, env, 21600);
  return (data.response || []).slice(0, Number(limit) || 10).map((item) => {
    const p = item.player || {};
    const st = (item.statistics && item.statistics[0]) || {};
    return {
      player: p.name || '',
      team: (st.team && st.team.name) || '',
      goals: (st.goals && st.goals.total) || 0,
      assists: (st.goals && st.goals.assists) || 0,
      playedMatches: (st.games && st.games.appearences) || 0,
    };
  });
}
