import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PUBLIC_DIR = path.join(__dirname, '../public');
const DATA_DIR = path.join(PUBLIC_DIR, 'data');

const OPS = pdfjsLib.OPS;

function mulMatrix(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applyMatrix(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

// Detect y-intervals (in viewport coords) of images and non-trivial vector graphics
function extractGraphicYRanges(opList, viewport) {
  const ranges = [];
  const ctmStack = [];
  let ctm = [1, 0, 0, 1, 0, 0];

  const pushPointY = (px, py) => {
    const [ux, uy] = applyMatrix(ctm, px, py);
    const [, vy] = viewport.convertToViewportPoint(ux, uy);
    return vy;
  };

  for (let i = 0; i < opList.fnArray.length; i++) {
    const fn = opList.fnArray[i];
    const args = opList.argsArray[i];

    if (fn === OPS.save) {
      ctmStack.push([...ctm]);
    } else if (fn === OPS.restore) {
      if (ctmStack.length > 0) ctm = ctmStack.pop();
    } else if (fn === OPS.transform) {
      ctm = mulMatrix(ctm, args);
    } else if (
      fn === OPS.paintImageXObject ||
      fn === OPS.paintInlineImageXObject ||
      fn === OPS.paintImageMaskXObject ||
      fn === OPS.paintImageXObjectRepeat
    ) {
      // Unit square [0,0]..[1,1] transformed by CTM
      const ys = [
        pushPointY(0, 0),
        pushPointY(1, 0),
        pushPointY(0, 1),
        pushPointY(1, 1),
      ];
      const minY = Math.min(...ys);
      const maxY = Math.max(...ys);
      if (maxY - minY > 8) {
        ranges.push([minY, maxY]);
      }
    } else if (fn === OPS.constructPath && Array.isArray(args) && args.length >= 2) {
      const subOps = args[0] || [];
      const coords = args[1] || [];
      let hasCurve = false;
      for (let s = 0; s < subOps.length; s++) {
        if (
          subOps[s] === OPS.curveTo ||
          subOps[s] === OPS.curveTo2 ||
          subOps[s] === OPS.curveTo3
        ) {
          hasCurve = true;
          break;
        }
      }

      const ys = [];
      const xs = [];
      for (let c = 0; c + 1 < coords.length; c += 2) {
        const [ux, uy] = applyMatrix(ctm, coords[c], coords[c + 1]);
        const [vx, vy] = viewport.convertToViewportPoint(ux, uy);
        xs.push(vx);
        ys.push(vy);
      }

      if (ys.length >= 2) {
        const minY = Math.min(...ys);
        const maxY = Math.max(...ys);
        const minX = Math.min(...xs);
        const maxX = Math.max(...xs);
        const h = maxY - minY;
        const w = maxX - minX;

        // Ignore simple horizontal/vertical lines or tiny rules/boxes; flag curves or sizeable multi-segment shapes
        if ((hasCurve && h > 12) || (subOps.length >= 8 && h > 30 && w > 30)) {
          ranges.push([minY, maxY]);
        }
      }
    }
  }

  return ranges;
}

const DIAGRAM_KEYWORDS = /\b(diagram|diagrams|graph|graphs|figure|figures|picture|photograph|photomicrograph|apparatus|circuit|chromatogram|sketch|histogram|bar chart|pie chart|scatter|shown below|shown above|as shown|the drawing)\b/i;

function buildQuestionText(items) {
  if (items.length === 0) return '';
  // Group into visual lines (within 8px viewport Y)
  const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines = [];
  let currentLine = [];
  let currentY = sorted[0].y;

  for (const item of sorted) {
    if (Math.abs(item.y - currentY) > 8) {
      lines.push(currentLine);
      currentLine = [item];
      currentY = item.y;
    } else {
      currentLine.push(item);
    }
  }
  if (currentLine.length > 0) lines.push(currentLine);

  return lines
    .map(line =>
      line
        .sort((a, b) => a.x - b.x)
        .map(i => i.str)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter(Boolean)
    .join('\n');
}

async function enrichAll() {
  const jsonFiles = fs.readdirSync(DATA_DIR).filter(f => f.endsWith('.json'));
  let totalQuestions = 0;
  let totalTextOnly = 0;
  let totalDiagram = 0;

  for (const jsonFile of jsonFiles) {
    const subjectPrefix = jsonFile.replace('.json', '');
    const dataPath = path.join(DATA_DIR, jsonFile);
    const pdfPath = path.join(PUBLIC_DIR, `${subjectPrefix}.pdf`);

    if (!fs.existsSync(pdfPath)) {
      console.warn(`PDF not found for ${subjectPrefix}, skipping...`);
      continue;
    }

    const data = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));
    if (!data.validQuestions || data.validQuestions.length === 0) continue;

    console.log(`Enriching ${subjectPrefix} (${data.validQuestions.length} questions)...`);
    const pdfBytes = new Uint8Array(fs.readFileSync(pdfPath));
    const pdfDoc = await pdfjsLib.getDocument({ data: pdfBytes }).promise;

    // Group questions by pageIndex so each page is parsed once
    const byPage = new Map();
    for (const q of data.validQuestions) {
      if (!byPage.has(q.pageIndex)) byPage.set(q.pageIndex, []);
      byPage.get(q.pageIndex).push(q);
    }

    let subjTextOnly = 0;
    let subjDiagram = 0;

    for (const [pageIndex, qs] of byPage.entries()) {
      try {
        const page = await pdfDoc.getPage(pageIndex);
        const viewport = page.getViewport({ scale: 2.0 });
        const [textContent, opList] = await Promise.all([
          page.getTextContent(),
          page.getOperatorList(),
        ]);

        const mappedItems = textContent.items
          .map(item => {
            const [x, y] = viewport.convertToViewportPoint(
              item.transform[4],
              item.transform[5]
            );
            return { str: item.str.trim(), x, y };
          })
          .filter(i => i.str.length > 0);

        const graphicRanges = extractGraphicYRanges(opList, viewport);

        for (const q of qs) {
          const qItems = mappedItems.filter(
            i => i.y >= q.startY && i.y <= q.endY
          );
          const text = buildQuestionText(qItems);

          const hasGraphicOverlap = graphicRanges.some(
            ([gMin, gMax]) => gMax >= q.startY + 5 && gMin <= q.endY - 5
          );
          const hasDiagram =
            hasGraphicOverlap ||
            DIAGRAM_KEYWORDS.test(text) ||
            text.length < 40;

          if (hasDiagram) {
            q.hasDiagram = true;
            delete q.text;
            subjDiagram++;
          } else {
            q.hasDiagram = false;
            q.text = text;
            subjTextOnly++;
          }
        }

        page.cleanup();
      } catch (err) {
        console.error(`Error on ${subjectPrefix} page ${pageIndex}:`, err);
      }
    }

    await pdfDoc.destroy();
    fs.writeFileSync(dataPath, JSON.stringify(data));
    console.log(
      `  Done ${subjectPrefix}: ${subjTextOnly} text-only, ${subjDiagram} diagram/image`
    );
    totalQuestions += data.validQuestions.length;
    totalTextOnly += subjTextOnly;
    totalDiagram += subjDiagram;
  }

  console.log(
    `\nAll complete: ${totalTextOnly}/${totalQuestions} text-only (${Math.round(
      (totalTextOnly / Math.max(1, totalQuestions)) * 100
    )}%), ${totalDiagram} diagram/image.`
  );
}

enrichAll().catch(console.error);
