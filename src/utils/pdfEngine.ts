import type * as pdfjsLib from 'pdfjs-dist';
import { getPdfJs } from './pdfjs';
import { getCacheData, setCache, getCachedBlob, setCachedBlob } from './indexedDB';
import type { Level, Question } from '../types';

export interface SubjectDataset {
  validQuestions: Question[];
  markSchemes: Record<number, Record<number, string>>;
  examCodes: Record<number, string>;
  extractedQuestions: Question[];
}

// Coordinates in /data/*.json were generated at scale = 2.0
const JSON_COORD_SCALE = 2.0;

function getRenderScale(): number {
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1.5 : 1.75;
  return Math.min(2.0, Math.max(1.5, dpr));
}

export function getSubjectPrefix(subj: string, lvl?: Level | string): string {
  const s = (subj || '').toLowerCase();
  const l = lvl || 'extended';
  if (s === 'economics') return l === 'a_level' ? 'econal' : 'econ';
  if (s === 'accounting') return l === 'a_level' ? 'accal' : 'accol';
  if (s === 'chemistry') {
    if (l === 'a_level') return 'chemal';
    if (l === 'core') return 'chemcr';
    return 'chem';
  }
  const base = s.slice(0, 3);
  if (l === 'core') return `${base}cr`;
  if (l === 'a_level') return `${base}al`;
  return base;
}

export function getQuestionCacheKey(
  subj: string,
  lvl: Level | string | undefined,
  examIndex: number,
  qNumber: number
): string {
  return `${getSubjectPrefix(subj, lvl)}:${examIndex}_${qNumber}`;
}

/** Pre-spawns the PDF.js Web Worker during browser idle time so first click skips worker init latency */
export function warmPdfWorker(): void {
  const run = () => {
    getPdfJs().catch(() => {});
  };
  if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
    (window as any).requestIdleCallback(run, { timeout: 800 });
  } else {
    setTimeout(run, 120);
  }
}

// --- Metadata Loader (Deduplicated + Memory + IndexedDB v2) ---
const METADATA_CACHE_VERSION = 'v2';
const metadataMemCache = new Map<string, SubjectDataset>();
const metadataInFlight = new Map<string, Promise<SubjectDataset>>();

export async function loadSubjectMetadata(
  subj: string,
  lvl?: Level | string
): Promise<SubjectDataset> {
  const prefix = getSubjectPrefix(subj, lvl);
  const mem = metadataMemCache.get(prefix);
  if (mem) return mem;

  const existing = metadataInFlight.get(prefix);
  if (existing) return existing;

  const promise = (async (): Promise<SubjectDataset> => {
    const idbKey = `parsed_${METADATA_CACHE_VERSION}_${prefix}`;
    try {
      const cached = await getCacheData(idbKey);
      if (cached && Array.isArray(cached.validQuestions) && cached.validQuestions.length > 0) {
        const dataset: SubjectDataset = {
          validQuestions: cached.validQuestions,
          markSchemes: cached.markSchemes || {},
          examCodes: cached.examCodes || {},
          extractedQuestions: cached.extractedQuestions || [],
        };
        metadataMemCache.set(prefix, dataset);
        return dataset;
      }
    } catch {
      // Fall through to network fetch
    }

    const res = await fetch(`/data/${prefix}.json`);
    if (!res.ok) {
      throw new Error(`Failed to fetch /data/${prefix}.json (${res.status})`);
    }
    const raw = await res.json();
    const dataset: SubjectDataset = {
      validQuestions: raw.validQuestions || [],
      markSchemes: raw.markSchemes || {},
      examCodes: raw.examCodes || {},
      extractedQuestions: raw.extractedQuestions || [],
    };
    metadataMemCache.set(prefix, dataset);

    setCache(idbKey, dataset).catch(() => {});
    return dataset;
  })();

  metadataInFlight.set(prefix, promise);
  try {
    return await promise;
  } finally {
    metadataInFlight.delete(prefix);
  }
}

