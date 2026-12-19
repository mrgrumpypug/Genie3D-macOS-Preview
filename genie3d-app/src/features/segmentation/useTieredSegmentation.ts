import { useState, useCallback, useRef, useEffect } from 'react';
import { useDevStore } from '../../store/useDevStore';

const API = 'http://127.0.0.1:8765';

export type PipelineTier = 'idle' | 'tier0' | 'tier1' | 'tier2' | 'error';

export interface QualityGatesStatus {
  plinth_expanded?: boolean;
  topological_refiner_used?: boolean;
  depth_cut_applied?: boolean;
  expanded_bottom_px?: number;
  initial_crop?: [number, number, number, number];
}

export interface TieredSegmentationState {
  tier: PipelineTier;
  activeBBox: [number, number, number, number] | null;
  heuristicsMethod: string | null;
  coarsePreviewUrl: string | null;
  qualityGates: QualityGatesStatus | null;
  elapsedTimes: { tier0?: number; tier1?: number; tier2?: number };
  isProcessing: boolean;
  error: string | null;
}

export interface UseTieredSegmentationOptions {
  onTier0Proposal?: (bbox: [number, number, number, number]) => void;
  onTier1Proposal?: (bbox: [number, number, number, number], previewUrl: string, isCurrent: () => boolean) => void;
  onTier2Complete?: (rgbaB64: string, bbox: [number, number, number, number], qualityGates: QualityGatesStatus, isCurrent: () => boolean) => void;
}

