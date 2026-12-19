import { autoSelectSubject, reselectSubject } from '../../components/multiImageSubjectSelection';
import type { ReviewImage } from './batchReviewModel';
import { cropSheet, validateSheetSubject } from './batchSheets';

/** One selection at a time; small reviews retain bounded Files, large sets spill to OPFS. */
export class BatchSubjectPreparation {
  private images: ReviewImage[] = [];
  private enabled = false;
  private disposed = false;
  private blocked = false;
  private running: Promise<void> | null = null;
  private pumping = false;
  private finished = new Set<string>();
  private priority: string | null = null;
  private forced = new Set<string>();
  private lassos = new Map<string, { polygon: Array<[number, number]>; box: [number, number, number, number] }>();
  private retainedBytes = 0;
  private controller = new AbortController();
  private root?: FileSystemDirectoryHandle;
  private directory?: FileSystemDirectoryHandle;
  private id: string;
  private update: (id: string, patch: Partial<ReviewImage>) => void;
  private select: typeof autoSelectSubject;
  private save: (id: string, file: File) => Promise<File>;
  constructor(id: string, update: (id: string, patch: Partial<ReviewImage>) => void,
    select = autoSelectSubject, save?: (id: string, file: File) => Promise<File>) {
    this.id = id; this.update = update; this.select = select;
    this.save = save ?? (async (id, file) => {
      // Fusion-sized reviews use the same inexpensive File retention as Fusion.
      // Larger collections still spill to OPFS; this cap also bounds retries.
      if (this.images.length <= 20 && this.retainedBytes + file.size <= 32 * 1024 * 1024) {
        this.retainedBytes += file.size;
        return file;
      }
      this.root ??= await navigator.storage.getDirectory();
      this.directory ??= await this.root.getDirectoryHandle(`genie-batch-${this.id}`, { create: true });
      const handle = await this.directory.getFileHandle(`${id}.png`, { create: true });
      const writable = await handle.createWritable();
      try { await writable.write(file); await writable.close(); }
      catch (error) { await writable.abort().catch(() => {}); throw error; }
      const stored = await handle.getFile();
      return new File([stored], file.name, { type: file.type, lastModified: file.lastModified });
    });
  }
  sync(images: ReviewImage[], enabled: boolean) {
    this.images = images; this.enabled = enabled;
    if (this.blocked && !images.some(image => image.included && image.selectionError?.includes('Preparation paused'))) this.blocked = false;
    this.kick();
  }
  retry(id: string, lasso?: { polygon: Array<[number, number]>; box: [number, number, number, number] }) {
    this.blocked = false;
    this.finished.delete(id);
    this.priority = id;
    this.forced.add(id);
    if (lasso) this.lassos.set(id, lasso);
    else this.lassos.delete(id);
    this.images = this.images.map(image => image.id === id ? { ...image, preparedFile: undefined, selectionStatus: undefined, selectionError: undefined } : image);
    this.update(id, { preparedFile: undefined, selectionStatus: undefined, selectionError: undefined });
    this.kick();
  }
  reselect(id: string, polygon: Array<[number, number]>, box: [number, number, number, number]) {
    this.retry(id, { polygon, box });
  }
  private kick() {
    if (this.pumping || this.disposed || !this.enabled || this.blocked) return;
    this.pumping = true;
    this.running = this.run().finally(() => { this.pumping = false; this.running = null; });
  }
  private async run() {
    while (this.enabled && !this.disposed && !this.blocked) {
      const eligible = (item: ReviewImage) => item.included && !item.preparedFile && item.selectionStatus !== 'error' && !this.finished.has(item.id);
      const image = this.images.find(item => item.id === this.priority && eligible(item)) ?? this.images.find(eligible);
      if (!image) return;
      if (this.priority === image.id) this.priority = null;
      this.finished.add(image.id);
      this.update(image.id, { selectionStatus: 'selecting', selectionError: undefined });
      try {
        let source = image.file;
        if (image.sheet && (image.bounds || image.sheet.normalize) && !image.cropped) {
          source = await this.save(`${image.id}-source`, await cropSheet(image.sheet, image.bounds ?? [0, 0, image.sheet.width, image.sheet.height], this.controller.signal));
          if (!this.disposed) this.update(image.id, { file: source, cropped: true });
        }
        const lasso = this.lassos.get(image.id);
        this.lassos.delete(image.id);
        const force = this.forced.delete(image.id);
        const selected = lasso
          ? await reselectSubject(source, lasso.polygon, lasso.box, this.controller.signal)
          : await this.select(source, this.controller.signal, force);
        this.controller.signal.throwIfAborted();
        if (image.sheet) {
          const box = image.bounds ?? [0, 0, image.sheet.width, image.sheet.height];
          await validateSheetSubject(selected, box[2]-box[0], box[3]-box[1], this.controller.signal);
        }
        const preparedFile = await this.save(image.id, selected);
        if (!this.disposed) this.update(image.id, { preparedFile, selectionStatus: 'ready' });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.blocked = /\b(409|429|503)\b|out of memory|memory reserve|quota|disk full/i.test(message);
        if (!this.disposed) this.update(image.id, { selectionStatus: 'error', selectionError: this.blocked ? `${message} Preparation paused; free resources, then retry.` : message });
      }
    }
  }
  async dispose() {
    this.disposed = true; this.enabled = false; this.controller.abort();
    await this.running;
    // Only this draft's private directory is removed; original inputs are untouched.
    await this.root?.removeEntry(`genie-batch-${this.id}`, { recursive: true }).catch(() => {});
  }
}
