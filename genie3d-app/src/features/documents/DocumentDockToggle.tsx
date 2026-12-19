import { useDevStore } from '../../store/useDevStore';
import { useDocumentDock } from './store';
import { SidePanelIcon } from '../../components/Shell/SidePanelIcon';
import './documentDockToggle.css';

/** One persistent hide/show control beside the native window controls. */
export function DocumentDockToggle() {
  const enabled = useDevStore(state => state.experimentalDocumentDock);
  const visible = useDocumentDock(state => state.visible);
  const hasDocuments = useDocumentDock(state => Boolean(state.tabs.length || state.closed.length));
  if (!enabled || (!visible && !hasDocuments)) return null;
  const label = visible ? 'Hide document dock, keep tabs open' : 'Show document dock';
  return <button type="button" className={`titlebar-underlay-toggle document-dock-titlebar-toggle${visible ? ' active' : ''}`} aria-label={label}
    title={visible ? 'Hide document dock' : 'Show document dock'} data-tooltip={visible ? 'Hide document dock' : 'Show document dock'} aria-expanded={visible} aria-controls="document-dock"
    onPointerDown={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()}
    onDoubleClick={event => event.stopPropagation()} onClick={() => {
      const state = useDocumentDock.getState();
      if (state.visible) state.hide(); else state.reveal();
    }}>
    <SidePanelIcon isOpen={visible} size={17} style={{ transform: 'scaleX(-1)' }} />
  </button>;
}
