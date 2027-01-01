const BASE_URL = 'https://api.football-data.org/v4';

// Exact 12 competitions available on the football-data.org free tier.
export const FREE_TIER_COMPETITIONS = [
  { id: 'pl', code: 'PL', name: 'Premier League', area: 'England' },
  { id: 'pd', code: 'PD', name: 'La Liga', area: 'Spain' },
  { id: 'bl1', code: 'BL1', name: 'Bundesliga', area: 'Germany' },
  { id: 'sa', code: 'SA', name: 'Serie A', area: 'Italy' },
  { id: 'fl1', code: 'FL1', name: 'Ligue 1', area: 'France' },
  { id: 'cl', code: 'CL', name: 'UEFA Champions League', area: 'Europe' },
  { id: 'ded', code: 'DED', name: 'Eredivisie', area: 'Netherlands' },
  { id: 'ppl', code: 'PPL', name: 'Primeira Liga', area: 'Portugal' },
  { id: 'elc', code: 'ELC', name: 'Championship', area: 'England' },
  { id: 'bsa', code: 'BSA', name: 'Campeonato Brasileiro Série A', area: 'Brazil' },
  { id: 'ec', code: 'EC', name: 'UEFA European Championship', area: 'Europe' },
  { id: 'wc', code: 'WC', name: 'FIFA World Cup', area: 'World' },
];

const FREE_CODES = new Set(FREE_TIER_COMPETITIONS.map((c) => c.code));

const STATUS_MAP = {
  SCHEDULED: 'scheduled',
  TIMED: 'scheduled',
  IN_PLAY: 'live',
  PAUSED: 'ht',
  FINISHED: 'ft',
  POSTPONED: 'postponed',
  CANCELLED: 'cancelled',
  SUSPENDED: 'postponed',
};

function getToken(env) {
  if (!env || !env.FOOTBALL_DATA_TOKEN) {
    throw new Error('FOOTBALL_DATA_TOKEN is missing in server environment secrets');
  }
  return env.FOOTBALL_DATA_TOKEN;
}

const memCache = new Map();

