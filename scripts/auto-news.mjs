#!/usr/bin/env node
// Automated BolaVex News & Image Publisher (Node 22, zero dependencies).
// Runs via GitHub Actions every 6 hours (or manually via workflow_dispatch):
// 1. Queries football-data.org free tier for top scorers context.
// 2. Calls Gemini (gemini-2.5-flash) with Google Search grounding to find
//    ONE fresh, verified football story (club/player focus, NOT match reports)
//    and writes professional articles in FR & EN.
// 3. Attempts to generate an editorial cover image via Imagen 3 and saves it
//    under dist/images/news/<id>.png (served free on Cloudflare Pages CDN).
//    Falls back gracefully to the branded BolaVex gradient if quota is unavailable.
// 4. Saves both articles directly to Firestore (bolavex-dev-722d4/articles).

import fs from 'node:fs';
import path from 'node:path';
import { webcrypto } from 'node:crypto';

const cryptoImpl = globalThis.crypto || webcrypto;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const IMAGEN_MODEL = process.env.IMAGEN_MODEL || 'imagen-3.0-generate-002';
const FIRESTORE_PROJECT = process.env.FIRESTORE_PROJECT || 'bolavex-dev-722d4';
const SITE_ORIGIN = (process.env.SITE_ORIGIN || 'https://bolavex1.pages.dev').replace(/\/$/, '');
const DEFAULT_COMPETITIONS = ['PL', 'PD', 'CL', 'FL1', 'SA', 'BL1'];
const FIRESTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';

function parseJsonBlock(text) {
  const cleaned = String(text || '')
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

function slugify(input) {
  return String(input || 'news')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'news';
}

function base64UrlEncode(input) {
  const bytes = input instanceof Uint8Array ? input : new TextEncoder().encode(input);
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToArrayBuffer(pem) {
  const b64 = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');
  const buf = Buffer.from(b64, 'base64');
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

async function getFirestoreAccessToken() {
  const rawSa = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!rawSa) throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON secret is missing');
  const sa = JSON.parse(rawSa);
  if (!sa.client_email || !sa.private_key) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON missing client_email or private_key');
  }

  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64UrlEncode(JSON.stringify({
    iss: sa.client_email,
    scope: FIRESTORE_SCOPE,
    aud: sa.token_uri || 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  }));
  const unsigned = `${header}.${claim}`;

  const key = await cryptoImpl.subtle.importKey(
    'pkcs8',
    pemToArrayBuffer(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await cryptoImpl.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(unsigned)
  );
  const jwt = `${unsigned}.${base64UrlEncode(new Uint8Array(sig))}`;

  const tokenRes = await fetch(sa.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${encodeURIComponent(jwt)}`,
  });
  if (!tokenRes.ok) {
    const errText = await tokenRes.text().catch(() => '');
    throw new Error(`OAuth token exchange failed (${tokenRes.status}): ${errText.slice(0, 200)}`);
  }
  const tokenJson = await tokenRes.json();
  if (!tokenJson.access_token) throw new Error('OAuth token response missing access_token');
  return tokenJson.access_token;
}

async function fetchTopContext() {
  const token = process.env.FOOTBALL_DATA_TOKEN;
  if (!token) return '';
  const code = DEFAULT_COMPETITIONS[Math.floor(Date.now() / (6 * 3600 * 1000)) % DEFAULT_COMPETITIONS.length];
  try {
    const res = await fetch(`https://api.football-data.org/v4/competitions/${code}/scorers?limit=5`, {
      headers: { 'X-Auth-Token': token, accept: 'application/json' },
    });
    if (!res.ok) return '';
    const data = await res.json();
    const lines = (data.scorers || []).map((s) => `${s.player?.name} (${s.team?.name}): ${s.goals ?? 0} goals`);
    return `Competition ${code} top scorers:\n${lines.join('\n')}`;
  } catch {
    return '';
  }
}

