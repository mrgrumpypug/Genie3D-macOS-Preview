import { useEffect, useRef } from 'react';
import { useGuidanceStore } from './useGuidanceStore';
import type { GuidanceThemeTone } from './types';

const washes: Record<GuidanceThemeTone, string> = {
  lavender: 'ink', cobalt: 'ink', obsidian: 'ink', jade: 'jade',
  ocean: 'lagoon', mint: 'lagoon', sunrise: 'ember', rose: 'ember', honey: 'honey',
};
const deckWashes = { ...washes, cobalt: 'aurora', ocean: 'tide', sunrise: 'solar' };

// Displace the wash along two crossing currents. Only the visible wash needs
// a canvas. Each axis uses a small lookup table and an 18px sampling margin.
const width = 270, height = 144, pad = 18;
function animateInk(canvas: HTMLCanvasElement, source: HTMLImageElement) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const stride = width + pad * 2;
  const texture = document.createElement('canvas');
  texture.width = stride;
  texture.height = height + pad * 2;
  const paint = texture.getContext('2d');
  if (!paint) return;
  paint.drawImage(source, 0, 0, stride, texture.height);
  const pixels = paint.getImageData(0, 0, stride, texture.height).data;
  const frame = ctx.createImageData(width, height);
  const xFlow = new Float32Array(width);
  const yFlow = new Float32Array(width);
  let request = 0, last = 0;
  function draw(now: number) {
    request = requestAnimationFrame(draw);
    if (now - last < 1000 / 24) return;
    last = now;
    const t = now * .00029;
    for (let x = 0; x < width; x++) {
      xFlow[x] = 5 * Math.sin(.042*x + .85*t);
      yFlow[x] = 10 * Math.cos(.032*x - t) + 2 * Math.sin(.08*x + t);
    }
    for (let y = 0; y < height; y++) {
      const row = 10 * Math.sin(.036*y + t) + 2 * Math.cos(.075*y - .73*t);
      const column = 5 * Math.sin(.053*y - .91*t);
      for (let x = 0; x < width; x++) {
        const u = x + pad + row + xFlow[x], v = y + pad + column + yFlow[x];
        const left = Math.floor(u), top = Math.floor(v);
        const a = u-left, b = v-top;
        const src = 4*(top*stride+left), dst = 4*(y*width+x);
        // Bilinear sampling keeps the fine ink edges moving at subpixel speeds.
        for (let c = 0; c < 3; c++) {
          const i = src+c, j = i+stride*4;
          frame.data[dst+c] = (1-b)*((1-a)*pixels[i] + a*pixels[i+4])
            + b*((1-a)*pixels[j] + a*pixels[j+4]);
        }
        frame.data[dst+3] = 255;
      }
    }
    ctx!.putImageData(frame, 0, 0);
  }
  request = requestAnimationFrame(draw);
  return () => cancelAnimationFrame(request);
}

export function GuidanceInk({ tone, active = true, deck = false }: {
  tone: GuidanceThemeTone; active?: boolean; deck?: boolean;
}) {
  const enabled = useGuidanceStore(state => state.motionLoopsEnabled);
  const moving = enabled && active && tone !== 'obsidian';
  const canvas = useRef<HTMLCanvasElement>(null);
  const texture = useRef<HTMLImageElement>(null);
  const src = `/guidance/${(deck ? deckWashes : washes)[tone]}.webp`;
  useEffect(() => {
    const target = canvas.current, image = texture.current;
    if (!moving || !target || !image) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    let stop: (() => void) | undefined;
    let visible = true;
    const sync = () => {
      stop?.();
      stop = undefined;
      if (visible && !document.hidden && !reduced.matches && image.complete && image.naturalWidth) {
        stop = animateInk(target, image);
      }
    };
    const observer = new IntersectionObserver(([entry]) => {
      if (visible === entry.isIntersecting) return;
      visible = entry.isIntersecting;
      sync();
    });
    observer.observe(target);
    sync();
    image.addEventListener('load', sync);
    document.addEventListener('visibilitychange', sync);
    reduced.addEventListener('change', sync);
    return () => {
      stop?.();
      observer.disconnect();
      image.removeEventListener('load', sync);
      document.removeEventListener('visibilitychange', sync);
      reduced.removeEventListener('change', sync);
    };
  }, [moving, src]);
  return <div className="guidance-ink" aria-hidden="true">
    <img ref={texture} alt="" draggable={false} src={src} />
    {moving && <canvas key={src} ref={canvas} width={width} height={height} />}
  </div>;
}
