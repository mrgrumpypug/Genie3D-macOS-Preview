import React from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useProjectStore, type SlicerInfo } from '../../../store/useProjectStore';
import { getSlicerBranding } from '../slicerBranding';
import { SlicerSetup } from '../SlicerSetup';

interface SendToSlicerPaneProps {
  onClose: () => void;
  onLaunchSlicer: (slicer: SlicerInfo) => void;
}

export const SendToSlicerPane: React.FC<SendToSlicerPaneProps> = ({ onClose, onLaunchSlicer }) => {
  const {
    slicers,
    selectedSlicerId,
    setSelectedSlicer,
    rememberSlicerChoice,
    setRememberSlicerChoice,
    autoLevelMesh,
    slicerUnits,
    setExportOption,
    isExporting,
    isDetectingSlicers, refreshSlicers,
  } = useProjectStore();

  const [hoveredSlicerId, setHoveredSlicerId] = React.useState<string | null>(null);
  const [isExportSettingsOpen, setIsExportSettingsOpen] = React.useState<boolean>(false);
  const settingsCardRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => { void refreshSlicers(); }, [refreshSlicers]);

  const selectedSlicer = slicers.find((s) => s.id === selectedSlicerId) || slicers[0];

  if (!selectedSlicer) return <div className="save-export-form" role="status">No slicers available. Reopen this panel to try again.</div>;

  const handleLaunch = () => {
    if (selectedSlicer) {
      onLaunchSlicer(selectedSlicer);
    }
  };

  const handleToggleExportSettings = () => {
    setIsExportSettingsOpen((prev) => {
      const next = !prev;
      if (next) {
        setTimeout(() => {
          settingsCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }, 120);
      }
      return next;
    });
  };

  const selectedBranding = getSlicerBranding(selectedSlicer.id);

  return (
    <div className="save-export-send">
      <div className="save-export-send-body slicer-body">
        <header>
          <h2>Send to Slicer</h2>
          <p>Export your model and launch your preferred slicer. Genie 3D will prepare the file and open it in the detected application.</p>
        </header>

        {/* CHOOSE A SLICER Grid */}
        <div>
          <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: '0.8px', color: '#94A3B8', textTransform: 'uppercase', marginBottom: 12 }}>
            Choose A Slicer
          </div>

          <div className="slicer-grid">
            {slicers.map((slicer) => {
              const isSelected = selectedSlicerId === slicer.id;
              const isHovered = hoveredSlicerId === slicer.id;
              const branding = getSlicerBranding(slicer.id);

              return (
                <div
                  key={slicer.id}
                  role="radio"
                  aria-checked={isSelected}
                  tabIndex={0}
                  onKeyDown={event => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      setSelectedSlicer(slicer.id);
                    }
                  }}
                  onClick={() => setSelectedSlicer(slicer.id)}
                  onMouseEnter={() => setHoveredSlicerId(slicer.id)}
                  onMouseLeave={() => setHoveredSlicerId(null)}
                  style={{
                    position: 'relative',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    borderRadius: 12,
                    background: isSelected
                      ? branding.selectedBackground
                      : isHovered
                      ? branding.hoverBackground
                      : branding.idleBackground,
                    border: isSelected
                      ? `2px solid ${branding.selectedBorder}`
                      : isHovered
                      ? `1.5px solid ${branding.hoverBorder}`
                      : `1px solid ${branding.idleBorder}`,
                    cursor: 'pointer',
                    transition: 'all 0.2s cubic-bezier(0.4, 0, 0.2, 1)',
                    boxShadow: isSelected
                      ? `${branding.glowShadow}, 0 8px 24px rgba(0, 0, 0, 0.45)`
                      : isHovered
                      ? '0 4px 16px rgba(0, 0, 0, 0.35)'
                      : 'none',
                    transform: isSelected ? 'scale(1.02)' : isHovered ? 'scale(1.01)' : 'scale(1)',
                  }}
                >
                  {/* Radio selection circle top right */}
                  <div
                    style={{
                      position: 'absolute',
                      top: 10,
                      right: 10,
                      width: 16,
                      height: 16,
                      borderRadius: '50%',
                      border: isSelected
                        ? `2px solid ${branding.brandColor}`
                        : '1.5px solid rgba(100, 116, 139, 0.45)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      background: isSelected ? `${branding.brandColor}22` : 'rgba(15, 23, 42, 0.6)',
                      boxShadow: isSelected ? `0 0 8px ${branding.brandColor}66` : 'none',
                      transition: 'all 0.2s ease',
                    }}
                  >
                    {isSelected && (
                      <div
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: '50%',
                          background: branding.brandColor,
                        }}
                      />
                    )}
                  </div>

                  {/* Slicer logo container */}
                  <div
                    style={{
                      width: 48,
                      height: 48,
                      borderRadius: 12,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      marginBottom: 10,
                      background: isSelected
                        ? 'rgba(255, 255, 255, 0.08)'
                        : 'rgba(255, 255, 255, 0.03)',
                      border: isSelected
                        ? `1px solid ${branding.brandColor}55`
                        : '1px solid rgba(255, 255, 255, 0.06)',
                      boxShadow: isSelected ? `0 4px 12px ${branding.brandColor}22` : 'none',
                      transition: 'all 0.2s ease',
                    }}
                  >
                    {branding.renderLogo(34)}
                  </div>

                  {/* Slicer name */}
                  <div
                    style={{
                      fontSize: 13,
                      fontWeight: 600,
                      color: isSelected ? '#FFFFFF' : '#F1F5F9',
                      textAlign: 'center',
                      marginBottom: 10,
                      letterSpacing: '-0.1px',
                    }}
                  >
                    {slicer.name}
                  </div>

                  {/* Status pill: Installed / Not installed */}
                  {slicer.installed ? (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 5,
                        padding: '3px 5px',
                        whiteSpace: 'nowrap',
                        borderRadius: 14,
                        background: 'rgba(16, 185, 129, 0.12)',
                        border: '1px solid rgba(16, 185, 129, 0.45)',
                        color: '#34D399',
                        fontSize: 10.5,
                        fontWeight: 600,
                      }}
                    >
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3">
                        <polyline points="20 6 9 17 4 12" />
                      </svg>
                      <span>Installed</span>
                    </div>
                  ) : (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 5,
                        padding: '3px 5px',
                        whiteSpace: 'nowrap',
                        borderRadius: 14,
                        background: 'rgba(51, 65, 85, 0.3)',
                        border: '1px solid rgba(71, 85, 105, 0.4)',
                        color: '#94A3B8',
                        fontSize: 10.5,
                        fontWeight: 500,
                      }}
                    >
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                        <polyline points="7 10 12 15 17 10" />
                        <line x1="12" y1="15" x2="12" y2="3" />
                      </svg>
                      <span>Not detected</span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        <SlicerSetup key={selectedSlicer.id} slicer={selectedSlicer} busy={isExporting} />

        {/* Info Callout */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: '11px 14px',
            background: 'rgba(15, 23, 42, 0.45)',
            borderRadius: 10,
            border: '1px solid rgba(51, 65, 85, 0.4)',
            flexShrink: 0,
          }}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#60A5FA" strokeWidth="2" style={{ flexShrink: 0 }}>
            <circle cx="12" cy="12" r="10" />
            <line x1="12" y1="16" x2="12" y2="12" />
            <line x1="12" y1="8" x2="12.01" y2="8" />
          </svg>
          <span style={{ fontSize: 13, color: '#CBD5E1' }}>
            {selectedSlicer.preferred_format === 'stl'
              ? 'STL files have no unit label. Check the dimensions in your slicer before printing.'
              : 'Check the model size, orientation and printer profile in your slicer before printing.'}
          </span>
        </div>

        {/* EXPORT SETTINGS (Collapsible) */}
        <div
          ref={settingsCardRef}
          style={{
            borderRadius: 10,
            background: 'rgba(15, 23, 42, 0.45)',
            border: isExportSettingsOpen ? '1px solid rgba(59, 130, 246, 0.4)' : '1px solid rgba(51, 65, 85, 0.45)',
            overflow: 'hidden',
            flexShrink: 0,
            transition: 'border-color 0.2s ease',
          }}
        >
          <button
            type="button"
            onClick={handleToggleExportSettings}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '10px 14px',
              background: isExportSettingsOpen ? 'rgba(30, 41, 59, 0.5)' : 'transparent',
              border: 'none',
              cursor: 'pointer',
              textAlign: 'left',
              userSelect: 'none',
              transition: 'background 0.15s ease',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = isExportSettingsOpen
                ? 'rgba(51, 65, 85, 0.55)'
                : 'rgba(30, 41, 59, 0.35)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = isExportSettingsOpen
                ? 'rgba(30, 41, 59, 0.5)'
                : 'transparent';
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  letterSpacing: '0.8px',
                  color: '#94A3B8',
                  textTransform: 'uppercase',
                }}
              >
                Export Settings
              </span>
              <span
                style={{
                  fontSize: 10,
                  fontWeight: 600,
                  padding: '1.5px 7px',
                  borderRadius: 5,
                  background: 'rgba(59, 130, 246, 0.14)',
                  color: '#93C5FD',
                  border: '1px solid rgba(59, 130, 246, 0.28)',
                  letterSpacing: '0.4px',
                }}
              >
                {selectedSlicer.preferred_format.toUpperCase()} • {slicerUnits.toUpperCase()}
              </span>
            </div>
            <motion.div
              animate={{ rotate: isExportSettingsOpen ? 180 : 0 }}
              transition={{ duration: 0.2 }}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#94A3B8',
                width: 20,
                height: 20,
              }}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="6 9 12 15 18 9" />
              </svg>
            </motion.div>
          </button>

          <AnimatePresence initial={false}>
            {isExportSettingsOpen && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                style={{ overflow: 'hidden' }}
              >
                <div style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: 16 }}>
                  {/* Output format */}
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
                    <div style={{ color: '#94A3B8', marginTop: 2, flexShrink: 0 }}>
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                        <polyline points="14 2 14 8 20 8" />
                      </svg>
                    </div>
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 600, color: '#F1F5F9' }}>
                        Output format: {selectedSlicer.preferred_format.toUpperCase()}
                      </div>
                      <div style={{ fontSize: 12, color: '#64748B', marginTop: 2, lineHeight: 1.4 }}>
                        {selectedSlicer.preferred_format === '3mf' ? 'Geometry and units. Choose printer, material and print settings in the slicer.' : 'Mesh geometry. Choose printer, material and print settings in the slicer.'}
                      </div>
                    </div>
                  </div>

                  {/* Scale Units dropdown */}
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
                    <div style={{ color: '#94A3B8', marginTop: 8, flexShrink: 0 }}>
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <rect x="2" y="7" width="20" height="10" rx="2" ry="2" />
                        <line x1="6" y1="7" x2="6" y2="12" />
                        <line x1="10" y1="7" x2="10" y2="10" />
                        <line x1="14" y1="7" x2="14" y2="12" />
                        <line x1="18" y1="7" x2="18" y2="10" />
                      </svg>
                    </div>
                    <div style={{ flex: 1 }}>
                      <div style={{ fontSize: 13, fontWeight: 600, color: '#F1F5F9', marginBottom: 6 }}>
                        Scale units (slicer)
                      </div>
                      <select
                        value={slicerUnits}
                        onChange={(e) => setExportOption('slicerUnits', e.target.value as any)}
                        style={{
                          width: '100%',
                          padding: '8px 12px',
                          borderRadius: 8,
                          background: 'rgba(15, 23, 42, 0.85)',
                          border: '1px solid rgba(51, 65, 85, 0.8)',
                          color: '#F8FAFC',
                          fontSize: 13,
                          outline: 'none',
                          cursor: 'pointer',
                        }}
                      >
                        <option value="cm">cm (centimeters)</option>
                        <option value="mm">mm (millimeters)</option>
                        <option value="in">in (inches)</option>
                        <option value="m">m (meters)</option>
                      </select>
                      <div style={{ fontSize: 12, color: '#64748B', marginTop: 5, lineHeight: 1.4 }}>
                        {selectedSlicer.preferred_format === 'stl'
                          ? 'Choose mm if your slicer reads STL coordinates as millimetres and you want to preserve physical size.'
                          : 'The 3MF file records the selected unit. Check that the model fits the build plate.'}
                      </div>
                    </div>
                  </div>

                  {/* Auto-level to build plate checkbox */}
                  <label style={{ display: 'flex', alignItems: 'flex-start', gap: 12, cursor: 'pointer', userSelect: 'none' }}>
                    <input
                      type="checkbox"
                      checked={autoLevelMesh}
                      onChange={(e) => setExportOption('autoLevelMesh', e.target.checked)}
                      style={{ width: 16, height: 16, marginTop: 2, accentColor: selectedBranding.brandColor, cursor: 'pointer', flexShrink: 0 }}
                    />
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 500, color: '#F1F5F9' }}>Auto-level to build plate</div>
                      <div style={{ fontSize: 12, color: '#64748B', marginTop: 2, lineHeight: 1.4 }}>
                        Aligns model base flat to the 3D print bed and corrects camera pitch tilt.
                      </div>
                    </div>
                  </label>

                  {/* Remember this choice checkbox */}
                  <label style={{ display: 'flex', alignItems: 'flex-start', gap: 12, cursor: 'pointer', userSelect: 'none' }}>
                    <input
                      type="checkbox"
                      checked={rememberSlicerChoice}
                      onChange={(e) => setRememberSlicerChoice(e.target.checked)}
                      style={{ width: 16, height: 16, marginTop: 2, accentColor: selectedBranding.brandColor, cursor: 'pointer', flexShrink: 0 }}
                    />
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 500, color: '#F1F5F9' }}>Remember this choice</div>
                      <div style={{ fontSize: 12, color: '#64748B', marginTop: 2, lineHeight: 1.4 }}>
                        Use {selectedSlicer.name} for future exports.
                      </div>
                    </div>
                  </label>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>

      <footer style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end', gap: 14 }}>
        <button
          type="button"
          onClick={onClose}
          style={{
            padding: '10px 22px',
            borderRadius: 9,
            background: 'rgba(30, 41, 59, 0.6)',
            border: '1px solid rgba(51, 65, 85, 0.8)',
            color: '#CBD5E1',
            fontSize: 13,
            fontWeight: 500,
            cursor: 'pointer',
            transition: 'background 0.15s ease',
          }}
          onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(51, 65, 85, 0.7)')}
          onMouseLeave={(e) => (e.currentTarget.style.background = 'rgba(30, 41, 59, 0.6)')}
        >
          Cancel
        </button>

        <button
          type="button"
          onClick={handleLaunch}
          disabled={isExporting || isDetectingSlicers || !selectedSlicer.installed}
          style={{
            padding: '10px 26px',
            borderRadius: 9,
            background: isExporting || !selectedSlicer.installed
              ? 'rgba(51, 65, 85, 0.6)'
              : selectedBranding.gradient,
            border: 'none',
            color: '#FFFFFF',
            fontSize: 13,
            fontWeight: 600,
            cursor: isExporting || isDetectingSlicers || !selectedSlicer.installed ? 'not-allowed' : 'pointer',
            boxShadow: !selectedSlicer.installed ? 'none' : selectedBranding.buttonGlow,
            transition: 'all 0.2s ease',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
          }}
          onMouseEnter={(e) => {
            if (selectedSlicer.installed && !isExporting) {
              e.currentTarget.style.filter = 'brightness(1.1)';
              e.currentTarget.style.transform = 'translateY(-1px)';
            }
          }}
          onMouseLeave={(e) => {
            if (selectedSlicer.installed && !isExporting) {
              e.currentTarget.style.filter = 'none';
              e.currentTarget.style.transform = 'none';
            }
          }}
        >
          {selectedSlicer.installed && (
            <div style={{ display: 'flex', alignItems: 'center' }}>
              {selectedBranding.renderLogo(18)}
            </div>
          )}
          <span>{isExporting ? 'Exporting…' : `Open in ${selectedSlicer.name}`}</span>
        </button>
      </footer>
    </div>
  );
};
