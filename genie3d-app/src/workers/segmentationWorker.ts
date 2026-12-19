/// <reference lib="webworker" />

/**
 * segmentationWorker.ts - Genie 3D Asynchronous Tier 0 Ingestion Worker
 *
 * Direct Pixel Heuristics (<5 ms, 0 MB VRAM):
 * 1. Alpha Scan: Identifies non-zero alpha bounding box with 5% safety margin.
 * 2. 4-Corner Studio Color-Delta: Samples 4 outer corners, checks LAB delta E < 5,
 *    and isolates clean studio backdrops.
 * 3. Fallback: Snaps to center 80% bounding box.
 *
 * Runs completely off the main UI thread so drag-and-drop and canvas rendering
 * remain 100% non-blocking (60+ FPS).
 */

function rgbToLab(r: number, g: number, b: number): [number, number, number] {
  // Normalize sRGB to linear RGB
  let nr = r / 255;
  let ng = g / 255;
  let nb = b / 255;

  nr = nr > 0.04045 ? Math.pow((nr + 0.055) / 1.055, 2.4) : nr / 12.92;
  ng = ng > 0.04045 ? Math.pow((ng + 0.055) / 1.055, 2.4) : ng / 12.92;
  nb = nb > 0.04045 ? Math.pow((nb + 0.055) / 1.055, 2.4) : nb / 12.92;

  // Convert to XYZ (D65 illuminant)
  const x = (nr * 0.4124 + ng * 0.3576 + nb * 0.1805) / 0.95047;
  const y = (nr * 0.2126 + ng * 0.7152 + nb * 0.0722) / 1.0;
  const z = (nr * 0.0193 + ng * 0.1192 + nb * 0.9505) / 1.08883;

  const fx = x > 0.008856 ? Math.cbrt(x) : 7.787 * x + 16 / 116;
  const fy = y > 0.008856 ? Math.cbrt(y) : 7.787 * y + 16 / 116;
  const fz = z > 0.008856 ? Math.cbrt(z) : 7.787 * z + 16 / 116;

  const L = 116 * fy - 16;
  const A = 500 * (fx - fy);
  const B = 200 * (fy - fz);
  return [L, A, B];
}

function labDistance(c1: [number, number, number], c2: [number, number, number]): number {
  const dl = c1[0] - c2[0];
  const da = c1[1] - c2[1];
  const db = c1[2] - c2[2];
  return Math.sqrt(dl * dl + da * da + db * db);
}

