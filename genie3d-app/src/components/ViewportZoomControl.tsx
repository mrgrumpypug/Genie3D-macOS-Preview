import type { Dispatch, SetStateAction } from 'react';

export type ViewportZoomSelection = number | 'fit' | 'width' | 'height' | 'actual';
const ZOOM_PRESETS = [0.25, 0.5, 0.75, 1.0, 1.25, 1.5, 2.0, 4.0];
interface Props {
  zoom: number;
  isAdaptiveFit: boolean;
  showZoomMenu: boolean;
  setShowZoomMenu: Dispatch<SetStateAction<boolean>>;
  onSelect: (selection: ViewportZoomSelection) => void;
  menuMaxHeight?: number;
  quickControl?: boolean;
}

/** Shared presentation from the image editor; each viewport owns its transform. */
export function ViewportZoomControl({ zoom, isAdaptiveFit, showZoomMenu, setShowZoomMenu, onSelect, menuMaxHeight, quickControl }: Props) {
  return <>
                <button
              type="button"
              onClick={() => setShowZoomMenu(prev => !prev)}
              aria-haspopup="menu"
              aria-expanded={showZoomMenu}
              aria-label="Viewport zoom options"
              data-tooltip="Zoom options"
              style={quickControl ? undefined : {
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 5,
                background: showZoomMenu ? 'rgba(15, 23, 42, 0.95)' : 'rgba(7, 11, 22, 0.82)',
                color: '#F8FAFC',
                fontSize: 12,
                fontWeight: 600,
                padding: '4px 9px',
                minWidth: 64,
                borderRadius: 8,
                backdropFilter: 'blur(10px)',
                WebkitBackdropFilter: 'blur(10px)',
                border: showZoomMenu ? '1px solid rgba(56, 189, 248, 0.6)' : '1px solid rgba(255, 255, 255, 0.14)',
                cursor: 'pointer',
                boxShadow: showZoomMenu ? '0 0 16px rgba(56, 189, 248, 0.25), 0 4px 14px rgba(0,0,0,0.5)' : '0 4px 14px rgba(0,0,0,0.45)',
                transition: 'all 0.15s ease',
              }}
              onMouseEnter={quickControl ? undefined : (e) => {
                if (!showZoomMenu) {
                  e.currentTarget.style.borderColor = 'rgba(56, 189, 248, 0.45)';
                  e.currentTarget.style.background = 'rgba(15, 23, 42, 0.9)';
                }
              }}
              onMouseLeave={quickControl ? undefined : (e) => {
                if (!showZoomMenu) {
                  e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.14)';
                  e.currentTarget.style.background = 'rgba(7, 11, 22, 0.82)';
                }
              }}
            >
              <span style={{ letterSpacing: '0.2px' }}>{Math.round(zoom * 100)}%</span>
              <svg
                width="9"
                height="9"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                style={{
                  opacity: 0.75,
                  transform: showZoomMenu ? 'rotate(180deg)' : 'rotate(0deg)',
                  transition: 'transform 0.18s ease',
                }}
              >
                <polyline points="6 9 12 15 18 9" />
              </svg>
            </button>

            {/* Dropdown Menu */}
            {showZoomMenu && (
              <div
                role="menu"
                style={{
                  position: 'absolute',
                  top: 'calc(100% + 5px)',
                  left: 0,
                  minWidth: 168,
                  maxHeight: menuMaxHeight,
                  overflowY: menuMaxHeight ? 'auto' : undefined,
                  background: 'rgba(10, 15, 30, 0.96)',
                  backdropFilter: 'blur(16px)',
                  WebkitBackdropFilter: 'blur(16px)',
                  border: '1px solid rgba(255, 255, 255, 0.12)',
                  borderRadius: 10,
                  boxShadow: '0 14px 35px rgba(0, 0, 0, 0.7), 0 0 1px rgba(255, 255, 255, 0.2)',
                  padding: '5px 0',
                  zIndex: 60,
                  display: 'flex',
                  flexDirection: 'column',
                }}
              >
                {/* Percentage Presets */}
                <div style={{ display: 'flex', flexDirection: 'column' }}>
                  {ZOOM_PRESETS.map((preset) => {
                    const isSelected = !isAdaptiveFit && Math.round(zoom * 100) === Math.round(preset * 100);
                    return (
                      <button
                        key={preset}
                        type="button"
                        role="menuitem"
                        onClick={() => onSelect(preset)}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          padding: '5px 12px',
                          fontSize: 12,
                          fontWeight: isSelected ? 600 : 500,
                          color: isSelected ? '#38BDF8' : '#E2E8F0',
                          background: isSelected ? 'rgba(56, 189, 248, 0.12)' : 'transparent',
                          border: 'none',
                          cursor: 'pointer',
                          textAlign: 'left',
                          width: '100%',
                          transition: 'background 0.12s ease, color 0.12s ease',
                        }}
                        onMouseEnter={(e) => {
                          if (!isSelected) {
                            e.currentTarget.style.background = 'rgba(255, 255, 255, 0.08)';
                            e.currentTarget.style.color = '#FFFFFF';
                          }
                        }}
                        onMouseLeave={(e) => {
                          if (!isSelected) {
                            e.currentTarget.style.background = 'transparent';
                            e.currentTarget.style.color = '#E2E8F0';
                          }
                        }}
                      >
                        <span>{Math.round(preset * 100)}%</span>
                        {isSelected && <span style={{ color: '#38BDF8', fontSize: 11, fontWeight: 700 }}>✓</span>}
                      </button>
                    );
                  })}
                </div>

                {/* Divider */}
                <div aria-hidden="true" style={{ height: 8 }} />

                {/* Fit Modes */}
                <div style={{ display: 'flex', flexDirection: 'column' }}>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => onSelect('fit')}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '5px 12px',
                      fontSize: 12,
                      fontWeight: isAdaptiveFit ? 600 : 500,
                      color: isAdaptiveFit ? '#38BDF8' : '#E2E8F0',
                      background: isAdaptiveFit ? 'rgba(56, 189, 248, 0.12)' : 'transparent',
                      border: 'none',
                      cursor: 'pointer',
                      textAlign: 'left',
                      width: '100%',
                      transition: 'background 0.12s ease, color 0.12s ease',
                    }}
                    onMouseEnter={(e) => {
                      if (!isAdaptiveFit) {
                        e.currentTarget.style.background = 'rgba(255, 255, 255, 0.08)';
                        e.currentTarget.style.color = '#FFFFFF';
                      }
                    }}
                    onMouseLeave={(e) => {
                      if (!isAdaptiveFit) {
                        e.currentTarget.style.background = 'transparent';
                        e.currentTarget.style.color = '#E2E8F0';
                      }
                    }}
                  >
                    <span>Fit to View</span>
                    {isAdaptiveFit && <span style={{ color: '#38BDF8', fontSize: 11, fontWeight: 700 }}>✓</span>}
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => onSelect('width')}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '5px 12px',
                      fontSize: 12,
                      fontWeight: 500,
                      color: '#E2E8F0',
                      background: 'transparent',
                      border: 'none',
                      cursor: 'pointer',
                      textAlign: 'left',
                      width: '100%',
                      transition: 'background 0.12s ease, color 0.12s ease',
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.background = 'rgba(255, 255, 255, 0.08)';
                      e.currentTarget.style.color = '#FFFFFF';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.background = 'transparent';
                      e.currentTarget.style.color = '#E2E8F0';
                    }}
                  >
                    <span>Fit Width</span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => onSelect('height')}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '5px 12px',
                      fontSize: 12,
                      fontWeight: 500,
                      color: '#E2E8F0',
                      background: 'transparent',
                      border: 'none',
                      cursor: 'pointer',
                      textAlign: 'left',
                      width: '100%',
                      transition: 'background 0.12s ease, color 0.12s ease',
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.background = 'rgba(255, 255, 255, 0.08)';
                      e.currentTarget.style.color = '#FFFFFF';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.background = 'transparent';
                      e.currentTarget.style.color = '#E2E8F0';
                    }}
                  >
                    <span>Fit Height</span>
                  </button>
                </div>

                {/* Divider */}
                <div aria-hidden="true" style={{ height: 8 }} />

                {/* Actual Pixels (1:1) */}
                {(() => {
                  const isActualPixels = !isAdaptiveFit && Math.round(zoom * 100) === 100;
                  return (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => onSelect('actual')}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '5px 12px',
                        fontSize: 12,
                        fontWeight: isActualPixels ? 600 : 500,
                        color: isActualPixels ? '#38BDF8' : '#E2E8F0',
                        background: isActualPixels ? 'rgba(56, 189, 248, 0.12)' : 'transparent',
                        border: 'none',
                        cursor: 'pointer',
                        textAlign: 'left',
                        width: '100%',
                        transition: 'background 0.12s ease, color 0.12s ease',
                      }}
                      onMouseEnter={(e) => {
                        if (!isActualPixels) {
                          e.currentTarget.style.background = 'rgba(255, 255, 255, 0.08)';
                          e.currentTarget.style.color = '#FFFFFF';
                        }
                      }}
                      onMouseLeave={(e) => {
                        if (!isActualPixels) {
                          e.currentTarget.style.background = 'transparent';
                          e.currentTarget.style.color = '#E2E8F0';
                        }
                      }}
                    >
                      <span>Actual Pixels (1:1)</span>
                      {isActualPixels && <span style={{ color: '#38BDF8', fontSize: 11, fontWeight: 700 }}>✓</span>}
                    </button>
                  );
                })()}
              </div>
            )}
  </>;
}
