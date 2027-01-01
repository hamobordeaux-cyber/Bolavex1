import { json, errorJson, handleOptions } from '../_lib/http.js';

// Firestore REST read endpoint for published articles (project: bolavex-dev-722d4).
const FIRESTORE_PROJECT = 'bolavex-dev-722d4';

export async function onRequestOptions() {
  return handleOptions();
}

function parseField(f) {
  if (!f) return null;
  if ('stringValue' in f) return f.stringValue;
  if ('integerValue' in f) return Number(f.integerValue);
  if ('doubleValue' in f) return Number(f.doubleValue);
  if ('booleanValue' in f) return f.booleanValue;
  if ('timestampValue' in f) return f.timestampValue;
  if ('arrayValue' in f) return (f.arrayValue.values || []).map(parseField);
  return null;
}

function normalizeBody(raw) {
  if (Array.isArray(raw)) return raw.map((p) => String(p || '').trim()).filter(Boolean);
  return String(raw || '')
    .split(/\n{2,}|\n/)
    .map((p) => p.trim())
    .filter(Boolean);
}

function mapDoc(doc) {
  const f = doc.fields || {};
  const parts = (doc.name || '').split('/');
  const excerpt = parseField(f.excerpt) || '';
  const lead = parseField(f.lead) || excerpt;
  const imageUrl = parseField(f.image_url) || parseField(f.cover_image) || '';
  const sourceUrls = parseField(f.source_urls) || [];
  let sourceLabel = parseField(f.source) || '';
  if (!sourceLabel && sourceUrls.length) {
    try { sourceLabel = new URL(sourceUrls[0]).hostname.replace(/^www\./, ''); } catch { sourceLabel = 'BolaVex'; }
  }
  return {
    id: parts[parts.length - 1],
    lang: parseField(f.lang) || 'fr',
    topic: parseField(f.topic) || 'news',
    title: parseField(f.title) || '',
    lead,
    excerpt,
    body: normalizeBody(parseField(f.body)),
    cover_image: imageUrl || null,
    image_url: imageUrl || null,
    image_prompt: parseField(f.image_prompt) || '',
    source: sourceLabel || 'BolaVex Editorial',
    source_urls: Array.isArray(sourceUrls) ? sourceUrls : [],
    editor: parseField(f.editor) || 'BolaVex',
    status: parseField(f.status) || 'draft',
    tags: parseField(f.tags) || [],
    published_at: parseField(f.published_at) || doc.updateTime || new Date().toISOString(),
  };
}

export async function onRequestGet({ request }) {
  try {
    const url = new URL(request.url);
    const id = url.searchParams.get('id');
    const lang = url.searchParams.get('lang') === 'en' ? 'en' : 'fr';
    const docsRoot = `https://firestore.googleapis.com/v1/projects/${FIRESTORE_PROJECT}/databases/(default)/documents`;

    if (id) {
      const res = await fetch(`${docsRoot}/articles/${encodeURIComponent(id)}`);
      if (!res.ok) {
        return json({ data: null, updatedAt: new Date().toISOString(), stale: res.status >= 500 }, { maxAge: 60 });
      }
      const payload = await res.json();
      const item = payload && payload.fields ? mapDoc(payload) : null;
      return json(
        { data: item && item.status === 'published' ? item : null, updatedAt: new Date().toISOString(), stale: false },
        { maxAge: 60 }
      );
    }

    const queryRes = await fetch(`${docsRoot}:runQuery`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'articles' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'status' },
              op: 'EQUAL',
              value: { stringValue: 'published' },
            },
          },
          limit: 50,
        },
      }),
    });

    if (!queryRes.ok) {
      const detail = await queryRes.text().catch(() => '');
      console.error('Firestore articles query failed:', queryRes.status, detail.slice(0, 200));
      return json({ data: [], updatedAt: new Date().toISOString(), stale: true }, { maxAge: 30 });
    }

    const rows = await queryRes.json();
    const docs = (Array.isArray(rows) ? rows : [])
      .map((r) => r && r.document)
      .filter(Boolean)
      .map(mapDoc)
      .filter((a) => a.status === 'published' && a.lang === lang)
      .sort((a, b) => new Date(b.published_at).getTime() - new Date(a.published_at).getTime());

    return json({ data: docs, updatedAt: new Date().toISOString(), stale: false }, { maxAge: 60 });
  } catch (err) {
    return errorJson('Failed to fetch articles', 502, err.message);
  }
}
