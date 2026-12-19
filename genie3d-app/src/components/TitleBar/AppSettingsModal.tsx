import React, { useEffect, useState } from 'react';
import {
  isDesktopNotificationsEnabled,
  isNotificationSoundMuted,
  playCompletionDing,
  setDesktopNotificationsEnabled,
  setNotificationSoundMuted,
} from '../../utils/notificationSound';
import { sendDesktopNotification } from '../../features/notifications/useNotificationsStore';

interface AppSettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

interface SwitchRowProps {
  id: string;
  label: string;
  description: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}

const SwitchRow: React.FC<SwitchRowProps> = ({ id, label, description, checked, onChange }) => (
  <div
    style={{
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 16,
      padding: '10px 0',
    }}
  >
    <div style={{ minWidth: 0 }}>
      <label
        htmlFor={id}
        style={{ display: 'block', fontSize: 13, fontWeight: 500, color: 'var(--text-primary)', cursor: 'pointer' }}
      >
        {label}
      </label>
      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2, lineHeight: 1.4 }}>
        {description}
      </div>
    </div>
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      style={{
        position: 'relative',
        width: 38,
        height: 22,
        flexShrink: 0,
        borderRadius: 9999,
        border: checked ? '1px solid rgba(147, 197, 253, 0.45)' : '1px solid rgba(255, 255, 255, 0.16)',
        background: checked ? 'rgba(59, 130, 246, 0.42)' : 'rgba(255, 255, 255, 0.08)',
        cursor: 'pointer',
        padding: 0,
        transition: 'background 160ms ease, border-color 160ms ease',
      }}
    >
      <span
        style={{
          position: 'absolute',
          top: 2,
          left: checked ? 18 : 2,
          width: 16,
          height: 16,
          borderRadius: '50%',
          background: '#F8FAFC',
          boxShadow: '0 1px 3px rgba(0, 0, 0, 0.35)',
          transition: 'left 160ms cubic-bezier(0.2, 0.8, 0.2, 1)',
        }}
      />
    </button>
  </div>
);

export const AppSettingsModal: React.FC<AppSettingsModalProps> = ({ isOpen, onClose }) => {
  const [desktopEnabled, setDesktopEnabled] = useState(() => isDesktopNotificationsEnabled());
  const [soundEnabled, setSoundEnabled] = useState(() => !isNotificationSoundMuted());

  useEffect(() => {
    if (!isOpen) return;
    setDesktopEnabled(isDesktopNotificationsEnabled());
    setSoundEnabled(!isNotificationSoundMuted());

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handleToggleDesktop = (next: boolean) => {
    setDesktopEnabled(next);
    setDesktopNotificationsEnabled(next);
  };

  const handleToggleSound = (next: boolean) => {
    setSoundEnabled(next);
    setNotificationSoundMuted(!next);
  };

  const handleTestNotification = () => {
    void playCompletionDing({ force: true });
    void sendDesktopNotification(
      'Genie3D Preview Alpha',
      'Test notification — project completion alert.',
      'settings-test',
      { force: true },
    );
  };

  return (
    <div
      role="presentation"
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 11000,
        display: 'grid',
        placeItems: 'center',
        padding: 20,
        background: 'rgba(3, 5, 12, 0.45)',
        backdropFilter: 'blur(4px)',
        WebkitBackdropFilter: 'blur(4px)',
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        className="liquid-glass-surface"
        onClick={(e) => e.stopPropagation()}
        style={{
          width: 'min(420px, 100%)',
          borderRadius: 16,
          padding: 20,
          color: 'var(--text-primary)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            paddingBottom: 12,
            borderBottom: '1px solid rgba(255, 255, 255, 0.1)',
          }}
        >
          <h2 style={{ fontSize: 15, fontWeight: 600, color: 'var(--white)', margin: 0 }}>Settings</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            style={{
              background: 'transparent',
              border: 0,
              borderRadius: 6,
              padding: '4px 8px',
              fontSize: 12,
              color: 'var(--text-muted)',
              cursor: 'pointer',
            }}
          >
            Close
          </button>
        </div>

        <div style={{ marginTop: 14 }}>
          <div
            style={{
              fontSize: 11,
              fontWeight: 600,
              letterSpacing: '0.04em',
              textTransform: 'uppercase',
              color: 'var(--titlebar-fg)',
              marginBottom: 4,
            }}
          >
            Notifications
          </div>

          <SwitchRow
            id="settings-windows-push"
            label="Windows push notifications"
            description="Show native Windows alerts when 3D generation or batch runs finish."
            checked={desktopEnabled}
            onChange={handleToggleDesktop}
          />

          <SwitchRow
            id="settings-completion-sound"
            label="Completion sound"
            description="Play a gentle chime when a generation or scheduled job completes."
            checked={soundEnabled}
            onChange={handleToggleSound}
          />

          <div
            style={{
              display: 'flex',
              justifyContent: 'flex-start',
              marginTop: 10,
              paddingTop: 12,
              borderTop: '1px solid rgba(255, 255, 255, 0.08)',
            }}
          >
            <button
              type="button"
              onClick={handleTestNotification}
              style={{
                background: 'rgba(255, 255, 255, 0.06)',
                border: '1px solid rgba(255, 255, 255, 0.12)',
                borderRadius: 8,
                padding: '6px 12px',
                fontSize: 12,
                color: 'var(--text-primary)',
                cursor: 'pointer',
              }}
            >
              Test notification
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