async function generateGroundedArticle(apiKey, lang, context) {
  const prompt = lang === 'en'
    ? [
        'Use Google Search to find ONE fresh, verified football news story or trending topic about a major European/world club or star player (NOT a match report).',
        'Write a professional, engaging exclusive editorial article in English grounded strictly in verified search results.',
        'Break "body" into 3-4 clean paragraphs separated by blank lines (\\n\\n).',
        'Include a descriptive "image_prompt" (safe editorial sports illustration, stadium atmosphere, no copyrighted logos/watermarks/real faces) and "source_urls" array.',
        'Return JSON ONLY with keys: "title", "lead", "body", "tags", "topic" ("player"|"team"|"news"), "image_prompt", "source_urls".',
        context ? `\nOptional stats context:\n${context}` : '',
      ].join('\n')
    : [
        'Utilise la recherche Google pour trouver UNE actualité football récente et vérifiée sur un grand club européen/mondial ou un joueur vedette (PAS un résumé de match).',
        'Rédige un article éditorial exclusif et professionnel en français strictement basé sur les résultats vérifiés.',
        'Découpe "body" en 3 à 4 paragraphes clairs séparés par une ligne vide (\\n\\n).',
        'Inclus un champ "image_prompt" en anglais (illustration éditoriale sportive, ambiance stade, sans logos protégés ni filigranes ni visages réels) et "source_urls".',
        'Retourne UNIQUEMENT un JSON valide avec les clés : "title", "lead", "body", "tags", "topic" ("player"|"team"|"news"), "image_prompt", "source_urls".',
        context ? `\nContexte stats optionnel :\n${context}` : '',
      ].join('\n');

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      tools: [{ google_search: {} }],
      generationConfig: {
        temperature: 0.35,
        maxOutputTokens: 1400,
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gemini error ${res.status}: ${errText.slice(0, 240)}`);
  }

  const payload = await res.json();
  const raw = payload?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const groundingChunks = payload?.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
  const groundedUrls = groundingChunks.map((c) => c?.web?.uri).filter(Boolean);
  const parsed = parseJsonBlock(raw);
  if (!parsed || !parsed.title || !parsed.body) {
    throw new Error(`Gemini returned invalid JSON for ${lang}: ${raw.slice(0, 200)}`);
  }

  const paragraphs = Array.isArray(parsed.body)
    ? parsed.body.map((p) => String(p || '').trim()).filter(Boolean)
    : String(parsed.body).split(/\n{2,}|\n/).map((p) => p.trim()).filter(Boolean);

  const lead = String(parsed.lead || parsed.excerpt || paragraphs[0] || '').trim();
  const sourceUrls = Array.isArray(parsed.source_urls) && parsed.source_urls.length
    ? parsed.source_urls.map(String)
    : groundedUrls.slice(0, 4);

  return {
    lang,
    topic: ['player', 'team', 'news'].includes(parsed.topic) ? parsed.topic : 'news',
    title: String(parsed.title).trim(),
    lead,
    excerpt: lead,
    body: paragraphs,
    tags: Array.isArray(parsed.tags) ? parsed.tags.slice(0, 4).map(String) : ['Exclusive'],
    image_prompt: String(parsed.image_prompt || '').trim(),
    source_urls: sourceUrls,
    editor: 'BolaVex AI Editorial',
    status: 'published',
    published_at: new Date().toISOString(),
  };
}

async function generateCoverImage(apiKey, imagePrompt, fileSlug) {
  if (!imagePrompt) return '';
  try {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${IMAGEN_MODEL}:predict?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        instances: [{ prompt: `${imagePrompt}, modern editorial sports magazine cover art, dramatic stadium lighting, no text, no watermark` }],
        parameters: { sampleCount: 1, aspectRatio: '16:9' },
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn(`Imagen skipped (${res.status}): ${errText.slice(0, 160)}`);
      return '';
    }
    const data = await res.json();
    const b64 = data?.predictions?.[0]?.bytesBase64Encoded;
    if (!b64) return '';

    const outDir = path.join(process.cwd(), 'dist', 'images', 'news');
    fs.mkdirSync(outDir, { recursive: true });
    const fileName = `${fileSlug}.png`;
    fs.writeFileSync(path.join(outDir, fileName), Buffer.from(b64, 'base64'));
    console.log(`Generated cover image: dist/images/news/${fileName}`);
    return `${SITE_ORIGIN}/images/news/${fileName}`;
  } catch (err) {
    console.warn('Image generation skipped:', err.message);
    return '';
  }
}

async function saveArticleToFirestore(accessToken, article) {
  const fsUrl = `https://firestore.googleapis.com/v1/projects/${FIRESTORE_PROJECT}/databases/(default)/documents/articles`;
  const res = await fetch(fsUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      fields: {
        lang: { stringValue: article.lang },
        topic: { stringValue: article.topic },
        title: { stringValue: article.title },
        lead: { stringValue: article.lead },
        excerpt: { stringValue: article.excerpt },
        body: { arrayValue: { values: article.body.map((p) => ({ stringValue: p })) } },
        image_url: { stringValue: article.image_url || '' },
        image_prompt: { stringValue: article.image_prompt || '' },
        editor: { stringValue: article.editor },
        status: { stringValue: article.status },
        published_at: { stringValue: article.published_at },
        tags: { arrayValue: { values: article.tags.map((t) => ({ stringValue: t })) } },
        source_urls: { arrayValue: { values: article.source_urls.map((u) => ({ stringValue: u })) } },
      },
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Firestore save failed (${res.status}): ${errText.slice(0, 240)}`);
  }
  const created = await res.json();
  console.log(`Saved ${article.lang} article:`, created.name);
}

async function main() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY secret is missing');

  const accessToken = await getFirestoreAccessToken();
  const context = await fetchTopContext();
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');

  let sharedImageUrl = '';
  for (const lang of ['fr', 'en']) {
    const article = await generateGroundedArticle(apiKey, lang, context);
    if (!sharedImageUrl) {
      sharedImageUrl = await generateCoverImage(apiKey, article.image_prompt, `${stamp}-${slugify(article.title)}`);
    }
    article.image_url = sharedImageUrl;
    await saveArticleToFirestore(accessToken, article);
  }
}

main().catch((err) => {
  console.error('auto-news failed:', err);
  process.exit(1);
});
