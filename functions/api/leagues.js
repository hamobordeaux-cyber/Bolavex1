import { getCompetitions } from '../_provider/football-data.js';
import { json, errorJson, handleOptions } from '../_lib/http.js';

export async function onRequestOptions() {
  return handleOptions();
}

export async function onRequestGet({ env }) {
  try {
    const data = await getCompetitions(env);
    return json({ data, updatedAt: new Date().toISOString(), stale: false }, { maxAge: 3600 });
  } catch (err) {
    return errorJson('Failed to fetch leagues', 502, err.message);
  }
}
