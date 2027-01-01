import { getMatches } from '../_provider/football-data.js';
import { json, errorJson, handleOptions } from '../_lib/http.js';

export async function onRequestOptions() {
  return handleOptions();
}

export async function onRequestGet({ request, env }) {
  try {
    const url = new URL(request.url);
    const day = url.searchParams.get('day') || '';
    const matches = await getMatches(env, day || undefined);
    // NOTE: football-data.org free tier does not include TV broadcasters;
    // enrich broadcasters from your editorial Firestore/KV mapping when available.
    const data = matches.filter((m) => Array.isArray(m.broadcasters) && m.broadcasters.length > 0);
    return json({ data, updatedAt: new Date().toISOString(), stale: false, note: 'Add official broadcaster mappings in Firestore/KV.' }, { maxAge: 120 });
  } catch (err) {
    return errorJson('Failed to fetch broadcasts', 502, err.message);
  }
}
