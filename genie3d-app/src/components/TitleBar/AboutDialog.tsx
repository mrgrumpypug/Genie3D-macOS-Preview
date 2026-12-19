import { Fragment, useLayoutEffect, useRef, useState } from 'react';
import { getVersion } from '@tauri-apps/api/app';
import { isTauri } from '@tauri-apps/api/core';
import { productName, version } from '../../../src-tauri/tauri.conf.json';
import { BrandMark } from '../BrandMark';

const shortcuts = [
  ['Project Hub', 'Ctrl+B'],
  ['Open Project', 'Ctrl+O'],
  ['New Project', 'Ctrl+N'],
  ['Save Project', 'Ctrl+S'],
  ['Save Project As', 'Ctrl+Shift+S'],
  ['Settings', 'Ctrl+,'],
  ['Developer Tools', 'Ctrl+Shift+D'],
];

export function AboutDialog({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [appVersion, setAppVersion] = useState(version);

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    if (isTauri()) void getVersion().then(setAppVersion).catch(() => { /* use the build version */ });

    // Keep shortcuts (particularly the cutter's Escape handler) inside this dialog.
    const handleKey = (event: KeyboardEvent) => {
      event.stopPropagation();
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKey, true);
    return () => {
      window.removeEventListener('keydown', handleKey, true);
      element.close();
    };
  }, [onClose]);

  return (
    <dialog ref={dialog} aria-label="About Genie3D" className="titlebar-about popup-glass-surface"
      onCancel={onClose} onClick={event => {
        if (event.target !== event.currentTarget) return;
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
        if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) onClose();
      }}>
      <header>
        <BrandMark variant="shaded" size={36} />
        <div>
          <h2>{productName}</h2>
          <p>Local Photo-to-3D Studio · v{appVersion}</p>
        </div>
      </header>
      <section>
        <h3>Keyboard Shortcuts</h3>
        <dl>
          {shortcuts.map(([label, shortcut]) => (
            <Fragment key={label}>
              <dt>{label}</dt>
              <dd className="titlebar-shortcut">{shortcut}</dd>
            </Fragment>
          ))}
        </dl>
      </section>
      <button type="button" className="liquid-glass-btn" onClick={onClose}>Close</button>
    </dialog>
  );
}
