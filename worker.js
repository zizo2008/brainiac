const OVERSIZED_PDFS = new Set(['/bioal.pdf', '/chemal.pdf']);
const GITHUB_RAW_BASE = 'https://raw.githubusercontent.com/zizo2008/brainiac/main/public';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (OVERSIZED_PDFS.has(url.pathname)) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Method Not Allowed', { status: 405 });
      }

      const upstreamHeaders = new Headers();
      const range = request.headers.get('Range');
      if (range) upstreamHeaders.set('Range', range);
      const ifRange = request.headers.get('If-Range');
      if (ifRange) upstreamHeaders.set('If-Range', ifRange);

      const upstream = await fetch(`${GITHUB_RAW_BASE}${url.pathname}`, {
        method: request.method,
        headers: upstreamHeaders,
        cf: {
          cacheEverything: true,
          cacheTtl: 86400,
        },
      });

      const headers = new Headers(upstream.headers);
      headers.set('Content-Type', 'application/pdf');
      headers.set('Accept-Ranges', 'bytes');
      headers.set('Cache-Control', 'public, max-age=86400');

      return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers,
      });
    }

    return env.ASSETS.fetch(request);
  },
};
