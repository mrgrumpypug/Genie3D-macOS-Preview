import { useDevStore } from '../store/useDevStore';
import { motion, AnimatePresence } from 'framer-motion';
import type { RefObject } from 'react';
import { GeometrySettingsControls } from './GeometrySettingsControls';
import { SettingsTipIcon } from './SettingsTipPopup';
import type { useGenerationSettings } from './useGenerationSettings';
import { useMaterialCapabilities } from './useMaterialCapabilities';
import { materialReadiness } from './materialReadiness';
import { SemanticMaterialsToggle } from './SemanticMaterialsToggle';
import { SurfaceFinishToggle } from '../features/surfaces/SurfaceFinishToggle';

interface Props {
  settings: ReturnType<typeof useGenerationSettings>;
  optionsSectionRef: RefObject<HTMLDivElement | null>;
  adjustScrollToFit: (element?: HTMLElement | null) => void;
  checkScroll: () => void;
  handleToggleMeshUpscale: () => void;
  handleToggleBasRelief: () => void;
  showWarning: boolean;
}
const getSliderBg = (val: number, min: number, max: number) => {
  const pct = Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100));
  return `linear-gradient(to right, #3B82F6 0%, #3B82F6 ${pct}%, rgba(30, 41, 59, 0.9) ${pct}%, rgba(30, 41, 59, 0.9) 100%)`;
};