export function useTieredSegmentation(options?: UseTieredSegmentationOptions) {
  const [state, setState] = useState<TieredSegmentationState>({
    tier: 'idle',
    activeBBox: null,
    heuristicsMethod: null,
    coarsePreviewUrl: null,
    qualityGates: null,
    elapsedTimes: {},
    isProcessing: false,
    error: null,
  });

  const workerRef = useRef<Worker | null>(null);
  const activeFileRef = useRef<File | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const requestIdRef = useRef(0);
  const cancel = useCallback(() => {
    abortControllerRef.current?.abort();
    requestIdRef.current++;
    setState(previous => ({ ...previous, isProcessing: false }));
  }, []);

  // Initialize background worker
  useEffect(() => {
    try {
      workerRef.current = new Worker(
        new URL('../../workers/segmentationWorker.ts', import.meta.url),
        { type: 'module' }
      );
    } catch (e) {
      console.warn('[TieredSegmentation] Could not initialize Web Worker, using main thread fallback:', e);
    }

    return () => {
      abortControllerRef.current?.abort();
      workerRef.current?.terminate();
      workerRef.current = null;
    };
  }, []);

  // Prewarm downstream 3D pipeline in background
  const triggerPrewarm = useCallback(() => {
    fetch(`${API}/pipeline/prewarm`, { method: 'POST' }).catch(() => {});
  }, []);

  // ── Run Tier 2 on Padded Crop ──────────────────────────────────────────────
  const executeTier2Pass = useCallback(async (
    file: File,
    bbox: [number, number, number, number],
    controller: AbortController
  ) => {
    const isCurrent = () => !controller.signal.aborted && abortControllerRef.current === controller;
    try {
      const devState = useDevStore.getState();
      const fd = new FormData();
      fd.append('image', file, file.name);
      fd.append('bbox', JSON.stringify(bbox));
      fd.append('target_engine', devState.segEngine || 'birefnet_general');
      fd.append('context_margin', '0.10');
      fd.append('fill_cavities', String(devState.fillCavities ?? true));
      fd.append('max_hole_area', String(devState.maxHoleArea ?? 50000));
      fd.append('min_island_area', String(devState.minIslandArea ?? 2000));
      fd.append('strip_shadows', String(devState.stripShadows ?? true));
      fd.append('smooth_boundaries', String(devState.smoothBoundaries ?? true));

      const res = await fetch(`${API}/segment/tier2_cropped`, {
        method: 'POST',
        body: fd,
        signal: controller.signal,
      });

      if (!res.ok) throw new Error(`Tier 2 API error: ${res.statusText}`);
      const data = await res.json();
      if (!isCurrent()) return;

      setState(prev => ({
        ...prev,
        tier: 'tier2',
        isProcessing: false,
        qualityGates: data.quality_gates || null,
        elapsedTimes: { ...prev.elapsedTimes, tier2: data.elapsed_ms },
      }));

      if (data.rgba_b64) {
        options?.onTier2Complete?.(data.rgba_b64, bbox, data.quality_gates || {}, isCurrent);
      }
    } catch (err: any) {
      if (isCurrent() && err.name !== 'AbortError') {
        console.error('[TieredSegmentation] Tier 2 error:', err);
        setState(prev => ({ ...prev, isProcessing: false, error: err.message }));
      }
    }
  }, [options]);

  // ── Start Progressive 4-Tier Ingestion ────────────────────────────────────
  const startIngestion = useCallback(async (
    file: File,
    imgElement: HTMLImageElement
  ) => {
    activeFileRef.current = file;
    if (abortControllerRef.current) abortControllerRef.current.abort();
    abortControllerRef.current = new AbortController();
    const controller = abortControllerRef.current;
    const requestId = ++requestIdRef.current;
    const isCurrent = () => !controller.signal.aborted && abortControllerRef.current === controller;

    setState({
      tier: 'tier0',
      activeBBox: null,
      heuristicsMethod: null,
      coarsePreviewUrl: null,
      qualityGates: null,
      elapsedTimes: {},
      isProcessing: true,
      error: null,
    });

    // 1. Trigger context pre-warming for downstream 3D pipeline on Frame 1
    // Segmentation owns the low-memory GPU stage; shape loading starts on submission.

    const w = imgElement.naturalWidth || imgElement.width;
    const h = imgElement.naturalHeight || imgElement.height;

    // 2. Offscreen Canvas for Tier 0 pixel extraction
    const offCanvas = document.createElement('canvas');
    offCanvas.width = w;
    offCanvas.height = h;
    const offCtx = offCanvas.getContext('2d');
    if (!offCtx) return;
    offCtx.drawImage(imgElement, 0, 0);
    const imgData = offCtx.getImageData(0, 0, w, h);

    // Promise for Tier 0 result
    const tier0Promise = new Promise<{ bbox: [number, number, number, number]; method: string; elapsed_ms: number }>((resolve) => {
      if (workerRef.current) {
        const handleWorkerMessage = (e: MessageEvent) => {
          if (e.data.type === 'tier0_result' && e.data.requestId === requestId) {
            workerRef.current?.removeEventListener('message', handleWorkerMessage);
            resolve({
              bbox: e.data.bbox,
              method: e.data.method,
              elapsed_ms: e.data.elapsed_ms,
            });
          }
        };
        workerRef.current.addEventListener('message', handleWorkerMessage);
        controller.signal.addEventListener('abort', () => {
          workerRef.current?.removeEventListener('message', handleWorkerMessage);
          resolve({ bbox: [0, 0, w, h], method: 'cancelled', elapsed_ms: 0 });
        }, { once: true });
        workerRef.current.postMessage({
          type: 'process_tier0',
          requestId,
          pixels: imgData.data.buffer,
          width: w,
          height: h,
        }, [imgData.data.buffer]);
      } else {
        // Synchronous fallback if worker is unavailable
        const defaultBBox: [number, number, number, number] = [
          Math.round(w * 0.1),
          Math.round(h * 0.1),
          Math.round(w * 0.9),
          Math.round(h * 0.9),
        ];
        resolve({ bbox: defaultBBox, method: 'fallback', elapsed_ms: 1 });
      }
    });

    const tier0Res = await tier0Promise;
    if (!isCurrent()) return;
    const initialBBox = tier0Res.bbox;

    setState(prev => ({
      ...prev,
      tier: 'tier0',
      activeBBox: initialBBox,
      heuristicsMethod: tier0Res.method,
      elapsedTimes: { tier0: tier0Res.elapsed_ms },
    }));

    // Notify UI immediately (Frame 1: handles visible right away!)
    options?.onTier0Proposal?.(initialBBox);

    // 3. Dispatch Tier 1: Fast Salient Proposal (20-40 ms)
    try {
      const fd = new FormData();
      fd.append('image', file, file.name);
      fd.append('target_size', '256');
      fd.append('engine_preference', 'rmbg_standard');

      const t1Res = await fetch(`${API}/segment/tier1_proposal`, {
        method: 'POST',
        body: fd,
        signal: controller.signal,
      });

      if (!t1Res.ok) throw new Error(`Tier 1 API error: ${t1Res.statusText}`);
      const t1Data = await t1Res.json();
      if (!isCurrent()) return;

      const snappedBBox: [number, number, number, number] = t1Data.bbox || initialBBox;
      const previewB64 = t1Data.rgba_b64 ? `data:image/png;base64,${t1Data.rgba_b64}` : null;

      setState(prev => ({
        ...prev,
        tier: 'tier1',
        activeBBox: snappedBBox,
        coarsePreviewUrl: previewB64,
        elapsedTimes: { ...prev.elapsedTimes, tier1: t1Data.elapsed_ms },
      }));

      if (previewB64) {
        options?.onTier1Proposal?.(snappedBBox, previewB64, isCurrent);
      }

      // 4. Dispatch Tier 2: Production Segmenter (150-250 ms)
      await executeTier2Pass(file, snappedBBox, controller);
    } catch (err: any) {
      if (isCurrent() && err.name !== 'AbortError') {
        console.warn('[TieredSegmentation] Tier 1 proposal failed, escalating directly to Tier 2:', err);
        await executeTier2Pass(file, initialBBox, controller);
      }
    }
  }, [options, triggerPrewarm, executeTier2Pass]);

  // Real-time bounding box update during handle dragging (60 FPS non-blocking)
  const updateBBox = useCallback((newBBox: [number, number, number, number]) => {
    setState(prev => ({ ...prev, activeBBox: newBBox }));
  }, []);

  // Commit manual bounding box adjustment (triggers re-crop on mouse-up)
  const commitBBoxChange = useCallback(async (newBBox: [number, number, number, number]) => {
    if (!activeFileRef.current) return;
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    setState(prev => ({ ...prev, activeBBox: newBBox, isProcessing: true }));
    await executeTier2Pass(activeFileRef.current, newBBox, controller);
  }, [executeTier2Pass]);

  return {
    ...state,
    startIngestion,
    cancel,
    updateBBox,
    commitBBoxChange,
    triggerPrewarm,
  };
}