export function getCachedSubjectMetadata(
  subj: string,
  lvl?: Level | string
): SubjectDataset | undefined {
  return metadataMemCache.get(getSubjectPrefix(subj, lvl));
}

// --- PDF Document Pool (256 KB HTTP Range streaming, LRU capped) ---
const MAX_OPEN_PDFS = 5;
const pdfDocLru = new Map<string, pdfjsLib.PDFDocumentProxy>();
const pdfDocInFlight = new Map<string, Promise<pdfjsLib.PDFDocumentProxy>>();

function touchLru<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
}

export async function getPdfDocument(prefix: string): Promise<pdfjsLib.PDFDocumentProxy> {
  const cached = pdfDocLru.get(prefix);
  if (cached) {
    touchLru(pdfDocLru, prefix, cached);
    return cached;
  }

  const inflight = pdfDocInFlight.get(prefix);
  if (inflight) return inflight;

  const promise = (async () => {
    const pdfjs = await getPdfJs();
    const loadingTask = pdfjs.getDocument({
      url: `/${prefix}.pdf`,
      disableAutoFetch: true,
      disableStream: true,
      // 256 KB range chunks fetch trailer + xref + page catalog in 2x fewer round-trips
      rangeChunkSize: 262144,
    });
    const doc = await loadingTask.promise;

    if (pdfDocLru.size >= MAX_OPEN_PDFS) {
      const oldestKey = pdfDocLru.keys().next().value;
      if (oldestKey) {
        const oldestDoc = pdfDocLru.get(oldestKey);
        pdfDocLru.delete(oldestKey);
        for (const [pageKey, canvas] of pageCanvasLru.entries()) {
          if (pageKey.startsWith(`${oldestKey}:`)) {
            canvas.width = 0;
            canvas.height = 0;
            pageCanvasLru.delete(pageKey);
          }
        }
        oldestDoc?.destroy().catch(() => {});
      }
    }

    touchLru(pdfDocLru, prefix, doc);
    return doc;
  })();

  pdfDocInFlight.set(prefix, promise);
  try {
    return await promise;
  } finally {
    pdfDocInFlight.delete(prefix);
  }
}

export function warmPdfDocument(subj: string, lvl?: Level | string): void {
  const prefix = getSubjectPrefix(subj, lvl);
  if (pdfDocLru.has(prefix) || pdfDocInFlight.has(prefix)) return;
  getPdfDocument(prefix).catch(() => {});
}

/** Hover/touch intent prefetcher: hydrates metadata + warms PDF xref + pre-renders 1 question */
const prefetchedIntentSet = new Set<string>();
export function prefetchSubjectIntent(subj: string, lvl?: Level | string): void {
  const prefix = getSubjectPrefix(subj, lvl);
  if (prefetchedIntentSet.has(prefix)) return;
  prefetchedIntentSet.add(prefix);

  warmPdfWorker();
  loadSubjectMetadata(subj, lvl)
    .then((dataset) => {
      if (dataset.validQuestions.length === 0) return;
      // Check if at least 1 question is already in memory cache
      const hasWarm = dataset.validQuestions.some((q) =>
        questionUrlLru.has(`${prefix}:${q.examIndex}_${q.qNumber}`)
      );
      if (!hasWarm) {
        const q =
          dataset.validQuestions[Math.floor(Math.random() * dataset.validQuestions.length)];
        renderQuestionUrl(subj, lvl, q, { priority: 'low' }).catch(() => {});
      }
    })
    .catch(() => {});
}

// --- Full-Page Canvas LRU Cache (for WholePaper / multi-question pages) ---
const MAX_CACHED_PAGES = 6;
const pageCanvasLru = new Map<string, HTMLCanvasElement>();
const pageCanvasInFlight = new Map<string, Promise<HTMLCanvasElement>>();