export function GenerationSettingsControls({ settings, optionsSectionRef, adjustScrollToFit, checkScroll, handleToggleMeshUpscale, handleToggleBasRelief, showWarning }: Props) {
  const legacyGeneration = useDevStore(state => state.legacyGeneration);
  const experimentalTools = useDevStore(state => state.experimentalTools);
  const { capabilities, failed } = useMaterialCapabilities();
  const pbrReadiness = materialReadiness(capabilities?.advanced_pbr, failed);
  const { rememberSettings, setRememberSettings, generateTexture, setGenerateTex, advancedPbr, setAdvancedPbr, semanticMaterials, setSemanticMaterials, modelVersion, setModelVersion, basRelief, basReliefScale, setBasReliefScale, enhancementMode, setEnhancementMode, integrationMethod, setIntegrationMethod, wkLambda, setWkLambda, wkMu, setWkMu, meshUpscale, meshUpscaleLevel, setMeshUpscaleLevel, autoDisplacement, setAutoDisplacement } = settings;
  return <>
              {/* 3D Generation Settings (Title & Controls) */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, flexShrink: 0 }}>
                <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-base)', letterSpacing: '0.5px' }}>
                  3D Generation Settings
                </div>

                {/* Model Selection Dropdown */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 2, marginBottom: 2 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <label htmlFor="model-select" style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', letterSpacing: '0.7px', textTransform: 'uppercase' }}>
                      Model
                    </label>
                    <span style={{ fontSize: 10, color: modelVersion === '2.1' ? '#38BDF8' : 'var(--text-dim)', fontWeight: 600 }}>
                      {modelVersion === '2.1' ? 'v2.1 Architecture' : 'v2.0 Base'}
                    </span>
                  </div>
                  <div style={{ position: 'relative', width: '100%' }}>
                    <select
                      id="model-select"
                      value={modelVersion}
                      onChange={e => setModelVersion(e.target.value as '2.0' | '2.1')}
                      style={{
                        width: '100%',
                        padding: '7px 28px 7px 10px',
                        borderRadius: 8,
                        background: 'rgba(15, 23, 42, 0.75)',
                        color: 'var(--text-primary)',
                        border: '1px solid rgba(59, 130, 246, 0.35)',
                        fontSize: 12,
                        fontWeight: 500,
                        outline: 'none',
                        cursor: 'pointer',
                        appearance: 'none',
                        WebkitAppearance: 'none',
                        boxShadow: '0 2px 6px rgba(0,0,0,0.25)',
                      }}
                    >
                      <option value="2.1" style={{ background: '#0f172a', color: '#ffffff' }}>Hunyuan3D 2.1 (Recommended)</option>
                      {legacyGeneration && <option value="2.0" style={{ background: '#0f172a', color: '#ffffff' }}>Hunyuan3D 2.0 (Legacy)</option>}
                    </select>
                    <svg
                      width="12"
                      height="12"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="#94A3B8"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      style={{
                        position: 'absolute',
                        right: 10,
                        top: '50%',
                        transform: 'translateY(-50%)',
                        pointerEvents: 'none',
                      }}
                    >
                      <polyline points="6 9 12 15 18 9" />
                    </svg>
                  </div>
                </div>

              </div>
              <GeometrySettingsControls value={settings.genSettings} onChange={settings.handleSliderChange} />

              {showWarning && (
                <div style={{ flexShrink: 0, padding: '8px', borderRadius: '6px', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', color: '#FCA5A5', fontSize: 11, lineHeight: 1.4 }}>
                  ⚠️ <strong>Warning:</strong> The selected settings exceed the recommended limits for your hardware tier. Generation may crash or run out of memory.
                </div>
              )}


              <div ref={optionsSectionRef} data-section="3d-options" style={{ flexShrink: 0 }}>
                <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', letterSpacing: '0.8px', textTransform: 'uppercase', marginBottom: 10 }}>3D Options</div>

                <label onClick={() => setGenerateTex(v => !v)} style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', marginBottom: 14 }}>
                  <div style={{ width: 40, height: 22, borderRadius: 11, background: generateTexture ? 'var(--blue-500)' : 'var(--border)', position: 'relative', transition: 'background 0.2s', flexShrink: 0, boxShadow: generateTexture ? 'var(--glow-blue)' : 'none' }}>
                    <div style={{ position: 'absolute', top: 3, left: generateTexture ? 21 : 3, width: 16, height: 16, borderRadius: '50%', background: 'white', transition: 'left 0.2s' }} />
                  </div>
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 500, color: generateTexture ? 'var(--blue-300)' : 'var(--text-muted)' }}>UV Textures</div>
                    <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 2 }}>{generateTexture ? 'Colour painting enabled (slower)' : 'Geometry only (faster)'}</div>
                  </div>
                </label>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 14 }}>
                  <button
                    type="button"
                    role="switch"
                    aria-label="Advanced PBR"
                    aria-checked={advancedPbr}
                    title={pbrReadiness.description}
                    disabled={!advancedPbr && !pbrReadiness.ready}
                    onClick={() => setAdvancedPbr(value => !value)}
                    style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', padding: 0, border: 0, background: 'transparent', textAlign: 'left', font: 'inherit', flex: 1 }}
                  >
                    <div aria-hidden="true" style={{ width: 40, height: 22, borderRadius: 11, background: advancedPbr ? 'var(--blue-500)' : 'var(--border)', position: 'relative', transition: 'background 0.2s', flexShrink: 0, boxShadow: advancedPbr ? 'var(--glow-blue)' : 'none', pointerEvents: 'none' }}>
                      <div style={{ position: 'absolute', top: 3, left: advancedPbr ? 21 : 3, width: 16, height: 16, borderRadius: '50%', background: 'white', transition: 'left 0.2s' }} />
                    </div>
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 500, color: advancedPbr ? 'var(--blue-300)' : 'var(--text-muted)' }}>Advanced PBR</div>
                      <div role="status" style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 2 }}>SUPRA-Tex · {pbrReadiness.label}</div>
                    </div>
                  </button>
                  <SettingsTipIcon tipKey="advanced-pbr" />
                </div>

                <SemanticMaterialsToggle checked={semanticMaterials} onChange={() => setSemanticMaterials(value => !value)}
                  capability={capabilities?.semantic_materials} failed={failed} />

                <label data-unused-spacer style={{ display: 'none' }}>
                  <div>
                  </div>
                </label>

                {experimentalTools && <><SurfaceFinishToggle checked={settings.surfaceFinish} onChange={settings.setSurfaceFinish}
                  options={settings.surfaceOptions} onOptions={settings.setSurfaceOptions} />
                <button type="button" role="switch" aria-label="CADFit" aria-checked={settings.cadfit}
                  title="Fit geometric structure on closed meshes. Rejected fits retain the original."
                  onClick={() => settings.setCadfit(value => !value)}
                  style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', marginBottom: 14, padding: 0, border: 0, background: 'transparent', textAlign: 'left', font: 'inherit', width: '100%' }}>
                  <div aria-hidden="true" style={{ width: 40, height: 22, borderRadius: 11, background: settings.cadfit ? 'var(--blue-500)' : 'var(--border)', position: 'relative', transition: 'background 0.2s', flexShrink: 0, pointerEvents: 'none' }}>
                    <div style={{ position: 'absolute', top: 3, left: settings.cadfit ? 21 : 3, width: 16, height: 16, borderRadius: '50%', background: 'white', transition: 'left 0.2s' }} />
                  </div>
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 500, color: settings.cadfit ? 'var(--blue-300)' : 'var(--text-muted)' }}>CADFit</div>
                    <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 2 }}>Fit geometric structure before texturing · up to 10 min</div>
                  </div>
                </button></>}

                <label onClick={handleToggleMeshUpscale} style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', marginBottom: meshUpscale ? 10 : 14 }}>
                  <div style={{ width: 40, height: 22, borderRadius: 11, background: meshUpscale ? 'var(--blue-500)' : 'var(--border)', position: 'relative', transition: 'background 0.2s', flexShrink: 0, boxShadow: meshUpscale ? 'var(--glow-blue)' : 'none' }}>
                    <div style={{ position: 'absolute', top: 3, left: meshUpscale ? 21 : 3, width: 16, height: 16, borderRadius: '50%', background: 'white', transition: 'left 0.2s' }} />
                  </div>
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 500, color: meshUpscale ? 'var(--blue-300)' : 'var(--text-muted)' }}>Mesh Upscale</div>
                    <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 2 }}>Increases poly count for smoother details</div>
                  </div>
                </label>

                <AnimatePresence>
                  {meshUpscale && (
                    <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} onAnimationComplete={() => { adjustScrollToFit(optionsSectionRef.current); checkScroll(); }} style={{ overflow: 'hidden', marginBottom: 14 }}>
                      <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', letterSpacing: '0.7px', textTransform: 'uppercase', marginBottom: 6 }}>Upscale Iterations</div>
                      <input type="range" min={1} max={2} step={1} value={meshUpscaleLevel} onChange={e => setMeshUpscaleLevel(Number(e.target.value))} style={{ width: '100%', background: getSliderBg(meshUpscaleLevel, 1, 2) }} />
                      <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--text-dim)', fontSize: 11, marginTop: 2 }}>
                        <span>4x Faces</span><span>16x Faces (Heavy)</span>
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>

                <label onClick={handleToggleBasRelief} style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', marginBottom: basRelief ? 10 : 0 }}>
                  <div style={{ width: 40, height: 22, borderRadius: 11, background: basRelief ? 'var(--blue-500)' : 'var(--border)', position: 'relative', transition: 'background 0.2s', flexShrink: 0, boxShadow: basRelief ? 'var(--glow-blue)' : 'none' }}>
                    <div style={{ position: 'absolute', top: 3, left: basRelief ? 21 : 3, width: 16, height: 16, borderRadius: '50%', background: 'white', transition: 'left 0.2s' }} />
                  </div>
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 500, color: basRelief ? 'var(--blue-300)' : 'var(--text-muted)' }}>Frontal Geometry Enhancement</div>
                    <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 2 }}>Recovers facial details from input image</div>
                  </div>
                </label>

                <AnimatePresence>
                  {basRelief && (
                    <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} onAnimationComplete={() => { adjustScrollToFit(optionsSectionRef.current); checkScroll(); }} style={{ overflow: 'hidden' }}>

                      <div style={{ marginBottom: 12 }}>
                        <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', letterSpacing: '0.7px', textTransform: 'uppercase', marginBottom: 6 }}>Enhancement Mode</div>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button onClick={() => setEnhancementMode('normal_transplant')} className={`btn ${enhancementMode === 'normal_transplant' ? 'btn-primary' : 'btn-ghost'}`} style={{ flex: 1, fontSize: 11, padding: '6px' }}>Normal Transplant</button>
                          <button onClick={() => setEnhancementMode('depth_bas_relief')} className={`btn ${enhancementMode === 'depth_bas_relief' ? 'btn-primary' : 'btn-ghost'}`} style={{ flex: 1, fontSize: 11, padding: '6px' }}>Depth Bas-Relief</button>
                        </div>
                      </div>

                      {enhancementMode === 'normal_transplant' && (
                        <div style={{ marginBottom: 12 }}>
                          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', letterSpacing: '0.7px', textTransform: 'uppercase', marginBottom: 6 }}>Integration Method</div>
                          <select
                            value={integrationMethod}
                            onChange={(e: any) => setIntegrationMethod(e.target.value)}
                            style={{ width: '100%', padding: '6px 8px', borderRadius: 6, background: 'rgba(255,255,255,0.05)', color: 'var(--text-primary)', border: '1px solid var(--border)', fontSize: 12 }}
                          >
                            <option value="frankot_chellappa">Frankot-Chellappa (Classic)</option>
                            <option value="wei_klette">Wei-Klette (Curvature Constrained)</option>
                            <option value="poisson_dct">Poisson (Neumann DCT-II)</option>
                          </select>
                          <div style={{ fontSize: 10, color: 'var(--text-dim)', marginTop: 4 }}>
                            {integrationMethod === 'frankot_chellappa' && "Baseline diagnostic. Sharp but may amplify noise."}
                            {integrationMethod === 'wei_klette' && "Best for wrinkled/textured characters (Yoda)."}
                            {integrationMethod === 'poisson_dct' && "Best for smooth organic forms (Luke)."}
                          </div>
                        </div>
                      )}

                      {enhancementMode === 'normal_transplant' && integrationMethod === 'wei_klette' && (
                        <>
                          <div style={{ marginBottom: 12 }}>
                            <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', letterSpacing: '0.7px', textTransform: 'uppercase', marginBottom: 6 }}>Area Weight (λ)</div>
                            <input type="range" min={0.0} max={2.0} step={0.05} value={wkLambda} onChange={e => setWkLambda(Number(e.target.value))} style={{ width: '100%', background: getSliderBg(wkLambda, 0.0, 2.0) }} />
                            <div style={{ textAlign: 'right', color: 'var(--text-dim)', fontSize: 11 }}>{wkLambda.toFixed(2)}</div>
                          </div>
                          <div style={{ marginBottom: 12 }}>
                            <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', letterSpacing: '0.7px', textTransform: 'uppercase', marginBottom: 6 }}>Curvature Weight (μ)</div>
                            <input type="range" min={0.0} max={2.0} step={0.05} value={wkMu} onChange={e => setWkMu(Number(e.target.value))} style={{ width: '100%', background: getSliderBg(wkMu, 0.0, 2.0) }} />
                            <div style={{ textAlign: 'right', color: 'var(--text-dim)', fontSize: 11 }}>{wkMu.toFixed(2)}</div>
                          </div>
                        </>
                      )}

                      <div style={{ marginTop: 4 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', letterSpacing: '0.7px', textTransform: 'uppercase' }}>Displacement Scale</div>
                          <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
                            <input type="checkbox" checked={autoDisplacement} onChange={e => setAutoDisplacement(e.target.checked)} style={{ cursor: 'pointer' }} />
                            <span style={{ fontSize: 10, color: 'var(--text-dim)' }}>Auto</span>
                          </label>
                        </div>
                        <input type="range" min={0.002} max={0.05} step={0.001} value={basReliefScale} onChange={e => setBasReliefScale(Number(e.target.value))} disabled={autoDisplacement} style={{ width: '100%', background: getSliderBg(basReliefScale, 0.002, 0.05), opacity: autoDisplacement ? 0.3 : 1 }} />
                        <div style={{ textAlign: 'right', color: 'var(--text-dim)', fontSize: 11, opacity: autoDisplacement ? 0.3 : 1 }}>{basReliefScale.toFixed(3)}</div>
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>

                <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', marginTop: 14, padding: '8px', background: 'rgba(255,255,255,0.03)', borderRadius: 6 }}>
                  <input type="checkbox" checked={rememberSettings} onChange={e => setRememberSettings(e.target.checked)} style={{ cursor: 'pointer', accentColor: 'var(--blue-500)', width: 14, height: 14 }} />
                  <span style={{ fontSize: 11, color: 'var(--text-dim)' }}>Remember my 3D options</span>
                </label>
              </div>
  </>;
}