self.onmessage = (e: MessageEvent) => {
  const { type, pixels, width, height } = e.data;

  if (type === 'process_tier0') {
    const t0 = performance.now();
    const data = new Uint8ClampedArray(pixels);

    // ── 1. Alpha Detection Scan ──────────────────────────────────────────
    let hasTransparency = false;
    let minX = width;
    let minY = height;
    let maxX = 0;
    let maxY = 0;
    let nonZeroCount = 0;

    // Fast stride-based sampling check first
    for (let i = 3; i < data.length; i += 16) {
      if (data[i] < 240) {
        hasTransparency = true;
        break;
      }
    }

    if (hasTransparency) {
      for (let y = 0; y < height; y++) {
        const rowOffset = y * width * 4;
        for (let x = 0; x < width; x++) {
          const a = data[rowOffset + x * 4 + 3];
          if (a > 15) {
            nonZeroCount++;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }

      if (nonZeroCount > 20 && maxX > minX && maxY > minY) {
        const bw = maxX - minX;
        const bh = maxY - minY;
        const padX = Math.max(4, Math.round(bw * 0.05));
        const padY = Math.max(4, Math.round(bh * 0.05));

        const x1 = Math.max(0, minX - padX);
        const y1 = Math.max(0, minY - padY);
        const x2 = Math.min(width, maxX + padX);
        const y2 = Math.min(height, maxY + padY);

        const elapsed = performance.now() - t0;
        self.postMessage({
          type: 'tier0_result', requestId: e.data.requestId,
          method: 'alpha_scan',
          bbox: [x1, y1, x2, y2],
          elapsed_ms: Number(elapsed.toFixed(2)),
          confidence: 0.98,
        });
        return;
      }
    }

    // ── 2. Studio Color-Delta (4 Outer Corners) ──────────────────────────
    const getPixel = (x: number, y: number): [number, number, number] => {
      const idx = (y * width + x) * 4;
      return [data[idx], data[idx + 1], data[idx + 2]];
    };

    // Average 5x5 corners
    const sampleCorner = (startX: number, startY: number): [number, number, number] => {
      let r = 0, g = 0, b = 0;
      let count = 0;
      for (let cy = startY; cy < startY + 5 && cy < height; cy++) {
        for (let cx = startX; cx < startX + 5 && cx < width; cx++) {
          const p = getPixel(cx, cy);
          r += p[0]; g += p[1]; b += p[2];
          count++;
        }
      }
      return [r / count, g / count, b / count];
    };

    const tl = sampleCorner(0, 0);
    const tr = sampleCorner(Math.max(0, width - 5), 0);
    const bl = sampleCorner(0, Math.max(0, height - 5));
    const br = sampleCorner(Math.max(0, width - 5), Math.max(0, height - 5));

    const labTL = rgbToLab(tl[0], tl[1], tl[2]);
    const labTR = rgbToLab(tr[0], tr[1], tr[2]);
    const labBL = rgbToLab(bl[0], bl[1], bl[2]);
    const labBR = rgbToLab(br[0], br[1], br[2]);

    const cornerLabs = [labTL, labTR, labBL, labBR];
    let maxDeltaE = 0;
    for (let i = 0; i < 4; i++) {
      for (let j = i + 1; j < 4; j++) {
        const d = labDistance(cornerLabs[i], cornerLabs[j]);
        if (d > maxDeltaE) maxDeltaE = d;
      }
    }

    // Studio backdrop detected if corner delta < 6.0 LAB
    if (maxDeltaE < 6.0) {
      const bgLab: [number, number, number] = [
        (labTL[0] + labTR[0] + labBL[0] + labBR[0]) / 4,
        (labTL[1] + labTR[1] + labBL[1] + labBR[1]) / 4,
        (labTL[2] + labTR[2] + labBL[2] + labBR[2]) / 4,
      ];

      // Fast grid scan (step=4 for sub-millisecond execution)
      const step = Math.max(2, Math.floor(Math.min(width, height) / 128));
      let fgMinX = width, fgMinY = height, fgMaxX = 0, fgMaxY = 0;
      let fgFound = 0;

      for (let y = 0; y < height; y += step) {
        for (let x = 0; x < width; x += step) {
          const idx = (y * width + x) * 4;
          const pxLab = rgbToLab(data[idx], data[idx + 1], data[idx + 2]);
          if (labDistance(pxLab, bgLab) > 12.0) {
            fgFound++;
            if (x < fgMinX) fgMinX = x;
            if (x > fgMaxX) fgMaxX = x;
            if (y < fgMinY) fgMinY = y;
            if (y > fgMaxY) fgMaxY = y;
          }
        }
      }

      if (fgFound > 10 && fgMaxX > fgMinX && fgMaxY > fgMinY) {
        const bw = fgMaxX - fgMinX;
        const bh = fgMaxY - fgMinY;
        const padX = Math.max(6, Math.round(bw * 0.05));
        const padY = Math.max(6, Math.round(bh * 0.05));

        const x1 = Math.max(0, fgMinX - padX);
        const y1 = Math.max(0, fgMinY - padY);
        const x2 = Math.min(width, fgMaxX + padX);
        const y2 = Math.min(height, fgMaxY + padY);

        const elapsed = performance.now() - t0;
        self.postMessage({
          type: 'tier0_result', requestId: e.data.requestId,
          method: 'studio_color_delta',
          bbox: [x1, y1, x2, y2],
          delta_e: Number(maxDeltaE.toFixed(2)),
          elapsed_ms: Number(elapsed.toFixed(2)),
          confidence: 0.90,
        });
        return;
      }
    }

    // ── 3. Default Center-weighted 80% proposal ──────────────────────────
    const x1 = Math.round(width * 0.10);
    const y1 = Math.round(height * 0.10);
    const x2 = Math.round(width * 0.90);
    const y2 = Math.round(height * 0.90);

    const elapsed = performance.now() - t0;
    self.postMessage({
      type: 'tier0_result', requestId: e.data.requestId,
      method: 'center_default',
      bbox: [x1, y1, x2, y2],
      elapsed_ms: Number(elapsed.toFixed(2)),
      confidence: 0.50,
    });
  }
};
