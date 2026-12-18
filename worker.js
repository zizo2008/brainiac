const CHUNK_SIZE = 20 * 1024 * 1024; // 20 MiB

const SPLIT_PDFS = {
  '/bioal.pdf': { size: 94578692, parts: 5 },
  '/chemal.pdf': { size: 26492550, parts: 2 },
};

function parseRange(rangeHeader, totalSize) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec((rangeHeader || '').trim());
  if (!match) return null;
  let start = match[1] === '' ? null : Number(match[1]);
  let end = match[2] === '' ? null : Number(match[2]);

  if (start === null && end === null) return null;
  if (start === null) {
    // Suffix byte range: last `end` bytes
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

async function fetchPartSlice(env, origin, pathname, partIndex, localStart, localEnd) {
  const partUrl = `${origin}${pathname}.part${partIndex}`;
  const res = await env.ASSETS.fetch(
    new Request(partUrl, {
      headers: { Range: `bytes=${localStart}-${localEnd}` },
    })
  );
  if (res.status === 206) {
    return res.arrayBuffer();
  }
  if (!res.ok) {
    throw new Error(`Asset ${partUrl} returned ${res.status}`);
  }
  const full = await res.arrayBuffer();
  return full.slice(localStart, localEnd + 1);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const meta = SPLIT_PDFS[url.pathname];

    if (!meta) {
      return env.ASSETS.fetch(request);
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    const baseHeaders = new Headers({
      'Content-Type': 'application/pdf',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=86400',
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

        const startPart = Math.floor(start / CHUNK_SIZE);
        const endPart = Math.floor(end / CHUNK_SIZE);

        // Fast path: range fits inside a single 20 MiB part
        if (startPart === endPart) {
          const partOffset = startPart * CHUNK_SIZE;
          const localStart = start - partOffset;
          const localEnd = end - partOffset;
          const partUrl = `${url.origin}${url.pathname}.part${startPart}`;
          const assetRes = await env.ASSETS.fetch(
            new Request(partUrl, {
              headers: { Range: `bytes=${localStart}-${localEnd}` },
            })
          );
          if (assetRes.status === 206) {
            return new Response(assetRes.body, { status: 206, headers: baseHeaders });
          }
          const full = await assetRes.arrayBuffer();
          return new Response(full.slice(localStart, localEnd + 1), {
            status: 206,
            headers: baseHeaders,
          });
        }

        // Cross-boundary range: assemble slices across consecutive parts
        const out = new Uint8Array(length);
        let writeOffset = 0;
        for (let p = startPart; p <= endPart; p++) {
          const partStart = p * CHUNK_SIZE;
          const partEnd = Math.min(meta.size - 1, (p + 1) * CHUNK_SIZE - 1);
          const localStart = Math.max(0, start - partStart);
          const localEnd = Math.min(partEnd - partStart, end - partStart);
          const sliceBuf = await fetchPartSlice(env, url.origin, url.pathname, p, localStart, localEnd);
          const bytes = new Uint8Array(sliceBuf);
          out.set(bytes, writeOffset);
          writeOffset += bytes.byteLength;
        }
        return new Response(out, { status: 206, headers: baseHeaders });
      }
    }

    baseHeaders.set('Content-Length', String(meta.size));
    if (request.method === 'HEAD') {
      return new Response(null, { status: 200, headers: baseHeaders });
    }

    // Full GET without Range: stream parts sequentially
    const stream = new ReadableStream({
      async start(controller) {
        try {
          for (let p = 0; p < meta.parts; p++) {
            const partRes = await env.ASSETS.fetch(`${url.origin}${url.pathname}.part${p}`);
            if (!partRes.ok || !partRes.body) {
              throw new Error(`Failed reading part ${p}`);
            }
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
