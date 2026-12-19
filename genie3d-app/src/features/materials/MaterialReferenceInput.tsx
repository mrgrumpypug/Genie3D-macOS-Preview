import { useEffect, useId, useRef, useState } from 'react';
import { useMediaLibraryStore } from '../../store/useMediaLibraryStore';
import { mediaLibraryFileUrl } from '../../store/mediaLibraryTransport';
import { MEDIA_LIBRARY_DRAG_TYPE, listenForMediaDragReset, parseMediaDragIds } from '../../components/mediaLibraryInteractions';

interface Props {
  value?: File;
  disabled: boolean;
  onChange: (file: File) => void;
  onLoadingChange: (loading: boolean) => void;
}

/** Reference intake is local to Materials: it never loads a project or changes library selection. */
export function MaterialReferenceInput({ value, disabled, onChange, onLoadingChange }: Props) {
  const items = useMediaLibraryStore(state => state.items);
  const libraryLoading = useMediaLibraryStore(state => state.isLoading);
  const libraryError = useMediaLibraryStore(state => state.error);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [hover, setHover] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const labelId = useId();
  const libraryId = useId();

  useEffect(() => {
    if (!value) { setPreview(''); return; }
    const url = URL.createObjectURL(value);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [value]);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => listenForMediaDragReset(window, () => setHover(false)), []);

  const choose = async (read: (signal: AbortSignal) => Promise<File | undefined>) => {
    if (disabled) return;
    request.current?.abort();
    const controller = new AbortController(); request.current = controller;
    setLoading(true); onLoadingChange(true); setError('');
    try {
      const file = await read(controller.signal);
      if (controller.signal.aborted) return;
      if (!file) throw new Error('Choose one reference image.');
      // Decode the bytes, including files with missing/generic MIME types, before replacing a usable reference.
      const url = URL.createObjectURL(file);
      try {
        const image = new Image(); image.src = url;
        await image.decode();
        if (!image.naturalWidth || !image.naturalHeight) throw new Error('Empty image');
      } catch { throw new Error('This file could not be read as an image. Choose a PNG, JPEG or WebP image.'); }
      finally { URL.revokeObjectURL(url); }
      if (controller.signal.aborted) return;
      onChange(file); setLibraryOpen(false);
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (request.current === controller && !controller.signal.aborted) {
        setLoading(false); onLoadingChange(false); request.current = null;
      }
    }
  };

  const fromLibrary = (ids: string[]) => choose(async () => {
    if (ids.length !== 1) throw new Error('Drop one reference image at a time.');
    return (await useMediaLibraryStore.getState().filesForIds(ids))[0];
  });

  const drop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault(); event.stopPropagation(); setHover(false);
    if (disabled) return;
    const transfer = event.dataTransfer;
    if (transfer.types.includes(MEDIA_LIBRARY_DRAG_TYPE)) {
      void fromLibrary(parseMediaDragIds(transfer.getData(MEDIA_LIBRARY_DRAG_TYPE))); return;
    }
    const files = Array.from(transfer.files);
    if (files.length) {
      void choose(async () => {
        if (files.length !== 1) throw new Error('Drop one reference image at a time.');
        return files[0];
      }); return;
    }
    // Browsers may supply only a URL/HTML image rather than a File. Never navigate to dropped content.
    const html = transfer.getData('text/html');
    const imageUrl = html ? new DOMParser().parseFromString(html, 'text/html').querySelector('img')?.getAttribute('src') : undefined;
    const uri = transfer.getData('text/uri-list').split(/\r?\n/).map(line => line.trim()).find(line => line && !line.startsWith('#'));
    const source = [imageUrl, uri, transfer.getData('text/plain').trim()]
      .find(value => value && /^(https?:|data:image\/|blob:)/i.test(value));
    void choose(async signal => {
      if (!source || !/^(https?:|data:image\/|blob:)/i.test(source)) throw new Error('Drop an image file or an image from your browser.');
      try {
        const response = await fetch(source, { signal, credentials: 'omit' });
        if (!response.ok) throw new Error('Image download failed');
        const blob = await response.blob();
        return new File([blob], 'Browser image', { type: blob.type });
      } catch {
        throw new Error('This website does not allow its image to be read. Save the image, then drop the saved file here.');
      }
    });
  };

  return <section className="material-reference" aria-labelledby={labelId}>
    <span id={labelId}>Reference image</span>
    <input ref={input} type="file" accept="image/*" hidden aria-label="Choose reference image file" disabled={disabled}
      onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void choose(async () => file); }} />
    <div className={`material-reference-drop${hover ? ' is-dragging' : ''}`} role="group" aria-label="Reference image drop area" aria-disabled={disabled}
      onDragOver={event => {
        event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = disabled ? 'none' : 'copy'; setHover(!disabled);
      }}
      onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setHover(false);
      }} onDrop={drop}>
      {preview && <img src={preview} alt="Selected reference" draggable={false} />}
      <span className="material-reference-name">{value?.name ?? 'Drop a reference image here'}</span>
      <span className="material-reference-hint">From Media Library, your browser or files</span>
    </div>
    <div className="material-editor-row">
      <button type="button" disabled={disabled} onClick={() => input.current?.click()}>Choose file</button>
      <button type="button" disabled={disabled} aria-expanded={libraryOpen} aria-controls={libraryId} onClick={() => {
        if (!libraryOpen) void useMediaLibraryStore.getState().refresh();
        setLibraryOpen(open => !open);
      }}>Media Library</button>
    </div>
    {loading && <p role="status">Reading reference image…</p>}
    {error && <p role="alert" className="material-error">{error}</p>}
    {libraryOpen && <div id={libraryId} className="material-reference-library" onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setLibraryOpen(false); }
    }}>
      <label>Search Media Library<input type="search" value={query} onChange={event => setQuery(event.target.value)} /></label>
      {libraryLoading && <p role="status">Loading Media Library…</p>}
      {libraryError && <p role="alert" className="material-error">{libraryError}</p>}
      {!libraryLoading && !libraryError && !items.length && <p>No images in Media Library yet.</p>}
      {items.length > 0 && !items.some(item => item.name.toLowerCase().includes(query.toLowerCase())) && <p>No matching images.</p>}
      <div className="material-reference-grid">{items.filter(item => item.name.toLowerCase().includes(query.toLowerCase())).map(item =>
        <button key={item.id} type="button" disabled={disabled} title={item.name} aria-label={`Use ${item.name} as reference`}
          onClick={() => void fromLibrary([item.id])}>
          <img src={mediaLibraryFileUrl(item.name)} alt="" loading="lazy" draggable={false} /><span>{item.name}</span>
        </button>)}</div>
    </div>}
  </section>;
}