async function getRenderedPageCanvas(
  pdfDoc: pdfjsLib.PDFDocumentProxy,
  prefix: string,
  pageIndex: number,
  scale: number
): Promise<HTMLCanvasElement> {
  const pageKey = `${prefix}:${pageIndex}@${scale}`;
  const cached = pageCanvasLru.get(pageKey);
  if (cached) {
    touchLru(pageCanvasLru, pageKey, cached);
    return cached;
  }

  const inflight = pageCanvasInFlight.get(pageKey);
  if (inflight) return inflight;

  const promise = (async () => {
    const page = await pdfDoc.getPage(pageIndex);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
    if (!ctx) throw new Error('2D context unavailable');

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({
      canvasContext: ctx,
      viewport,
      background: 'rgb(255,255,255)',
      annotationMode: 0,
    }).promise;
    page.cleanup();

    if (pageCanvasLru.size >= MAX_CACHED_PAGES) {
      const oldestKey = pageCanvasLru.keys().next().value;
      if (oldestKey) {
        const oldCanvas = pageCanvasLru.get(oldestKey);
        pageCanvasLru.delete(oldestKey);
        if (oldCanvas) {
          oldCanvas.width = 0;
          oldCanvas.height = 0;
        }
      }
    }

    touchLru(pageCanvasLru, pageKey, canvas);
    return canvas;
  })();

  pageCanvasInFlight.set(pageKey, promise);
  try {
    return await promise;
  } finally {
    pageCanvasInFlight.delete(pageKey);
  }
}

// --- Fast Strided 4-Edge Trim & Off-Main-Thread Blob Encoder ---
function trimBandCanvasToBlob(bandCanvas: HTMLCanvasElement): Promise<Blob | null> {
  const w = bandCanvas.width;
  const h = bandCanvas.height;
  const ctx = bandCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx || w <= 0 || h <= 0) return Promise.resolve(null);

  const imgData = ctx.getImageData(0, 0, w, h);
  const data = imgData.data;

  const isInk = (idx: number) =>
    data[idx] < 215 || data[idx + 1] < 215 || data[idx + 2] < 215;

  let top = 0;
  for (let y = 0; y < h; y++) {
    let inkCount = 0;
    const rowStart = y * w * 4;
    for (let x = 0; x < w; x += 2) {
      if (isInk(rowStart + x * 4) && ++inkCount > 3) break;
    }
    if (inkCount > 3) {
      top = y;
      break;
    }
  }

  let bottom = h - 1;
  for (let y = h - 1; y >= top; y--) {
    let inkCount = 0;
    const rowStart = y * w * 4;
    for (let x = 0; x < w; x += 2) {
      if (isInk(rowStart + x * 4) && ++inkCount > 3) break;
    }
    if (inkCount > 3) {
      bottom = y;
      break;
    }
  }

  const marginX = Math.floor(w * 0.05);
  let left = 0;
  for (let x = marginX; x < w - marginX; x++) {
    let inkCount = 0;
    const colOffset = x * 4;
    for (let y = top; y <= bottom; y += 2) {
      if (isInk(y * w * 4 + colOffset) && ++inkCount > 2) break;
    }
    if (inkCount > 2) {
      left = x;
      break;
    }
  }

  let right = w - 1;
  for (let x = w - 1 - marginX; x >= Math.max(marginX, left); x--) {
    let inkCount = 0;
    const colOffset = x * 4;
    for (let y = top; y <= bottom; y += 2) {
      if (isInk(y * w * 4 + colOffset) && ++inkCount > 2) break;
    }
    if (inkCount > 2) {
      right = x;
      break;
    }
  }

  const pad = 12;
  top = Math.max(0, top - pad);
  bottom = Math.min(h - 1, bottom + pad);
  left = Math.max(0, left - pad);
  right = Math.min(w - 1, right + pad);

  const trimW = Math.max(1, right - left + 1);
  const trimH = Math.max(1, bottom - top + 1);

  const out = document.createElement('canvas');
  out.width = trimW;
  out.height = trimH;
  const outCtx = out.getContext('2d', { alpha: false });
  if (!outCtx) return Promise.resolve(null);

  outCtx.fillStyle = '#ffffff';
  outCtx.fillRect(0, 0, trimW, trimH);
  outCtx.drawImage(bandCanvas, left, top, trimW, trimH, 0, 0, trimW, trimH);

  return new Promise<Blob | null>((resolve) => {
    out.toBlob(
      (blob) => {
        out.width = 0;
        out.height = 0;
        resolve(blob);
      },
      'image/webp',
      0.9
    );
  });
}

