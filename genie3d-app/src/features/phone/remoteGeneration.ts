// Bounded adapter to the existing loopback reconstruction API. No model lifecycle changes.
type Job = { device: string; state: string; progressPercent: number; error?: string; controller: AbortController };
export class RemoteGeneration {
  private photos = new Map<string, Map<string, { file: File; expires: number }>>();
  private jobs = new Map<string, Job>();
  // A timeout can occur after the backend accepted a job. Never retry that POST blindly.
  private submission: 'idle' | 'submitting' | 'unknown' = 'idle';
  private base: string;
  constructor(base = 'http://127.0.0.1:8765') { this.base = base; }
  remember(device: string, transfer: string, file: File): void {
    this.prune();
    const photos = this.photos.get(device) || new Map();
    photos.set(transfer, { file, expires: Date.now() + 600000 });
    this.photos.set(device, photos);
    // Native intake already owns the originals; keep only a bounded recent generation batch.
    while ([...this.photos.values()].reduce((sum, items) => sum + [...items.values()].reduce((n, item) => n + item.file.size, 0), 0) > 64 * 1024 * 1024 || photos.size > 20) {
      const oldest = [...this.photos].flatMap(([owner, items]) => [...items].map(([id, item]) => ({ owner, id, expires: item.expires }))).sort((a, b) => a.expires - b.expires)[0];
      if (!oldest) break;
      this.photos.get(oldest.owner)?.delete(oldest.id);
    }
  }
  private prune(): void {
    for (const [device, photos] of this.photos) {
      for (const [id, item] of photos) if (item.expires < Date.now()) photos.delete(id);
      if (!photos.size) this.photos.delete(device);
    }
  }
  forget(device: string): void {
    this.photos.delete(device);
    // Revoking a phone does not cancel its backend job or release generation admission.
    for (const [id, job] of this.jobs) if (job.device === device && ['completed', 'failed'].includes(job.state)) this.jobs.delete(id);
  }
  stop(): void { for (const job of this.jobs.values()) job.controller.abort(); this.jobs.clear(); this.photos.clear(); }
  async start(device: string, value: { transfers?: unknown }): Promise<{ jobId: string }> {
    this.prune();
    if (!Array.isArray(value.transfers) || !value.transfers.length || value.transfers.length > 20 || value.transfers.some(id => typeof id !== 'string')) throw new Error('Choose 1–20 verified photos from this phone.');
    if (new Set(value.transfers).size !== value.transfers.length) throw new Error('Each photo must be selected only once.');
    const files = value.transfers.map(id => this.photos.get(device)?.get(id)?.file);
    if (files.some(file => !file)) throw new Error('Photos expired or are unavailable. Transfer the selected photos again.');
    if (this.submission !== 'idle' || [...this.jobs.values()].some(job => ['running', 'unknown'].includes(job.state))) throw new Error('A Companion generation is running or its outcome is unknown. Check the desktop before starting another job.');
    if (this.jobs.size >= 32) throw new Error('Companion job limit reached. Reconnect the desktop to clear old job records.');
    const body = new FormData();
    const multiple = files.length > 1;
    for (const file of files) body.append(multiple ? 'images' : 'image', file!, file!.name);
    body.append('steps', '40'); body.append('octree_res', '256'); body.append('generate_texture', 'false');
    if (multiple) body.append('input_kind', 'photos');
    this.submission = 'submitting';
    try {
      const response = await fetch(`${this.base}/${multiple ? 'reconstruct' : 'generate'}`, { method: 'POST', body, signal: AbortSignal.timeout(60000) });
      const result = await response.json();
      if (!response.ok) {
        // A well-formed client rejection is definitive; a server failure may follow admission.
        if (response.status >= 400 && response.status < 500) this.submission = 'idle';
        throw new Error(typeof result.detail === 'string' ? result.detail : result.error || `Desktop rejected generation (${response.status}).`);
      }
      if (typeof result.job_id !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(result.job_id)) throw new Error('Desktop did not return a real job ID.');
      const job: Job = { device, state: 'running', progressPercent: 0, controller: new AbortController() };
      this.jobs.set(result.job_id, job);
      this.submission = 'idle';
      void this.watch(result.job_id, job);
      return { jobId: result.job_id };
    } catch (error) {
      if (this.submission !== 'idle') {
        this.submission = 'unknown';
        throw new Error('Generation submission outcome is unknown. Check the desktop; this request will not be submitted again automatically.', { cause: error });
      }
      throw error;
    }
  }
  status(device: string, id: string): { jobId: string; state: string; progressPercent: number; error?: string } {
    const job = this.jobs.get(id);
    if (!job || job.device !== device) throw new Error('Job is unavailable for this phone. Check the desktop before starting another generation.');
    return { jobId: id, state: job.state, progressPercent: job.progressPercent, error: job.error };
  }
  private async watch(id: string, job: Job): Promise<void> {
    try {
      const response = await fetch(`${this.base}/status/${encodeURIComponent(id)}`, { signal: job.controller.signal });
      if (!response.ok || !response.body) throw new Error('Desktop progress stream unavailable. Check the desktop.');
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += value;
          let end: number;
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const event = buffer.slice(0, end); buffer = buffer.slice(end + 2);
            for (const line of event.split('\n')) {
              if (!line.startsWith('data: ')) continue;
              const data = JSON.parse(line.slice(6));
              if (Number.isFinite(data.progress)) job.progressPercent = Math.max(0, Math.min(100, data.progress * 100));
              if (data.done) { job.state = data.error ? 'failed' : 'completed'; job.error = data.error ? String(data.error) : undefined; return; }
            }
          }
          if (buffer.length > 1024 * 1024) throw new Error('Invalid desktop progress stream.');
        }
        throw new Error('Progress disconnected. Check the desktop before starting another job.');
      } finally { await reader.cancel().catch(() => {}); }
    } catch (error) {
      if (!job.controller.signal.aborted) { job.state = 'unknown'; job.error = error instanceof Error ? error.message : 'Progress unavailable.'; }
    }
  }
}
