import type { FluidCommand, FluidResult } from './fluidTypes';
import { packetTransfers } from './fluidGeometry';

export class FluidWorkerClient {
  private worker: Worker;
  private nextID = 0;
  private pending = new Map<number, { resolve: (result: FluidResult) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private disposed = false;

  constructor() {
    this.worker = new Worker(new URL('../workers/eraser.worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (event: MessageEvent<{ id: number; result: FluidResult; error?: string }>) => {
      const request = this.pending.get(event.data.id);
      if (!request) return;
      clearTimeout(request.timer);
      this.pending.delete(event.data.id);
      if (event.data.error) request.reject(new Error(event.data.error));
      else request.resolve(event.data.result);
    };
    this.worker.onerror = () => this.dispose('Eraser worker failed to load or crashed. Stroke restored.');
    this.worker.onmessageerror = () => this.dispose('Eraser worker returned unreadable data. Stroke restored.');
  }

  request(command: FluidCommand): Promise<FluidResult> {
    if (this.disposed) return Promise.reject(new Error('Eraser worker was closed.'));
    return new Promise((resolve, reject) => {
      const id = ++this.nextID;
      const timer = setTimeout(() => this.dispose('Eraser exceeded its 30 second limit. Stroke restored.'), 30000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.worker.postMessage({ id, command }, command.type === 'init' ? packetTransfers(command.geometry) : []);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  dispose(reason = 'Stroke cancelled.') {
    this.disposed = true;
    this.worker.terminate();
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error(reason)); }
    this.pending.clear();
  }
}
