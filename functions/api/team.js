import { getTeam } from '../_provider/football-data.js';
import { json, errorJson, handleOptions } from '../_lib/http.js';

export async function onRequestOptions() {
  return handleOptions();
}

export async function onRequestGet({ request, env }) {
  try {
    const url = new URL(request.url);
    const id = url.searchParams.get('id');
    if (!id) return errorJson('Missing query param: id', 400);
    const data = await getTeam(env, id);
    return json({ data, updatedAt: new Date().toISOString(), stale: false }, { maxAge: 3600 });
  } catch (err) {
    return errorJson('Failed to fetch team', 502, err.message);
  }
}
