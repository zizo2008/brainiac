const CHUNK_SIZE = 20 * 1024 * 1024; // 20 MiB for split PDFs

// Exact byte sizes of all 13 exam PDFs
const PDF_CATALOG = {
  '/bioal.pdf': { size: 94578692, parts: 5 },
  '/chemal.pdf': { size: 26492550, parts: 2 },
  '/phyal.pdf': { size: 24976284, parts: 0 },
  '/accal.pdf': { size: 24300337, parts: 0 },
  '/bio.pdf': { size: 21628305, parts: 0 },
  '/econal.pdf': { size: 19762519, parts: 0 },
  '/biocr.pdf': { size: 15475811, parts: 0 },
  '/chem.pdf': { size: 11381229, parts: 0 },
  '/phy.pdf': { size: 10710383, parts: 0 },
  '/accol.pdf': { size: 10619120, parts: 0 },
  '/econ.pdf': { size: 9768923, parts: 0 },
  '/chemcr.pdf': { size: 9021800, parts: 0 },
  '/phycr.pdf': { size: 8708059, parts: 0 },
};

// Isolate-level in-RAM LRU (2 backing buffers max, ~20-45 MiB inside 128 MiB limit)
// Eliminates repeated env.ASSETS reads across consecutive PDF.js range requests
const MAX_HOT_BUFFERS = 2;
const hotBufferLru = new Map();

async function getAssetBuffer(env, assetUrl) {
  const hit = hotBufferLru.get(assetUrl);
  if (hit) {
    hotBufferLru.delete(assetUrl);
    hotBufferLru.set(assetUrl, hit);
    return hit;
  }
  const res = await env.ASSETS.fetch(assetUrl);
  if (!res.ok) {
    throw new Error(`Asset ${assetUrl} returned ${res.status}`);
  }
  const buf = await res.arrayBuffer();
  if (hotBufferLru.size >= MAX_HOT_BUFFERS) {
    const oldest = hotBufferLru.keys().next().value;
    if (oldest) hotBufferLru.delete(oldest);
  }
  hotBufferLru.set(assetUrl, buf);
  return buf;
}

function parseRange(rangeHeader, totalSize) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec((rangeHeader || '').trim());
  if (!match) return null;
  let start = match[1] === '' ? null : Number(match[1]);
  let end = match[2] === '' ? null : Number(match[2]);

  if (start === null && end === null) return null;
  if (start === null) {
    start = Math.max(0, totalSize - end);
    end = totalSize - 1;
  } else if (end === null || end >= totalSize) {
    end = totalSize - 1;
  }

  if (start < 0 || start > end || start >= totalSize) {
    return { invalid: true };
  }
  return { start, end, invalid: false };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const meta = PDF_CATALOG[url.pathname];

    if (!meta) {
      return env.ASSETS.fetch(request);
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    const baseHeaders = new Headers({
      'Content-Type': 'application/pdf',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=604800, immutable',
    });

    const rangeHeader = request.headers.get('Range');
    if (rangeHeader) {
      const parsed = parseRange(rangeHeader, meta.size);
      if (parsed && parsed.invalid) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${meta.size}` },
        });
      }

      if (parsed) {
        const { start, end } = parsed;
        const length = end - start + 1;
        baseHeaders.set('Content-Range', `bytes ${start}-${end}/${meta.size}`);
        baseHeaders.set('Content-Length', String(length));

        if (request.method === 'HEAD') {
          return new Response(null, { status: 206, headers: baseHeaders });
        }

        // Check Cloudflare Edge Cache first (fast path even on cold isolate)
        const edgeCache = caches.default;
        const sliceCacheKey = new Request(
          `${url.origin}/__pdf_slice_v2${url.pathname}?r=${start}-${end}`,
          { method: 'GET' }
        );
        const edgeHit = await edgeCache.match(sliceCacheKey);
        if (edgeHit) {
          return new Response(edgeHit.body, { status: 206, headers: baseHeaders });
        }

        let bodyBytes;
        if (meta.parts === 0) {
          // Single-file PDF in env.ASSETS
          const full = await getAssetBuffer(env, `${url.origin}${url.pathname}`);
          bodyBytes = full.slice(start, end + 1);
        } else {
          const startPart = Math.floor(start / CHUNK_SIZE);
          const endPart = Math.floor(end / CHUNK_SIZE);
          if (startPart === endPart) {
            const partOffset = startPart * CHUNK_SIZE;
            const partBuf = await getAssetBuffer(
              env,
              `${url.origin}${url.pathname}.part${startPart}`
            );
            bodyBytes = partBuf.slice(start - partOffset, end - partOffset + 1);
          } else {
            const out = new Uint8Array(length);
            let writeOffset = 0;
            for (let p = startPart; p <= endPart; p++) {
              const partStart = p * CHUNK_SIZE;
              const partEnd = Math.min(meta.size - 1, (p + 1) * CHUNK_SIZE - 1);
              const localStart = Math.max(0, start - partStart);
              const localEnd = Math.min(partEnd - partStart, end - partStart);
              const partBuf = await getAssetBuffer(
                env,
                `${url.origin}${url.pathname}.part${p}`
              );
              const slice = new Uint8Array(partBuf, localStart, localEnd - localStart + 1);
              out.set(slice, writeOffset);
              writeOffset += slice.byteLength;
            }
            bodyBytes = out.buffer;
          }
        }

        // Store slice in Cloudflare Edge Cache (up to 4 MiB slices)
        if (length <= 4 * 1024 * 1024 && ctx && typeof ctx.waitUntil === 'function') {
          const cacheHeaders = new Headers({
            'Content-Type': 'application/octet-stream',
            'Cache-Control': 'public, max-age=604800, immutable',
          });
          ctx.waitUntil(
            edgeCache.put(sliceCacheKey, new Response(bodyBytes.slice(0), { status: 200, headers: cacheHeaders }))
          );
        }

        return new Response(bodyBytes, { status: 206, headers: baseHeaders });
      }
    }

    // Zero-cost HEAD response without reading any 20MB asset
    baseHeaders.set('Content-Length', String(meta.size));
    if (request.method === 'HEAD') {
      return new Response(null, { status: 200, headers: baseHeaders });
    }

    if (meta.parts === 0) {
      return env.ASSETS.fetch(request);
    }

    const stream = new ReadableStream({
      async start(controller) {
        try {
          for (let p = 0; p < meta.parts; p++) {
            const partRes = await env.ASSETS.fetch(`${url.origin}${url.pathname}.part${p}`);
            if (!partRes.ok || !partRes.body) throw new Error(`Failed reading part ${p}`);
            const reader = partRes.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              controller.enqueue(value);
            }
          }
          controller.close();
        } catch (err) {
          controller.error(err);
        }
      },
    });

    return new Response(stream, { status: 200, headers: baseHeaders });
  },
};
