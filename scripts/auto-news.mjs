#!/usr/bin/env node
// Automated BolaVex News & Image Publisher (Node 22, zero dependencies).
// Runs via GitHub Actions every 6 hours (or manually via workflow_dispatch):
// 1. Fetches real, fresh football news headlines from public RSS feeds
//    (BBC Sport Football + Sky Sports Football) + top scorers from football-data.org.
// 2. Calls Gemini with Google Search grounding first; if quota (429) prevents
//    Search grounding on a free-tier key, automatically falls back to Gemini
//    grounded strictly in the live RSS headlines + football-data.org stats.
// 3. Attempts cover image generation via Imagen 3 (graceful fallback if no quota).
// 4. Saves both FR & EN articles directly to Firestore (bolavex-dev-722d4/articles).

import fs from 'node:fs';
import path from 'node:path';
import { webcrypto } from 'node:crypto';

const cryptoImpl = globalThis.crypto || webcrypto;
const GEMINI_MODELS = [
  process.env.GEMINI_MODEL || 'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash',
];
const IMAGEN_MODEL = process.env.IMAGEN_MODEL || 'imagen-3.0-generate-002';
const FIRESTORE_PROJECT = process.env.FIRESTORE_PROJECT || 'bolavex-dev-722d4';
const SITE_ORIGIN = (process.env.SITE_ORIGIN || 'https://bolavex1.pages.dev').replace(/\/$/, '');
const DEFAULT_COMPETITIONS = ['PL', 'PD', 'CL', 'FL1', 'SA', 'BL1'];
const FIRESTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';
const RSS_FEEDS = [
  'https://feeds.bbci.co.uk/sport/football/rss.xml',
  'https://www.espn.com/espn/rss/soccer/news',
];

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

