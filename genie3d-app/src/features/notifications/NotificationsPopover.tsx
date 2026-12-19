import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { formatRelativeTime, type AppNotification } from './notificationsApi';
import { useNotificationsStore } from './useNotificationsStore';
import './notifications.css';

export function NotificationsPopover({
  open,
  anchorRef,
  onClose,
  onOpenScheduled,
}: {
  open: boolean;
  anchorRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onOpenScheduled: () => void;
}) {
  const items = useNotificationsStore(state => state.items);
  const unreadCount = useNotificationsStore(state => state.unreadCount);
  const unsupported = useNotificationsStore(state => state.unsupported);
  const markRead = useNotificationsStore(state => state.markRead);
  const markAllRead = useNotificationsStore(state => state.markAllRead);
  const remove = useNotificationsStore(state => state.remove);
  const clear = useNotificationsStore(state => state.clear);

  const popoverRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ top: 52, left: 12 });

  useLayoutEffect(() => {
    if (!open) return;
    const updatePosition = () => {
      const rect = anchorRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.min(320, window.innerWidth - 24);
      const left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12));
      const top = Math.min(rect.bottom + 8, window.innerHeight - 120);
      setPosition({ top, left });
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    return () => window.removeEventListener('resize', updatePosition);
  }, [open, anchorRef]);

  useEffect(() => {
    if (!open) return;
    popoverRef.current?.focus();
    const handlePointerDown = (event: PointerEvent) => {
      const node = event.target as Node;
      if (!popoverRef.current?.contains(node) && !anchorRef.current?.contains(node)) {
        onClose();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        anchorRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open, onClose, anchorRef]);

  if (!open) return null;

  const activateItem = (item: AppNotification) => {
    if (!item.read) {
      void markRead(item.id);
    }
    if (item.action_kind === 'open_batch' && item.action_target) {
      window.dispatchEvent(new CustomEvent('genie:open-batch', { detail: item.action_target }));
      onClose();
    } else if (item.action_kind === 'open_project' && item.action_target) {
      window.dispatchEvent(new CustomEvent('genie:open-saved-project', { detail: item.action_target }));
      onClose();
    } else if (item.action_kind === 'open_schedule') {
      onOpenScheduled();
      onClose();
    }
  };

  return createPortal(
    <div
      ref={popoverRef}
      className="popup-glass-surface notifications-popover"
      role="dialog"
      aria-label="Notifications"
      tabIndex={-1}
      style={{ top: position.top, left: position.left }}
    >
      <header className="notifications-popover-header">
        <span className="notifications-popover-title">Notifications</span>
        <div className="notifications-popover-actions">
          {unreadCount > 0 && (
            <button type="button" className="notifications-text-btn" onClick={() => void markAllRead()}>
              Mark read
            </button>
          )}
          {items.length > 0 && (
            <button type="button" className="notifications-text-btn" onClick={() => void clear(false)}>
              Clear
            </button>
          )}
        </div>
      </header>
      <div className="notifications-list">
        {items.length === 0 ? (
          <div className="notifications-empty">
            {unsupported ? 'Restart backend to enable notifications' : 'No notifications'}
          </div>
        ) : (
          items.map(item => (
            <div key={item.id} className={`notifications-row${item.read ? ' is-read' : ''}`}>
              <button
                type="button"
                className="notifications-row-main"
                onClick={() => activateItem(item)}
              >
                <span
                  className={`notifications-dot${item.read ? '' : ' is-unread'} is-${item.severity}`}
                  aria-hidden="true"
                />
                <span className="notifications-row-body">
                  <span className="notifications-row-top">
                    <span className="notifications-row-title">{item.title}</span>
                    <span className="notifications-row-time">{formatRelativeTime(item.created_at)}</span>
                  </span>
                  {item.message && <span className="notifications-row-message">{item.message}</span>}
                </span>
              </button>
              <button
                type="button"
                className="notifications-row-remove"
                aria-label={`Dismiss ${item.title}`}
                onClick={event => {
                  event.stopPropagation();
                  void remove(item.id);
                }}
              >
                ×
              </button>
            </div>
          ))
        )}
      </div>
    </div>,
    document.body,
  );
}
