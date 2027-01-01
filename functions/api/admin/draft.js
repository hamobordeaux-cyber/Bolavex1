import { json, errorJson, handleOptions } from '../../_lib/http.js';

const GEMINI_MODEL = 'gemini-2.5-flash';
const FIRESTORE_PROJECT = 'bolavex-dev-722d4';

const ALLOWED_TOPICS = {
  player: {
    fr: 'portrait et analyse exclusive d’un joueur (parcours, rôle tactique, forme actuelle, impact)',
    en: 'exclusive player spotlight and analysis (background, tactical role, current form, impact)',
  },
  team: {
    fr: 'dossier exclusif sur un club/équipe (identité de jeu, entraîneur, dynamique d’effectif, ambitions)',
    en: 'exclusive club/team feature (playing identity, coach, squad dynamics, ambitions)',
  },
  news: {
    fr: 'brève d’actualité exclusive autour d’un club, d’un entraîneur ou d’un joueur (hors résumé de match)',
    en: 'exclusive editorial news brief about a club, coach, or player (not a match report)',
  },
};

export async function onRequestOptions() {
  return handleOptions();
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function isAuthorized(request, env) {
  if (!env || !env.ADMIN_API_SECRET) return { ok: false, status: 503, message: 'ADMIN_API_SECRET is not configured' };
  const auth = request.headers.get('authorization') || '';
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match || !timingSafeEqual(match[1].trim(), String(env.ADMIN_API_SECRET).trim())) {
    return { ok: false, status: 401, message: 'Unauthorized' };
  }
  return { ok: true };
}

function buildPrompt({ topic, subjectName, facts, lang }) {
  const mode = ALLOWED_TOPICS[topic] || ALLOWED_TOPICS.news;
  if (lang === 'en') {
    return [
      `You are a senior football journalist writing for BolaVex.`,
      `Write an original, engaging ${mode.en} focused on: "${subjectName}".`,
      `Do NOT write a match report.`,
      `Strict accuracy rule: use ONLY the verified facts below. Never invent stats, quotes, fees, injuries, or transfer rumors.`,
      `Return valid JSON ONLY with keys: "title", "excerpt", "body", "tags" (array of 2-3 short tags).`,
      ``,
      `Verified facts:`,
      facts || `Topic subject: ${subjectName}. Focus on tactical/editorial perspective without inventing specific numbers.`,
    ].join('\n');
  }
  return [
    `Tu es un journaliste football senior pour BolaVex.`,
    `Rédige un article original et captivant de type ${mode.fr}, centré sur : "${subjectName}".`,
    `Ne rédige PAS de résumé de match.`,
    `Règle stricte : utilise UNIQUEMENT les faits vérifiés ci-dessous. N'invente jamais de statistiques, citations, montants, blessures ou rumeurs.`,
    `Retourne UNIQUEMENT un JSON valide avec les clés : "title", "excerpt", "body", "tags" (tableau de 2-3 tags courts).`,
    ``,
    `Faits vérifiés :`,
    facts || `Sujet : ${subjectName}. Adopte un angle éditorial et tactique sans inventer de chiffres précis.`,
  ].join('\n');
}

function parseJsonBlock(text) {
  const cleaned = (text || '').trim().replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```$/i, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

export async function onRequestPost({ request, env }) {
  const authCheck = isAuthorized(request, env);
  if (!authCheck.ok) {
    return errorJson(authCheck.message, authCheck.status);
  }
  if (!env || !env.GEMINI_API_KEY) {
    return errorJson('GEMINI_API_KEY is missing in server secrets', 500);
  }
  try {
    const body = await request.json();
    const topic = ALLOWED_TOPICS[body?.topic] ? body.topic : 'player';
    const lang = body?.lang === 'en' ? 'en' : 'fr';
    const subjectName = String(body?.subjectName || '').trim();
    const facts = String(body?.facts || '').trim();
    const saveToFirestore = Boolean(body?.saveToFirestore);
    const publish = Boolean(body?.publish);

    if (!subjectName) {
      return errorJson('subjectName is required (player or team name)', 400);
    }

    const prompt = buildPrompt({ topic, subjectName, facts, lang });
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.35,
          maxOutputTokens: 900,
          responseMimeType: 'application/json',
        },
      }),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return errorJson('Gemini API error', 502, text.slice(0, 200));
    }

    const payload = await res.json();
    const rawText = payload?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const parsed = parseJsonBlock(rawText) || {
      title: subjectName,
      excerpt: rawText.slice(0, 140),
      body: rawText,
      tags: [topic],
    };

    const article = {
      topic,
      lang,
      subject: subjectName,
      title: String(parsed.title || subjectName),
      excerpt: String(parsed.excerpt || ''),
      body: String(parsed.body || ''),
      tags: Array.isArray(parsed.tags) ? parsed.tags.slice(0, 4).map(String) : [topic],
      status: publish ? 'published' : 'review',
      model: GEMINI_MODEL,
      published_at: new Date().toISOString(),
    };

    let saved = false;
    let saveError = null;
    if (saveToFirestore && env.FIRESTORE_ADMIN_TOKEN) {
      const fsUrl = `https://firestore.googleapis.com/v1/projects/${FIRESTORE_PROJECT}/databases/(default)/documents/articles`;
      const fsRes = await fetch(fsUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${env.FIRESTORE_ADMIN_TOKEN}`,
        },
        body: JSON.stringify({
          fields: {
            topic: { stringValue: article.topic },
            lang: { stringValue: article.lang },
            subject: { stringValue: article.subject },
            title: { stringValue: article.title },
            excerpt: { stringValue: article.excerpt },
            body: { stringValue: article.body },
            status: { stringValue: article.status },
            published_at: { stringValue: article.published_at },
            tags: { arrayValue: { values: article.tags.map((tg) => ({ stringValue: tg })) } },
          },
        }),
      });
      saved = fsRes.ok;
      if (!fsRes.ok) {
        saveError = `Firestore HTTP ${fsRes.status}`;
      }
    }

    return json({ article, saved, ...(saveError ? { saveError } : {}), reviewRequired: !publish }, { maxAge: 0 });
  } catch (err) {
    return errorJson('Draft generation failed', 500, err.message);
  }
}