async function fdFetch(path, env, ttlSeconds = 60) {
  const url = `${BASE_URL}${path}`;
  const cacheKey = new Request(url, { method: 'GET' });
  const cfCache = typeof caches !== 'undefined' && caches.default ? caches.default : null;

  if (cfCache) {
    try {
      const hit = await cfCache.match(cacheKey);
      if (hit) {
        const cachedData = await hit.json();
        memCache.set(url, cachedData);
        return cachedData;
      }
    } catch { /* ignore cache read error */ }
  }

  const res = await fetch(url, {
    headers: {
      'X-Auth-Token': getToken(env),
      accept: 'application/json',
    },
  });
  if (!res.ok) {
    // On rate limit (429) or transient 5xx, serve last known good data instead of failing.
    if ((res.status === 429 || res.status >= 500) && memCache.has(url)) {
      return memCache.get(url);
    }
    const body = await res.text().catch(() => '');
    throw new Error(`football-data.org HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  memCache.set(url, data);

  if (cfCache && ttlSeconds > 0) {
    try {
      const toCache = new Response(JSON.stringify(data), {
        headers: {
          'content-type': 'application/json',
          'cache-control': `public, max-age=${ttlSeconds}`,
        },
      });
      await cfCache.put(cacheKey, toCache);
    } catch { /* ignore cache write error */ }
  }
  return data;
}

function shortCode(team) {
  if (!team) return '?';
  if (team.tla) return team.tla;
  const s = (team.shortName || team.name || '?').replace(/[^A-Za-z0-9]/g, '');
  return s.slice(0, 3).toUpperCase() || '?';
}

function buildLineupSide(team, isHome) {
  if (!team || !Array.isArray(team.lineup) || !team.lineup.length) return null;
  // Distribute players cleanly across the half-pitch (free tier rarely includes x/y coordinates).
  const xi = team.lineup.slice(0, 11).map((p, i) => {
    let x = isHome ? 10 : 90;
    let y = 50;
    if (i > 0 && i <= 4) {
      x = isHome ? 23 : 77;
      y = 18 + (i - 1) * 21;
    } else if (i > 4 && i <= 7) {
      x = isHome ? 36 : 64;
      y = 26 + (i - 5) * 24;
    } else if (i > 7) {
      x = isHome ? 46 : 54;
      y = 22 + (i - 8) * 28;
    }
    return {
      n: p.shirtNumber != null ? p.shirtNumber : i + 1,
      name: p.name || '',
      x,
      y,
    };
  });
  return {
    formation: team.formation || '',
    xi,
    bench: Array.isArray(team.bench) ? team.bench.map((b) => b.name || '').filter(Boolean) : [],
  };
}

export function mapMatch(raw) {
  const score = raw.score || {};
  const ft = score.fullTime || {};
  const ht = score.halfTime || {};
  const homeLu = buildLineupSide(raw.homeTeam, true);
  const awayLu = buildLineupSide(raw.awayTeam, false);
  const status = STATUS_MAP[raw.status] || 'scheduled';
  const played = status === 'live' || status === 'ht' || status === 'ft';
  const goals = Array.isArray(raw.goals) ? raw.goals.map((g) => {
    const gType = String(g.type || '').toUpperCase();
    const type = gType === 'OWN' ? 'own_goal' : gType === 'PENALTY' ? 'penalty_goal' : 'goal';
    return {
      minute: g.minute != null && g.minute >= 0 ? g.minute : null,
      type,
      team_side: raw.homeTeam && g.team && g.team.id === raw.homeTeam.id ? 'home' : 'away',
      player: g.scorer ? g.scorer.name : '',
      assist: g.assist ? g.assist.name : '',
      detail: g.type || '',
    };
  }) : [];

  return {
    id: String(raw.id),
    league_id: raw.competition && raw.competition.code ? raw.competition.code.toLowerCase() : 'unknown',
    league_name: raw.competition ? raw.competition.name : '',
    league_emblem: raw.competition ? (raw.competition.emblem || '') : '',
    kick_off_utc: raw.utcDate,
    status,
    minute: raw.minute || null,
    home_team: raw.homeTeam ? String(raw.homeTeam.id) : '',
    away_team: raw.awayTeam ? String(raw.awayTeam.id) : '',
    home_name: raw.homeTeam ? (raw.homeTeam.shortName || raw.homeTeam.name || '') : '',
    away_name: raw.awayTeam ? (raw.awayTeam.shortName || raw.awayTeam.name || '') : '',
    home_short: shortCode(raw.homeTeam),
    away_short: shortCode(raw.awayTeam),
    home_crest: raw.homeTeam ? (raw.homeTeam.crest || '') : '',
    away_crest: raw.awayTeam ? (raw.awayTeam.crest || '') : '',
    score_home: played ? (ft.home != null ? ft.home : (ht.home != null ? ht.home : 0)) : null,
    score_away: played ? (ft.away != null ? ft.away : (ht.away != null ? ht.away : 0)) : null,
    venue: raw.venue || '',
    broadcasters: [],
    events: goals,
    lineups: (homeLu && awayLu) ? { home: homeLu, away: awayLu } : null,
    stats: null,
  };
}

function nextDayKey(dayKey) {
  const m = String(dayKey || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return dayKey;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

export async function getMatches(env, dayKey, competitionCodes) {
  const params = new URLSearchParams();
  if (dayKey) {
    // football-data.org v4 treats dateTo as exclusive, so dateFrom=D&dateTo=D returns [].
    params.set('dateFrom', dayKey);
    params.set('dateTo', nextDayKey(dayKey));
  }
  if (competitionCodes) {
    params.set('competitions', competitionCodes);
  }
  const q = params.toString() ? `?${params.toString()}` : '';
  const data = await fdFetch(`/matches${q}`, env, 60);
  const mapped = (data.matches || []).map(mapMatch);
  return dayKey ? mapped.filter((m) => String(m.kick_off_utc || '').slice(0, 10) === dayKey) : mapped;
}

export async function getMatch(env, id) {
  const raw = await fdFetch(`/matches/${encodeURIComponent(id)}`, env, 45);
  return mapMatch(raw);
}

export async function getStandings(env, competitionCode = 'PL') {
  const code = (competitionCode || 'PL').toUpperCase();
  const data = await fdFetch(`/competitions/${encodeURIComponent(code)}/standings`, env, 300);
  const total = (data.standings || []).find((s) => s.type === 'TOTAL') || (data.standings || [])[0];
  const table = (total && total.table) || [];
  return table.map((row) => ({
    league_id: code.toLowerCase(),
    team_id: String(row.team.id),
    team_name: row.team.shortName || row.team.name,
    short: shortCode(row.team),
    crest: row.team.crest || '',
    p: row.playedGames,
    w: row.won,
    d: row.draw,
    l: row.lost,
    gf: row.goalsFor,
    ga: row.goalsAgainst,
    pts: row.points,
  }));
}

export async function getCompetitions(env) {
  try {
    const data = await fdFetch('/competitions', env);
    const live = (data.competitions || [])
      .filter((c) => FREE_CODES.has(c.code))
      .map((c) => ({
        id: c.code.toLowerCase(),
        code: c.code,
        name: c.name,
        area: c.area ? c.area.name : '',
        emblem: c.emblem || '',
      }));
    if (live.length) return live;
  } catch {
    // Fallback to static free-tier catalog when rate-limited.
  }
  return FREE_TIER_COMPETITIONS;
}

export async function getTeams(env, competitionCode = 'PL') {
  const code = (competitionCode || 'PL').toUpperCase();
  const data = await fdFetch(`/competitions/${encodeURIComponent(code)}/teams`, env);
  return (data.teams || []).map((t) => ({
    id: String(t.id),
    name: t.shortName || t.name,
    short: shortCode(t),
    color: '#2563EB',
    coach: t.coach ? t.coach.name : '',
    venue: t.venue || '',
    crest: t.crest || '',
  }));
}

export async function getTeam(env, teamId) {
  const t = await fdFetch(`/teams/${encodeURIComponent(teamId)}`, env);
  return {
    id: String(t.id),
    name: t.name,
    short: shortCode(t),
    color: '#2563EB',
    coach: t.coach ? t.coach.name : '',
    venue: t.venue || '',
    crest: t.crest || '',
    founded: t.founded || null,
    squad: (t.squad || []).map((p, i) => ({
      id: String(p.id),
      n: p.shirtNumber != null ? p.shirtNumber : (i + 1),
      name: p.name,
      pos: p.position || '-',
      nationality: p.nationality || '',
    })),
  };
}

export async function getScorers(env, competitionCode = 'PL', limit = 10) {
  const code = (competitionCode || 'PL').toUpperCase();
  const data = await fdFetch(`/competitions/${encodeURIComponent(code)}/scorers?limit=${Number(limit) || 10}`, env);
  return (data.scorers || []).map((s) => ({
    player: s.player ? s.player.name : '',
    team: s.team ? s.team.name : '',
    goals: s.goals != null ? s.goals : 0,
    assists: s.assists != null ? s.assists : 0,
    playedMatches: s.playedMatches != null ? s.playedMatches : 0,
  }));
}