// --- Rendered Question Blob-URL LRU + Persistent IDB Cache + Dedicated Priority Lanes ---
const MAX_CACHED_QUESTIONS = 180;
const questionUrlLru = new Map<string, string>();
const questionInFlight = new Map<string, Promise<string>>();

function storeQuestionBlobUrl(key: string, blobUrl: string): void {
  if (!blobUrl) return;
  if (questionUrlLru.size >= MAX_CACHED_QUESTIONS && !questionUrlLru.has(key)) {
    const oldestKey = questionUrlLru.keys().next().value;
    if (oldestKey) {
      const oldUrl = questionUrlLru.get(oldestKey);
      questionUrlLru.delete(oldestKey);
      if (oldUrl && oldUrl.startsWith('blob:')) {
        setTimeout(() => URL.revokeObjectURL(oldUrl), 60_000);
      }
    }
  }
  touchLru(questionUrlLru, key, blobUrl);
}

type Priority = 'high' | 'low';
interface QueueTask {
  key: string;
  priority: Priority;
  run: () => Promise<string>;
  resolve: (val: string) => void;
  reject: (err: unknown) => void;
}

const renderQueue: QueueTask[] = [];
let activeHigh = 0;
let activeLow = 0;
const MAX_HIGH_CONCURRENCY = 2;
const MAX_LOW_CONCURRENCY = 1;

function pumpQueue(): void {
  // Always drain high-priority user requests first without waiting on background warm-ups
  while (activeHigh < MAX_HIGH_CONCURRENCY) {
    const highIdx = renderQueue.findIndex((t) => t.priority === 'high');
    if (highIdx === -1) break;
    const task = renderQueue.splice(highIdx, 1)[0];
    activeHigh++;
    task
      .run()
      .then(task.resolve, task.reject)
      .finally(() => {
        activeHigh--;
        pumpQueue();
      });
  }

  // Only start low-priority preloads when NO high-priority request is running or waiting
  while (
    activeHigh === 0 &&
    activeLow < MAX_LOW_CONCURRENCY &&
    renderQueue.length > 0 &&
    !renderQueue.some((t) => t.priority === 'high')
  ) {
    const task = renderQueue.shift()!;
    activeLow++;
    task
      .run()
      .then(task.resolve, task.reject)
      .finally(() => {
        activeLow--;
        pumpQueue();
      });
  }
}

export function getCachedQuestionUrl(
  subj: string,
  lvl: Level | string | undefined,
  q: Question
): string | undefined {
  const key = getQuestionCacheKey(subj, lvl, q.examIndex, q.qNumber);
  const hit = questionUrlLru.get(key);
  if (hit) touchLru(questionUrlLru, key, hit);
  return hit;
}

export interface RenderQuestionOptions {
  priority?: Priority;
  cachePage?: boolean;
}

