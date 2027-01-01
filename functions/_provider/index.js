// Dual-provider router for BolaVex sports data.
// Automatically selects API-Football v3 when API_FOOTBALL_KEY is configured
// (unless SPORTS_PROVIDER="football-data"), otherwise stays on football-data.org.
// That lets you switch providers OR upgrade plans later with zero code changes.

import * as apiFootball from './api-football.js';
import * as footballData from './football-data.js';

export function activeProvider(env) {
  const pref = String((env && env.SPORTS_PROVIDER) || '').trim().toLowerCase();
  if (pref === 'football-data') return footballData;
  if (pref === 'api-football') return apiFootball;
  if (env && env.API_FOOTBALL_KEY) return apiFootball;
  return footballData;
}

export const getMatches = (env, ...args) => activeProvider(env).getMatches(env, ...args);
export const getMatch = (env, ...args) => activeProvider(env).getMatch(env, ...args);
export const getStandings = (env, ...args) => activeProvider(env).getStandings(env, ...args);
export const getCompetitions = (env, ...args) => activeProvider(env).getCompetitions(env, ...args);
export const getTeams = (env, ...args) => activeProvider(env).getTeams(env, ...args);
export const getTeam = (env, ...args) => activeProvider(env).getTeam(env, ...args);
export const getScorers = (env, ...args) => activeProvider(env).getScorers(env, ...args);
