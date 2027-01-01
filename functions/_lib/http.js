export function json(data, init = {}) {
  const { status = 200, maxAge = 30, headers = {} } = init;
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': `public, max-age=${maxAge}`,
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type, authorization',
      ...headers,
    },
  });
}

export function errorJson(message, status = 500, detail = null) {
  return json({ error: message, ...(detail ? { detail } : {}) }, { status, maxAge: 0 });
}

export function handleOptions() {
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type, authorization',
    },
  });
}