export function renderQuestionUrl(
  subj: string,
  lvl: Level | string | undefined,
  q: Question,
  options: RenderQuestionOptions = {}
): Promise<string> {
  const prefix = getSubjectPrefix(subj, lvl);
  const key = `${prefix}:${q.examIndex}_${q.qNumber}`;
  const priority: Priority = options.priority || 'low';

  const cached = questionUrlLru.get(key);
  if (cached) {
    touchLru(questionUrlLru, key, cached);
    return Promise.resolve(cached);
  }

  if (priority === 'high') {
    const queued = renderQueue.find((t) => t.key === key);
    if (queued) {
      queued.priority = 'high';
      pumpQueue();
    }
  }

  const inflight = questionInFlight.get(key);
  if (inflight) return inflight;

  const promise = (async (): Promise<string> => {
    // Fast local IndexedDB lookup (~2ms, bypasses queue + network + PDF parsing!)
    try {
      const persistedBlob = await getCachedBlob(key);
      if (persistedBlob && persistedBlob.size > 0) {
        const existingUrl = questionUrlLru.get(key);
        if (existingUrl) return existingUrl;
        const url = URL.createObjectURL(persistedBlob);
        storeQuestionBlobUrl(key, url);
        return url;
      }
    } catch {
      // Fall through to live PDF render
    }

    return new Promise<string>((resolve, reject) => {
      renderQueue.push({
        key,
        priority,
        resolve,
        reject,
        run: async () => {
          const hitAfterWait = questionUrlLru.get(key);
          if (hitAfterWait) return hitAfterWait;

          const scale = getRenderScale();
          const scaleRatio = scale / JSON_COORD_SCALE;
          const cropY = Math.max(0, Math.floor(q.startY * scaleRatio));
          const cropHeight = Math.max(20, Math.ceil((q.endY - q.startY) * scaleRatio));
          const pdfDoc = await getPdfDocument(prefix);

          const pageKey = `${prefix}:${q.pageIndex}@${scale}`;
          const usePageCache = Boolean(options.cachePage || pageCanvasLru.has(pageKey));

          let bandCanvas: HTMLCanvasElement;

          if (usePageCache) {
            const fullPage = await getRenderedPageCanvas(pdfDoc, prefix, q.pageIndex, scale);
            const safeHeight = Math.min(cropHeight, Math.max(1, fullPage.height - cropY));
            bandCanvas = document.createElement('canvas');
            bandCanvas.width = fullPage.width;
            bandCanvas.height = safeHeight;
            const bCtx = bandCanvas.getContext('2d', { alpha: false });
            if (!bCtx) throw new Error('2D context unavailable');
            bCtx.fillStyle = '#ffffff';
            bCtx.fillRect(0, 0, bandCanvas.width, safeHeight);
            bCtx.drawImage(
              fullPage,
              0,
              cropY,
              fullPage.width,
              safeHeight,
              0,
              0,
              fullPage.width,
              safeHeight
            );
          } else {
            const page = await pdfDoc.getPage(q.pageIndex);
            const slicedViewport = page.getViewport({ scale, offsetY: -cropY });
            bandCanvas = document.createElement('canvas');
            bandCanvas.width = Math.ceil(slicedViewport.width);
            bandCanvas.height = cropHeight;
            const bCtx = bandCanvas.getContext('2d', {
              alpha: false,
              willReadFrequently: true,
            });
            if (!bCtx) throw new Error('2D context unavailable');
            bCtx.fillStyle = '#ffffff';
            bCtx.fillRect(0, 0, bandCanvas.width, cropHeight);

            await page.render({
              canvasContext: bCtx,
              viewport: slicedViewport,
              background: 'rgb(255,255,255)',
              annotationMode: 0,
            }).promise;
            page.cleanup();
          }

          let blob: Blob | null = null;
          try {
            blob = await trimBandCanvasToBlob(bandCanvas);
          } finally {
            bandCanvas.width = 0;
            bandCanvas.height = 0;
          }

          if (!blob) return '';

          const blobUrl = URL.createObjectURL(blob);
          storeQuestionBlobUrl(key, blobUrl);
          // Persist ~15KB WebP blob to IndexedDB so future visits load in ~2ms
          setCachedBlob(key, blob).catch(() => {});
          return blobUrl;
        },
      });
      pumpQueue();
    });
  })();

  questionInFlight.set(key, promise);
  promise.finally(() => {
    questionInFlight.delete(key);
  });

  return promise;
}

export async function imageUrlToBase64(url: string): Promise<string> {
  if (!url) return '';
  if (url.startsWith('data:')) {
    return url.split(',')[1] || '';
  }
  const res = await fetch(url);
  const blob = await res.blob();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      resolve(dataUrl.split(',')[1] || '');
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
