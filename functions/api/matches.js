import { getMatches } from '../_provider/football-data.js';
import { json, errorJson, handleOptions } from '../_lib/http.js';

export async function onRequestOptions() {
  return handleOptions();
}

export async function onRequestGet({ request, env }) {
  try {
    const url = new URL(request.url);
    const day = url.searchParams.get('day') || '';
    const competitions = url.searchParams.get('competitions') || '';
    const data = await getMatches(env, day || undefined, competitions || undefined);
    return json({ data, updatedAt: new Date().toISOString(), stale: false }, { maxAge: 30 });
  } catch (err) {
    return errorJson('Failed to fetch matches', 502, err.message);
  }
}
