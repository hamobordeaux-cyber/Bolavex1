import { getStandings } from '../_provider/football-data.js';
import { json, errorJson, handleOptions } from '../_lib/http.js';

export async function onRequestOptions() {
  return handleOptions();
}

export async function onRequestGet({ request, env }) {
  try {
    const url = new URL(request.url);
    const league = url.searchParams.get('league') || 'PL';
    const data = await getStandings(env, league);
    return json({ data, updatedAt: new Date().toISOString(), stale: false }, { maxAge: 120 });
  } catch (err) {
    return errorJson('Failed to fetch standings', 502, err.message);
  }
}