function decodeXml(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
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

async function fetchLatestRssItems() {
  const items = [];
  for (const feedUrl of RSS_FEEDS) {
    try {
      const res = await fetch(feedUrl, { headers: { accept: 'application/rss+xml, text/xml, */*' } });
      if (!res.ok) continue;
      const xml = await res.text();
      const blocks = xml.match(/<item[\s\S]*?<\/item>/gi) || [];
      for (const b of blocks.slice(0, 6)) {
        const title = decodeXml((b.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
        const link = decodeXml((b.match(/<link[^>]*>([\s\S]*?)<\/link>/i) || [])[1] || '');
        const desc = decodeXml((b.match(/<description[^>]*>([\s\S]*?)<\/description>/i) || [])[1] || '');
        const img = (b.match(/<media:thumbnail[^>]+url=["']([^"']+)["']/i) || [])[1]
          || (b.match(/<enclosure[^>]+url=["']([^"']+)["']/i) || [])[1]
          || '';
        if (title && link) items.push({ title, link, desc, img });
      }
    } catch { /* ignore individual feed error */ }
  }
  return items;
}

async function callGemini(apiKey, model, prompt, useSearch) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const body = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.35,
      maxOutputTokens: 1400,
      ...(useSearch ? {} : { responseMimeType: 'application/json' }),
    },
    ...(useSearch ? { tools: [{ google_search: {} }] } : {}),
  };
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(`Gemini ${model} (${useSearch ? 'search' : 'standard'}) HTTP ${res.status}: ${errText.slice(0, 220)}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function buildPrompt(lang, context, rssItems) {
  const newsBlock = rssItems.length
    ? rssItems.slice(0, 8).map((it, i) => `${i + 1}. ${it.title}\n   Summary: ${it.desc}\n   URL: ${it.link}`).join('\n')
    : '';

  if (lang === 'en') {
    return [
      'You are a senior football journalist for BolaVex.',
      newsBlock
        ? 'Pick ONE compelling, verified football story from the latest headlines below (prefer club/player news over simple match scores) and write an original, professional editorial article in English.'
        : 'Use Google Search to find ONE fresh, verified football news story about a major club or star player (NOT a match report) and write an original editorial article in English.',
      'Strict rule: rely ONLY on verified facts provided/found. Never invent quotes, fees, or unverified rumors.',
      'Split "body" into 3-4 clean paragraphs separated by blank lines (\\n\\n).',
      'Return JSON ONLY with keys: "title", "lead", "body", "tags", "topic" ("player"|"team"|"news"), "image_prompt", "source_urls".',
      newsBlock ? `\nLatest verified headlines:\n${newsBlock}` : '',
      context ? `\nOptional stats context:\n${context}` : '',
    ].join('\n');
  }
  return [
    'Tu es un journaliste football senior pour BolaVex.',
    newsBlock
      ? 'Choisis UNE actualité football récente et vérifiée parmi les titres ci-dessous (privilégie les dossiers clubs/joueurs plutôt qu’un simple score) et rédige un article éditorial original et professionnel en français.'
      : 'Utilise la recherche Google pour trouver UNE actualité football récente et vérifiée sur un grand club ou joueur vedette (PAS un résumé de match) et rédige un article éditorial original en français.',
    'Règle stricte : appuie-toi UNIQUEMENT sur les faits vérifiés. N’invente jamais de citations, montants ou rumeurs non vérifiées.',
    'Découpe "body" en 3 à 4 paragraphes clairs séparés par une ligne vide (\\n\\n).',
    'Retourne UNIQUEMENT un JSON valide avec les clés : "title", "lead", "body", "tags", "topic" ("player"|"team"|"news"), "image_prompt", "source_urls".',
    newsBlock ? `\nDernières actualités vérifiées :\n${newsBlock}` : '',
    context ? `\nContexte stats optionnel :\n${context}` : '',
  ].join('\n');
}

async function generateGroundedArticle(apiKey, lang, context, rssItems) {
  const promptWithSearch = buildPrompt(lang, context, []);
  const promptWithRss = buildPrompt(lang, context, rssItems);

  let payload = null;
  let lastError = null;

  // 1) Try grounded Google Search with primary model first.
  try {
    payload = await callGemini(apiKey, GEMINI_MODELS[0], promptWithSearch, true);
    console.log(`Generated ${lang} via ${GEMINI_MODELS[0]} + google_search`);
  } catch (err) {
    lastError = err;
    console.warn(`Search grounding unavailable (${err.status || 'err'}), falling back to live RSS headlines...`);
  }

  // 2) Fallback: Gemini models grounded in live verified RSS headlines (works on free tier).
  if (!payload) {
    for (const model of GEMINI_MODELS) {
      try {
        payload = await callGemini(apiKey, model, promptWithRss, false);
        console.log(`Generated ${lang} via ${model} + live RSS`);
        break;
      } catch (err) {
        lastError = err;
        console.warn(`Model ${model} failed: ${err.message}`);
      }
    }
  }

  if (!payload) throw lastError || new Error(`All Gemini models failed for ${lang}`);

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
  const fallbackUrls = rssItems.slice(0, 2).map((i) => i.link).filter(Boolean);
  const sourceUrls = Array.isArray(parsed.source_urls) && parsed.source_urls.length
    ? parsed.source_urls.map(String)
    : (groundedUrls.length ? groundedUrls.slice(0, 4) : fallbackUrls);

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

async function generateCoverImage(apiKey, imagePrompt, fileSlug, rssItems) {
  if (imagePrompt) {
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
      if (res.ok) {
        const data = await res.json();
        const b64 = data?.predictions?.[0]?.bytesBase64Encoded;
        if (b64) {
          const outDir = path.join(process.cwd(), 'dist', 'images', 'news');
          fs.mkdirSync(outDir, { recursive: true });
          const fileName = `${fileSlug}.png`;
          fs.writeFileSync(path.join(outDir, fileName), Buffer.from(b64, 'base64'));
          console.log(`Generated cover image: dist/images/news/${fileName}`);
          return `${SITE_ORIGIN}/images/news/${fileName}`;
        }
      } else {
        console.warn(`Imagen skipped (${res.status}), checking RSS editorial image...`);
      }
    } catch (err) {
      console.warn('Image generation skipped:', err.message);
    }
  }
  const rssImg = (rssItems || []).find((i) => i.img && /^https:\/\//.test(i.img));
  return rssImg ? rssImg.img : '';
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
  const [context, rssItems] = await Promise.all([fetchTopContext(), fetchLatestRssItems()]);
  console.log(`Fetched ${rssItems.length} live RSS headlines`);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');

  let sharedImageUrl = '';
  for (const lang of ['fr', 'en']) {
    const article = await generateGroundedArticle(apiKey, lang, context, rssItems);
    if (!sharedImageUrl) {
      sharedImageUrl = await generateCoverImage(apiKey, article.image_prompt, `${stamp}-${slugify(article.title)}`, rssItems);
    }
    article.image_url = sharedImageUrl;
    await saveArticleToFirestore(accessToken, article);
  }
}

main().catch((err) => {
  console.error('auto-news failed:', err);
  process.exit(1);
});
