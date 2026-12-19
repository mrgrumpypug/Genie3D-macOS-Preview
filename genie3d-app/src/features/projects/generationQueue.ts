export interface GenerationAvailability {
  available: boolean;
  simultaneous: boolean;
  reason: string;
}

export class QueuedGenerationCancelled extends Error {
  constructor() { super('Queued generation cancelled.'); this.name = 'QueuedGenerationCancelled'; }
}

type Waiting = {
  id: string;
  notify: (status: 'queued' | 'running', reason: string) => void;
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
};

/** FIFO leases cover submission, inference AND result handoff. No RAM cutoffs. */
export class GenerationQueue {
  private waiting: Waiting[] = [];
  private owner?: string;
  private checking = false;
  private paused = false;
  private timer?: ReturnType<typeof setTimeout>;
  private availability: () => Promise<GenerationAvailability>;
  private retryMs: number;
  constructor(availability: () => Promise<GenerationAvailability>, retryMs = 1500) {
    this.availability = availability; this.retryMs = retryMs;
  }

  acquire(id: string, notify: Waiting['notify']): Promise<() => void> {
    if (this.owner === id || this.waiting.some(item => item.id === id)) return Promise.reject(new Error('This project already has generation work.'));
    return new Promise((resolve, reject) => {
      this.waiting.push({ id, notify, resolve, reject });
      notify('queued', this.paused ? 'Queue paused.' : 'Waiting for current generations to finish.');
      void this.pump();
    });
  }

  cancel(id: string): boolean {
    const index = this.waiting.findIndex(item => item.id === id);
    if (index < 0) return false; // Active computation retains ownership until it actually ends.
    const [item] = this.waiting.splice(index, 1);
    item.reject(new QueuedGenerationCancelled());
    if (!this.waiting.length && this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    void this.pump();
    return true;
  }

  pause() {
    this.paused = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    for (const item of this.waiting) item.notify('queued', 'Queue paused.');
  }
  resume() { this.paused = false; void this.pump(); }

  private async pump() {
    if (this.paused || this.owner || this.checking || !this.waiting.length) return;
    this.checking = true;
    const candidate = this.waiting[0];
    try {
      const capacity = await this.availability();
      // Cancellation may replace the head while the availability request is pending.
      if (this.paused || this.waiting[0] !== candidate) return;
      if (!capacity.available) { candidate.notify('queued', capacity.reason); return; }
      this.waiting.shift();
      this.owner = candidate.id;
      candidate.notify('running', '');
      let released = false;
      candidate.resolve(() => {
        if (released) return;
        released = true;
        this.owner = undefined;
        void this.pump();
      });
    } catch {
      if (!this.paused && this.waiting[0] === candidate) candidate.notify('queued', 'On hold — reconnecting to the generation service.');
    } finally {
      this.checking = false;
      if (!this.paused && !this.owner && this.waiting.length && !this.timer) {
        this.timer = setTimeout(() => { this.timer = undefined; void this.pump(); }, this.retryMs);
      }
    }
  }
}
