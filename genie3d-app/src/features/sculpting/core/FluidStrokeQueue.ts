import type { FluidCommand, FluidResult, FluidSample } from './fluidTypes';
import { simplifyStroke } from './simplifyStroke';

export type FluidTransport = (command: FluidCommand) => Promise<FluidResult>;

/** Bounded input queue. Never silently drops a bend or races finalize against a cut. */
export class FluidStrokeQueue {
  private send: FluidTransport;
  private publish: (result: FluidResult) => void;
  private fail: (error: Error) => void;
  private samples: FluidSample[] = [];
  private ready: Promise<FluidResult>;
  private running: Promise<void> | null = null;
  private error: Error | null = null;
  private cancelled = false;
  private closed = false;

  constructor(send: FluidTransport, init: Extract<FluidCommand, { type: 'init' }>, publish: (result: FluidResult) => void, fail: (error: Error) => void) {
    this.send = send; this.publish = publish; this.fail = fail;
    this.ready = send(init);
    // Consume initialization failures even before the first cut is queued.
    void this.ready.catch(error => this.failed(error));
  }

  append(sample: FluidSample) {
    if (this.closed || this.cancelled || this.error) return;
    if (this.samples.length >= 512) { this.failed(new Error('Stroke is too complex to keep up. Restored; try a shorter stroke.')); return; }
    this.samples.push({ ...sample, point: [...sample.point] });
    this.pump();
  }

  private pump() {
    if (this.running || this.cancelled || this.error) return;
    this.running = (async () => {
      await this.ready;
      while (this.samples.length && !this.cancelled && !this.error) {
        const path = simplifyStroke(this.samples.splice(0, 64));
        for (let i = 0; i < path.length && !this.cancelled && !this.error; i += 6) {
          const result = await this.send({ type: 'cut', samples: path.slice(i, i + 6) });
          if (!this.cancelled && !this.error) this.publish(result);
        }
      }
    })().catch(error => this.failed(error)).finally(() => {
      this.running = null;
      if (this.samples.length && !this.cancelled && !this.error) this.pump();
    });
  }

  private failed(error: unknown) {
    if (this.cancelled || this.error) return;
    this.error = error instanceof Error ? error : new Error(String(error));
    this.samples = [];
    this.fail(this.error);
  }

  async finish() {
    this.closed = true;
    await this.ready.catch(() => undefined);
    // A producer may have appended while the previous pump's finally was queued.
    while (!this.cancelled && !this.error && (this.running || this.samples.length)) {
      this.pump();
      await this.running;
    }
    if (this.error) throw this.error;
    if (this.cancelled) throw new Error('Stroke cancelled.');
    return this.send({ type: 'finish' });
  }

  cancel() { this.cancelled = true; this.closed = true; this.samples = []; }
}
