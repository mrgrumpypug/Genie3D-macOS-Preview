import { fileToPngBlob } from './imageClipboard';
import './omniboxBorder.css';
import './homeControls.css';
import { OmniboxBorder } from './OmniboxBorder';
import { DOCUMENT_DRAG_TYPE } from '../features/documents/core';
import { documentImageFile } from '../features/documents/registry';
import { companionWorkspace } from '../features/phone/workspaceDesktop';
import { useCompanionWorkspace } from '../features/phone/useCompanionWorkspace';
import React, { useCallback, useState, useRef, useEffect } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { useDropzone } from 'react-dropzone';
import { motion, AnimatePresence } from 'framer-motion';
import { ModelPicker, VIEW_OPTIONS } from './ModelPicker';
import { ConnectionIcon } from './ConnectionIcon';
import { ModesIcon } from './icons/ToolIcons';
import { appendMultiImageFiles, createBoundedPreview, imageIntakeRoute, identifyImageFiles, MAX_IMAGES } from './multiImageFiles';
import { stageBatchImages } from '../features/batch/batchReviewModel';
import { BatchPromptEditor } from '../features/batch/BatchPromptEditor';
import { BatchIterationsDialog } from '../features/batch/BatchIterationsDialog';
import { AutoBatchPromptEditor } from '../features/batch/AutoBatchPromptEditor';
import { createAutoBatchDraft, type AutoBatchDraft } from '../features/batch/autoBatchPlan';
import { autoBatchIterations, validAutoBatchIterations } from '../features/batch/autoBatchIterations';
import { cutterImageFile } from '../features/cookie-cutter/intake';
import type { CutterInput } from '../features/cookie-cutter/intake';
import { GenieLinkPanel, type GenieLinkPanelHandle } from './GenieLinkPanel';
import { useMediaLibraryStore } from '../store/useMediaLibraryStore';
import { useProjectStore } from '../store/useProjectStore';
import { useDevStore } from '../store/useDevStore';
import { MEDIA_LIBRARY_DRAG_TYPE, parseMediaDragIds, listenForMediaDragReset } from './mediaLibraryInteractions';

interface DropZoneProps {
  initialPrompt?: string;
  onPromptDraftChange?: (prompt: string) => void;
  onImageDropped: (file: File, previewUrl: string) => void | boolean | Promise<boolean | void>;
  onMultipleImages: (files: File[], modelId?: string) => void | boolean | Promise<boolean | void>;
  onPromptSubmit?: (prompt: string, modelId?: string, viewMode?: string, enableViewOptimizer?: boolean) => void | Promise<void>;
  isGeneratingConcept?: boolean;
  isIntro?: boolean;
  selectedModelId?: string;
  initialStagedFiles?: File[];
  initialBatchFiles?: File[];
  onBatchFilesChange?: (files: File[]) => void;
  onStagedFilesChange?: (files: File[]) => void;
  batchSelected?: boolean;
  onOpenBatch?: (files?: File[]) => void;
  onCustomBatchPromptsSubmit?: (prompts: string[]) => void | Promise<void>;
  batchGenerationSettings?: React.ReactNode;
  onSelectBatch?: () => void;
  onClearBatch?: () => void;
  photogrammetrySelected?: boolean;
  onSelectPhotogrammetry?: () => void;
  onClearPhotogrammetry?: () => void;
  cookieCutterSelected?: boolean;
  initialCookieCutterFiles?: File[];
  onCookieCutterFilesChange?: (files: File[]) => void;
  onSelectCookieCutter?: () => void;
  onClearCookieCutter?: () => void;
  onOpenCookieCutter?: (input?: CutterInput) => void;
  onOpenEmptyScene?: () => void;
}

const ACCEPTED_TYPES = { 'image/*': ['.png', '.jpg', '.jpeg', '.webp'] };

const PROMPT_IDEAS = [
  "Panda with a hat, miniature figurine, stylized clay 3D render",
  "Cartoon animated sea turtle, emerald shell, Pixar 3D aesthetic",
  "Cyberpunk robotic cat, glowing neon visor, hard-surface 3D asset",
  "Low-poly medieval castle on a floating island, game prop",
  "Majestic crystal dragon statue perched on obsidian rock, 3D sculpture",
  "Vintage brass pocket compass with intricate engravings, antique prop",
  "Chunky astronaut dog with bubble helmet, colorful vinyl toy 3D model",
  "Magic fantasy potion bottle with glowing spiral elixir, golden filigree",
  "Futuristic speeder bike with hovering thrusters, clean industrial design",
  "Cozy mossy treehouse with tiny glowing lanterns, detailed diorama",
];

export const DropZone: React.FC<DropZoneProps> = ({
  onImageDropped,
  onMultipleImages,
  onPromptSubmit,
  isGeneratingConcept = false,
  isIntro = false,
  selectedModelId: propModelId,
  initialStagedFiles,
  initialBatchFiles,
  onBatchFilesChange,
  onStagedFilesChange,
  batchSelected = false,
  onOpenBatch,
  onCustomBatchPromptsSubmit,
  batchGenerationSettings,
  onSelectBatch,
  onClearBatch,
  photogrammetrySelected = false,
  onSelectPhotogrammetry,
  onClearPhotogrammetry,
  onOpenCookieCutter,
  cookieCutterSelected = false,
  initialCookieCutterFiles,
  onCookieCutterFilesChange,
  onSelectCookieCutter,
  onClearCookieCutter,
  onOpenEmptyScene,
  initialPrompt = '',
  onPromptDraftChange,
}) => {
  const selectedTool = cookieCutterSelected ? 'cutter' : batchSelected ? 'batch' : photogrammetrySelected ? 'photogrammetry' : null;
  const [prompt, setPrompt] = useState(initialPrompt);
  useEffect(() => { onPromptDraftChange?.(prompt); }, [prompt, onPromptDraftChange]);
  const [activeActionMenu, setActiveActionMenu] = useState<'add' | 'plug' | 'batch-prompt' | null>(null);
  const [batchPromptMode, setBatchPromptMode] = useState<'randomized' | 'custom' | null>(null);
  const [customPrompts, setCustomPrompts] = useState<{ source: string; prompts: string[] }>({ source: '', prompts: [] });
  const [customPromptsOpen, setCustomPromptsOpen] = useState(false);
  const [iterationsOpen, setIterationsOpen] = useState(false);
  const [iterationsDraft, setIterationsDraft] = useState({ source: '', value: '' });
  const [autoDraft, setAutoDraft] = useState<AutoBatchDraft | null>(null);
  const [autoPromptsOpen, setAutoPromptsOpen] = useState(false);
  const openAutoPrompts = (count: number) => {
    setAutoDraft(current => current?.source === prompt ? current : createAutoBatchDraft(prompt, count));
    setIterationsOpen(false);
    setAutoPromptsOpen(true);
  };
  const phonePanelRef = useRef<GenieLinkPanelHandle>(null);
  const addMenuRef = useRef<HTMLDivElement>(null);
  const connectionsButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!activeActionMenu) return;
    const dismiss = (event: PointerEvent) => { if (!addMenuRef.current?.contains(event.target as Node)) setActiveActionMenu(null); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (activeActionMenu === 'batch-prompt') proceedRef.current?.focus();
      else addMenuRef.current?.querySelector<HTMLButtonElement>('.omnibox-action-trigger[aria-expanded="true"]')?.focus();
      setActiveActionMenu(null);
    };
    document.addEventListener('pointerdown', dismiss); document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', dismiss); document.removeEventListener('keydown', escape); };
  }, [activeActionMenu]);

  useEffect(() => {
    setBatchPromptMode(null);
    setActiveActionMenu(current => current === 'batch-prompt' ? null : current);
    setCustomPromptsOpen(false);
    setIterationsOpen(false);
    setAutoPromptsOpen(false);
  }, [batchSelected, prompt]);

  useEffect(() => {
    if (activeActionMenu !== 'batch-prompt') return;
    const menu = addMenuRef.current;
    (menu?.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]')
      || menu?.querySelector<HTMLButtonElement>('[role="menuitemradio"]'))?.focus();
  }, [activeActionMenu]);

  useEffect(() => {
    if (batchSelected || cookieCutterSelected || photogrammetrySelected) return;
    const store = useProjectStore.getState();
    if (!store.projectFilePath && !store.isCustomName && !store.sourceAsset && !store.multiFiles?.length
      && !store.conceptIterations?.length && !store.meshVersions?.length) {
      const trimmed = prompt.trim();
      if (trimmed) {
        const safeName = trimmed.replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').slice(0, 60).replace(/[ .]+$/, '');
        const target = safeName || 'Untitled project';
        if (store.projectName !== target) {
          store.setProjectName(target, false);
        }
      } else if (store.projectName !== 'Untitled project') {
        store.setProjectName('Untitled project', false);
      }
    }
  }, [prompt, batchSelected, cookieCutterSelected, photogrammetrySelected]);

  const [selectedModelId, setSelectedModelId] = useState<string>(() => propModelId || (typeof localStorage !== 'undefined' ? localStorage.getItem('genie3d:selected_model') : null) || 'flux2-klein-4b');
  const legacyGeneration = useDevStore(state => state.legacyGeneration);
  const [companionModels, setCompanionModels] = useState<{ id: string; label: string }[]>([]);
  const updateCompanionModels = useCallback((models: { id: string; label: string }[]) => {
    setCompanionModels(current => JSON.stringify(current) === JSON.stringify(models) ? current : models);
  }, []);
  const [enable3DOptimizer, setEnable3DOptimizer] = useState<boolean>(() => {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem('genie3d:reconstruction_view_optimizer') : null;
    return saved !== null ? saved === 'true' : true;
  });
  const [viewMode, setViewMode] = useState<string>(() => {
    return (typeof localStorage !== 'undefined' ? localStorage.getItem('genie3d:reconstruction_view_mode') : null) || 'auto';
  });

  const handleSelectViewMode = useCallback((mode: string) => {
    setViewMode(mode);
    setEnable3DOptimizer(true);
    try {
      localStorage.setItem('genie3d:reconstruction_view_optimizer', 'true');
      localStorage.setItem('genie3d:reconstruction_view_mode', mode);
    } catch {}
  }, []);

  useEffect(() => {
    if (propModelId) {
      setSelectedModelId(propModelId);
      setMultiViewModelId(propModelId);
    }
  }, [propModelId]);

  const handleSelectModel = useCallback((modelId: string) => {
    setSelectedModelId(modelId);
    try {
      localStorage.setItem('genie3d:selected_model', modelId);
    } catch {}
  }, []);

  const [multiViewModelId, setMultiViewModelId] = useState<string>(() => {
    return (typeof localStorage !== 'undefined' ? localStorage.getItem('genie3d:multiview_model') : null) || 'da3-base';
  });

  const handleSelectMultiViewModel = useCallback((modelId: string) => {
    setMultiViewModelId(modelId);
    try {
      localStorage.setItem('genie3d:multiview_model', modelId);
    } catch {}
  }, []);

  const [isFocused, setIsFocused] = useState(false);
  const [ideaIndex, setIdeaIndex] = useState(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [singleStagedFiles, setSingleStagedFiles] = useState<File[]>(() => initialStagedFiles || []);
  const [batchStagedFiles, setBatchStagedFiles] = useState<File[]>(() => initialBatchFiles || []);
  const [cookieCutterFiles, setCookieCutterFiles] = useState<File[]>(() => initialCookieCutterFiles || []);
  const [unassignedFolder, setUnassignedFolder] = useState(false);
  const stagedFiles = cookieCutterSelected ? cookieCutterFiles : batchSelected ? batchStagedFiles : singleStagedFiles;
  const setStagedFiles = cookieCutterSelected ? setCookieCutterFiles : batchSelected ? setBatchStagedFiles : setSingleStagedFiles;
  const proceedRef = useRef<HTMLButtonElement>(null);
  const stagedFilesRef = useRef(stagedFiles);
  stagedFilesRef.current = stagedFiles;
  const needsToolChoice = !selectedTool && (singleStagedFiles.length > 1 || (unassignedFolder && singleStagedFiles.length > 0));
  useEffect(() => {
    if (needsToolChoice) setActiveActionMenu('plug');
  }, [needsToolChoice, singleStagedFiles.length]);

  const selectTool = (tool: 'batch' | 'photogrammetry' | 'cutter') => {
    if (pendingIntake || isGeneratingConcept) return;
    if (tool === 'photogrammetry' && singleStagedFiles.length > MAX_IMAGES) {
      setIntakeError(`Advanced photogrammetry supports up to ${MAX_IMAGES} photos. Remove photos or choose Batch processing.`);
      return;
    }
    if (tool === 'batch') {
      if (!selectedTool && singleStagedFiles.length) {
        const intake = stageBatchImages(batchStagedFiles, singleStagedFiles);
        if (intake.error) { setIntakeError(intake.error); return; }
        setBatchStagedFiles(intake.files);
        onBatchFilesChange?.(intake.files);
        setSingleStagedFiles([]);
        onStagedFilesChange?.([]);
      }
      onSelectBatch?.();
    } else if (tool === 'photogrammetry') onSelectPhotogrammetry?.();
    else onSelectCookieCutter?.();
    setIntakeError('');
    setUnassignedFolder(false);
    setActiveActionMenu(null);
    connectionsButtonRef.current?.focus();
  };

  useEffect(() => {
    if (batchSelected || cookieCutterSelected) return;
    if (initialStagedFiles && initialStagedFiles !== stagedFilesRef.current) {
      const isSame = initialStagedFiles.length === stagedFilesRef.current.length &&
        initialStagedFiles.every((f, i) => f === stagedFilesRef.current[i]);
      if (!isSame) {
        setSingleStagedFiles(initialStagedFiles);
      }
    }
  }, [initialStagedFiles, batchSelected, cookieCutterSelected]);
  useEffect(() => { if (initialBatchFiles) setBatchStagedFiles(initialBatchFiles); }, [initialBatchFiles]);
  useEffect(() => { if (batchSelected && stagedFiles.length) proceedRef.current?.focus(); }, [batchSelected, stagedFiles.length]);

  const isInitialMount = useRef(true);
  const lastNotifiedFiles = useRef<File[] | undefined>(initialStagedFiles);

  useEffect(() => {
    if (isInitialMount.current) {
      isInitialMount.current = false;
      return;
    }
    if (lastNotifiedFiles.current === stagedFiles) return;
    lastNotifiedFiles.current = stagedFiles;
    if (cookieCutterSelected) onCookieCutterFilesChange?.(stagedFiles);
    else if (batchSelected) onBatchFilesChange?.(stagedFiles);
    else onStagedFilesChange?.(stagedFiles);
  }, [stagedFiles, batchSelected, cookieCutterSelected, onBatchFilesChange, onCookieCutterFilesChange, onStagedFilesChange]);
  const [stagedPreviews, setStagedPreviews] = useState<string[]>([]);
  const [selectedImageIndices, setSelectedImageIndices] = useState<number[]>([]);
  const [pendingIntake, setPendingIntake] = useState(0);
  useEffect(() => {
    if (!singleStagedFiles.length && !pendingIntake) setUnassignedFolder(false);
  }, [singleStagedFiles.length, pendingIntake]);
  const [intakeError, setIntakeError] = useState('');
  const [pasteMenu, setPasteMenu] = useState<{ x: number; y: number } | null>(null);
  useEffect(() => {
    if (!pasteMenu) return;
    const dismiss = () => setPasteMenu(null);
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') dismiss(); };
    window.addEventListener('pointerdown', dismiss);
    window.addEventListener('keydown', escape);
    return () => { window.removeEventListener('pointerdown', dismiss); window.removeEventListener('keydown', escape); };
  }, [pasteMenu]);

  const [typedText, setTypedText] = useState('');
  const [isDeleting, setIsDeleting] = useState(false);

  // Typewriter animation: types out suggestion letter by letter, holds, then backspaces in reverse
  useEffect(() => {
    if (batchSelected || cookieCutterSelected || photogrammetrySelected || !isFocused || prompt.trim().length > 0 || isGeneratingConcept) {
      setTypedText('');
      setIsDeleting(false);
      return;
    }

    const currentIdea = PROMPT_IDEAS[ideaIndex];
    let timer: ReturnType<typeof setTimeout>;

    if (!isDeleting) {
      if (typedText.length < currentIdea.length) {
        timer = setTimeout(() => {
          setTypedText(currentIdea.slice(0, typedText.length + 1));
        }, 34);
      } else {
        // Full suggestion typed: hold for 2.6s so user can read and press Tab
        timer = setTimeout(() => {
          setIsDeleting(true);
        }, 2600);
      }
    } else {
      if (typedText.length > 0) {
        timer = setTimeout(() => {
          setTypedText(currentIdea.slice(0, typedText.length - 1));
        }, 16);
      } else {
        // Finished backspacing: brief pause, then advance to next idea
        timer = setTimeout(() => {
          setIsDeleting(false);
          setIdeaIndex(prev => (prev + 1) % PROMPT_IDEAS.length);
        }, 300);
      }
    }

    return () => clearTimeout(timer);
  }, [batchSelected, cookieCutterSelected, photogrammetrySelected, isFocused, prompt, typedText, isDeleting, ideaIndex, isGeneratingConcept]);

  const handleProcessFile = useCallback(
    async (file: File) => {
      const url = URL.createObjectURL(file);
      try {
        const accepted = await onImageDropped(file, url);
        if (accepted === false) URL.revokeObjectURL(url);
        return accepted !== false;
      } catch (error) { URL.revokeObjectURL(url); throw error; }
    },
    [onImageDropped]
  );

  const stageImages = useCallback(async (incoming: File[]) => {
    if (!incoming.length || isGeneratingConcept) return;
    if (batchSelected) {
      const intake = stageBatchImages([], incoming);
      setIntakeError(intake.error);
      setStagedFiles(current => stageBatchImages(current, intake.files).files);
      return;
    }
    // A dropped file is one camera view. Disconnected subject parts are not
    // evidence of additional views; never silently split a user's picture.
    setPendingIntake(count => count + 1);
    setIntakeError('');
    try {
      const identified = await identifyImageFiles(incoming);
      if (cookieCutterSelected) setCookieCutterFiles([cutterImageFile(identified)]);
      // Keep unassigned folder contents intact until the user chooses their route.
      else setStagedFiles(current => appendMultiImageFiles(current, identified, 100000).files);
      // Staging is temporary. App's explicit Continue handlers retain the
      // chosen files; removing a staged mistake must not create library media.
    } catch (error) {
      setIntakeError(`Could not read image: ${String(error)}`);
    } finally {
      setPendingIntake(count => count - 1);
    }
  }, [isGeneratingConcept, batchSelected, cookieCutterSelected, setStagedFiles]);

  useEffect(() => {
    const handleLoadMedia = (e: Event) => {
      const customEvent = e as CustomEvent<{ files: File[] }>;
      if (customEvent.detail?.files?.length) {
        void stageImages(customEvent.detail.files);
      }
    };
    window.addEventListener('genie:load-media', handleLoadMedia);
    return () => window.removeEventListener('genie:load-media', handleLoadMedia);
  }, [stageImages]);

  const handleCopy = async () => {
    setPasteMenu(null);
    const isImageMode = typeof stagedFiles !== 'undefined' && Array.isArray(stagedFiles) && stagedFiles.length > 0;
    if (isImageMode) {
      const indices = typeof selectedImageIndices !== 'undefined' && selectedImageIndices.length > 0
        ? selectedImageIndices
        : stagedFiles.map((_, i) => i);
      const targetFile = stagedFiles[indices[0]];
      if (!targetFile) return;
      try {
        if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
          const pngBlob = await fileToPngBlob(targetFile);
          await navigator.clipboard.write([
            new ClipboardItem({ 'image/png': pngBlob })
          ]);
        } else if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(targetFile.name);
        }
      } catch (error) {
        if (typeof setIntakeError === 'function') {
          setIntakeError(`Could not copy image: ${String(error)}`);
        }
      }
      return;
    }

    const textarea = typeof textareaRef !== 'undefined' ? textareaRef.current : null;
    let textToCopy = prompt;
    if (textarea && textarea.selectionStart !== textarea.selectionEnd) {
      textToCopy = textarea.value.substring(textarea.selectionStart, textarea.selectionEnd);
    }
    if (!textToCopy) return;
    try {
      await navigator.clipboard.writeText(textToCopy);
    } catch {
      if (textarea) {
        textarea.focus();
        document.execCommand('copy');
      }
    }
  };

  const handleCut = async () => {
    setPasteMenu(null);
    const isImageMode = typeof stagedFiles !== 'undefined' && Array.isArray(stagedFiles) && stagedFiles.length > 0;
    if (isImageMode) {
      if (typeof handleCopy === 'function') await handleCopy();
      const indices = typeof selectedImageIndices !== 'undefined' && selectedImageIndices.length > 0
        ? selectedImageIndices
        : stagedFiles.map((_, i) => i);
      if (typeof setStagedFiles === 'function') {
        setStagedFiles(current => current.filter((_, i) => !indices.includes(i)));
      }
      if (typeof setStagedPreviews === 'function') {
        setStagedPreviews(current => current.filter((_, i) => !indices.includes(i)));
      }
      if (typeof setSelectedImageIndices === 'function') {
        setSelectedImageIndices([]);
      }
      return;
    }

    const textarea = typeof textareaRef !== 'undefined' ? textareaRef.current : null;
    if (!prompt) return;
    if (textarea && textarea.selectionStart !== textarea.selectionEnd) {
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const textToCut = textarea.value.substring(start, end);
      try {
        await navigator.clipboard.writeText(textToCut);
      } catch {
        textarea.focus();
        document.execCommand('cut');
        return;
      }
      const nextPrompt = prompt.slice(0, start) + prompt.slice(end);
      setPrompt(nextPrompt);
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (textareaRef.current) {
            textareaRef.current.focus();
            textareaRef.current.setSelectionRange(start, start);
          }
        });
      }
    } else {
      try {
        await navigator.clipboard.writeText(prompt);
      } catch {
        if (textarea) {
          textarea.focus();
          textarea.select();
          document.execCommand('cut');
          return;
        }
      }
      setPrompt('');
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => textareaRef.current?.focus());
      }
    }
  };

  const handleSelectAll = () => {
    setPasteMenu(null);
    const isImageMode = typeof stagedFiles !== 'undefined' && Array.isArray(stagedFiles) && stagedFiles.length > 0;
    if (isImageMode) {
      if (typeof setSelectedImageIndices === 'function') {
        setSelectedImageIndices(stagedFiles.map((_, i) => i));
      }
      return;
    }
    if (typeof textareaRef !== 'undefined' && textareaRef.current) {
      textareaRef.current.focus();
      textareaRef.current.select();
    }
  };

  const pasteFromMouse = async () => {
    setPasteMenu(null);
    try {
      if (typeof isTauri === 'function' && isTauri()) {
        const content = await invoke<{ image: string | null; text: string | null }>('read_native_clipboard');
        if (content.image) {
          const bytes = Uint8Array.from(atob(content.image), char => char.charCodeAt(0));
          await stageImages([new File([bytes], 'clipboard.png', { type: 'image/png' })]);
        } else if (content.text) {
          const textarea = textareaRef.current;
          const start = textarea?.selectionStart;
          const end = textarea?.selectionEnd;
          const text = content.text;
          setPrompt(current => start != null && end != null
            ? current.slice(0, start) + text + current.slice(end)
            : current ? `${current} ${text}` : text);
          requestAnimationFrame(() => textareaRef.current?.focus());
        }
        return;
      }
      if (navigator.clipboard?.read) {
        try {
          const items = await navigator.clipboard.read();
          const files: File[] = [];
          for (const item of items) {
            const type = item.types.find(t => t.startsWith('image/'));
            if (type) {
              files.push(new File([await item.getType(type)], 'clipboard.png', { type }));
            } else if (item.types.includes('text/plain') && typeof setPrompt === 'function') {
              const text = await (await item.getType('text/plain')).text();
              setPrompt(current => {
                const textarea = typeof textareaRef !== 'undefined' ? textareaRef.current : null;
                if (textarea && textarea.selectionStart != null && textarea.selectionEnd != null) {
                  const start = textarea.selectionStart;
                  const end = textarea.selectionEnd;
                  return current.slice(0, start) + text + current.slice(end);
                }
                return current ? `${current} ${text}` : text;
              });
              if (typeof requestAnimationFrame === 'function' && typeof textareaRef !== 'undefined') {
                requestAnimationFrame(() => textareaRef.current?.focus());
              }
            }
          }
          if (files.length) {
            await stageImages(files);
            return;
          }
          if (items.length) return;
        } catch {
          // If navigator.clipboard.read() fails, fall through to readText
        }
      }
      if (navigator.clipboard?.readText && typeof setPrompt === 'function') {
        const text = await navigator.clipboard.readText();
        if (text) {
          setPrompt(current => {
            const textarea = typeof textareaRef !== 'undefined' ? textareaRef.current : null;
            if (textarea && textarea.selectionStart != null && textarea.selectionEnd != null) {
              const start = textarea.selectionStart;
              const end = textarea.selectionEnd;
              return current.slice(0, start) + text + current.slice(end);
            }
            return current ? `${current} ${text}` : text;
          });
          if (typeof requestAnimationFrame === 'function' && typeof textareaRef !== 'undefined') {
            requestAnimationFrame(() => textareaRef.current?.focus());
          }
        }
      }
    } catch (error) {
      setIntakeError(`Clipboard paste failed: ${String(error)}`);
    }
  };

  useEffect(() => {
    let disposed = false;
    let urls: string[] = [];
    void (async () => {
      const next: string[] = [];
      for (const file of stagedFiles.slice(0, 48)) {
        if (disposed) break;
        try { next.push(await createBoundedPreview(file, 160)); }
        catch { next.push(''); }
      }
      urls = next.filter(Boolean);
      if (disposed) urls.forEach(url => URL.revokeObjectURL(url));
      else setStagedPreviews(next);
    })();
    return () => {
      disposed = true;
      urls.forEach(url => URL.revokeObjectURL(url));
    };
  }, [stagedFiles]);

  useEffect(() => {
    const handlePaste = (event: ClipboardEvent) => {
      const images = Array.from(event.clipboardData?.files || []).filter(file => file.type.startsWith('image/'));
      if (!images.length) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      stageImages(images);
    };
    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [stageImages]);

  const continuePendingRef = useRef(false);
  const handleContinueImages = useCallback(async () => {
    if (pendingIntake) return;
    if (needsToolChoice) {
      setActiveActionMenu('plug');
      requestAnimationFrame(() => addMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitemcheckbox"]')?.focus());
      return;
    }
    if (photogrammetrySelected && (stagedFiles.length < 2 || stagedFiles.length > MAX_IMAGES)) {
      setIntakeError(`Add 2–${MAX_IMAGES} photos of the same object for Advanced photogrammetry.`);
      return;
    }
    if (continuePendingRef.current) return;
    continuePendingRef.current = true;
    setPendingIntake(count => count + 1);
    try {
      if (cookieCutterSelected) {
        onOpenCookieCutter?.({ kind: 'image', file: cutterImageFile(stagedFiles) });
        return;
      }
      if (batchSelected) {
        if (stagedFiles.length) { await useMediaLibraryStore.getState().importFiles(stagedFiles); onOpenBatch?.(stagedFiles); }
        return;
      }
      const route = imageIntakeRoute(stagedFiles.length);
      if (route === 'single') {
        const file = stagedFiles[0];
        if (await handleProcessFile(file)) {
          setStagedFiles([]);
          setStagedPreviews([]);
          setSelectedImageIndices([]);
        } else if (useProjectStore.getState().saveError) throw new Error(useProjectStore.getState().saveError!);
      } else if (route === 'multiview') {
        const accepted = await onMultipleImages(stagedFiles, legacyGeneration ? multiViewModelId : 'da3-base');
        if (accepted === false && useProjectStore.getState().saveError) throw new Error(useProjectStore.getState().saveError!);
      }
    } catch (error) { setIntakeError(`Could not retain images: ${String(error)}. Try Continue again.`); }
    finally { continuePendingRef.current = false; setPendingIntake(count => Math.max(0, count - 1)); }
  }, [handleProcessFile, onMultipleImages, stagedFiles, pendingIntake, multiViewModelId, legacyGeneration, batchSelected, cookieCutterSelected, photogrammetrySelected, needsToolChoice, onOpenCookieCutter, onOpenBatch, setStagedFiles]);

  const onDrop = useCallback(
    (accepted: File[]) => {
      void stageImages(accepted);
    },
    [stageImages]
  );

  const handleMediaLibraryDrop = useCallback((event: React.DragEvent<HTMLElement>) => {
    const encodedIds = event.dataTransfer.getData(MEDIA_LIBRARY_DRAG_TYPE);
    const documentId = event.dataTransfer.getData(DOCUMENT_DRAG_TYPE);
    if (!encodedIds && !documentId) return;
    event.preventDefault();
    event.stopPropagation();
    setIsLibraryDragActive(false);
    if (isGeneratingConcept) return;
    if (documentId) {
      void documentImageFile(documentId).then(file => stageImages([file]))
        .catch(error => setIntakeError(error instanceof Error ? error.message : String(error)));
      return;
    }
    const ids = parseMediaDragIds(encodedIds);
    if (!ids.length) return;
    void useMediaLibraryStore.getState().filesForIds(ids)
      .then(files => stageImages(files))
      .catch(error => setIntakeError(error instanceof Error ? error.message : String(error)));
  }, [stageImages, isGeneratingConcept]);

  const [isLibraryDragActive, setIsLibraryDragActive] = useState(false);
  useEffect(() => {
    const hover = (event: Event) => setIsLibraryDragActive(Boolean((event as CustomEvent<boolean>).detail) && !isGeneratingConcept);
    const drop = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      setIsLibraryDragActive(false);
      if (!id || isGeneratingConcept) return;
      void documentImageFile(id).then(file => stageImages([file]))
        .catch(error => setIntakeError(error instanceof Error ? error.message : String(error)));
    };
    window.addEventListener('genie:document-pointer-hover', hover);
    window.addEventListener('genie:document-pointer-drop', drop);
    return () => { window.removeEventListener('genie:document-pointer-hover', hover); window.removeEventListener('genie:document-pointer-drop', drop); };
  }, [stageImages, isGeneratingConcept]);
  const mediaSelectionResetVersion = useMediaLibraryStore(state => state.selectionResetVersion);
  useEffect(() => { setIsLibraryDragActive(false); }, [mediaSelectionResetVersion]);
  useEffect(() => listenForMediaDragReset(window, () => setIsLibraryDragActive(false)), []);
  const handleLibraryDragOver = (event: React.DragEvent<HTMLElement>) => {
    if (!Array.from(event.dataTransfer.types).some(type => type === MEDIA_LIBRARY_DRAG_TYPE || type === DOCUMENT_DRAG_TYPE)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = isGeneratingConcept ? 'none' : 'copy';
    setIsLibraryDragActive(!isGeneratingConcept);
  };

  const { getRootProps, getInputProps, isDragActive: isFileDragActive } = useDropzone({
    onDrop,
    accept: ACCEPTED_TYPES,
    multiple: true,
    noClick: true, // Allow clicking inside text area without opening file dialog
    disabled: isGeneratingConcept,
  });
  const isDragActive = isFileDragActive || isLibraryDragActive;

  const handleManualFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      void stageImages(Array.from(e.target.files));
      e.target.value = '';
    }
  };

  const handleSubmitPrompt = useCallback(async () => {
    if (photogrammetrySelected) return;
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt || isGeneratingConcept) return;
    if (cookieCutterSelected) { onOpenCookieCutter?.({ kind: 'prompt', prompt: cleanPrompt, modelId: selectedModelId }); return; }
    if (batchSelected) { setActiveActionMenu('batch-prompt'); return; }
    await onPromptSubmit?.(cleanPrompt, selectedModelId, viewMode, enable3DOptimizer);
  }, [prompt, onPromptSubmit, batchSelected, cookieCutterSelected, photogrammetrySelected, onOpenCookieCutter, isGeneratingConcept, selectedModelId, viewMode, enable3DOptimizer]);

  const workspaceProject = useProjectStore(store => store.projectName);
  useEffect(() => companionWorkspace.setIntake(file => stageImages([file])), [stageImages]);
  useCompanionWorkspace({
    screen: 'drop', priority: 10,
    authority: stagedFiles,
    view: { project: workspaceProject, mode: cookieCutterSelected ? 'Cookie cutter' : batchSelected ? 'Batch processing' : stagedFiles.length ? 'Image to 3D' : 'Text to 3D', stage: 'Input', prompt: photogrammetrySelected ? '' : prompt,
      inputs: stagedFiles.slice(0, 48).map((file, order) => ({ id: companionWorkspace.fileId(file), name: file.name, order, selected: true, role: 'staged' as const,
        preview: companionWorkspace.preview(companionWorkspace.fileId(file), file) })),
      fields: [{ id: 'model', label: 'Model', readOnly: (!legacyGeneration && !cookieCutterSelected) || companionModels.length === 0 || (cookieCutterSelected && stagedFiles.length > 0),
        value: cookieCutterSelected ? stagedFiles.length ? 'Image outline' : selectedModelId : legacyGeneration ? selectedModelId : 'Hunyuan3D 2.1 · Single image',
        ...((legacyGeneration || cookieCutterSelected) && companionModels.length ? { options: companionModels } : {}) },
        ...(onSelectBatch && onClearBatch ? [{ id: 'batch_mode', label: 'Batch processing', value: batchSelected }] : []),
        ...(onSelectCookieCutter && onClearCookieCutter ? [{ id: 'cookie_cutter_mode', label: 'Cookie cutter', value: cookieCutterSelected }] : []),
        ...(!stagedFiles.length && !cookieCutterSelected && !photogrammetrySelected ? [{ id: 'view_mode', label: 'View', value: viewMode, options: VIEW_OPTIONS.map(option => ({ id: option.id, label: option.label })) }] : [])],
      actions: [{ id: 'continue', label: cookieCutterSelected ? 'Create cookie cutter' : batchSelected ? 'Review batch' : stagedFiles.length ? 'Review input' : 'Generate image proposals',
        enabled: !isGeneratingConcept && !pendingIntake && !needsToolChoice && (stagedFiles.length > 0 || Boolean(prompt.trim())),
        reason: pendingIntake ? 'Wait for input preparation.' : needsToolChoice ? 'Choose Batch processing.' : 'Add an image or enter a prompt.' },
        ...stagedFiles.slice(0, 48).map(file => ({ id: `remove:${companionWorkspace.fileId(file)}`, label: 'Remove', enabled: !isGeneratingConcept && !pendingIntake }))],
      notice: stagedFiles.length > 48 ? 'Showing the first 48 staged inputs. Review the full collection on desktop.' : intakeError || (batchSelected ? 'Batch images are individual jobs.' : '') },
    edit: (field, value) => {
      if (field === 'prompt' && !photogrammetrySelected) setPrompt(String(value));
      else if (field === 'view_mode') handleSelectViewMode(String(value));
      else if (field === 'batch_mode') { if (value) selectTool('batch'); else onClearBatch?.(); }
      else if (field === 'photogrammetry_mode') { if (value) selectTool('photogrammetry'); else onClearPhotogrammetry?.(); }
      else if (field === 'cookie_cutter_mode') { if (value) selectTool('cutter'); else onClearCookieCutter?.(); }
      else if (field === 'model' && (legacyGeneration || cookieCutterSelected) && companionModels.some(model => model.id === value)) {
        if (photogrammetrySelected) handleSelectMultiViewModel(String(value)); else handleSelectModel(String(value));
      } else throw new Error('Choose an available desktop option.');
    },
    act: async action => {
      if (action.startsWith('remove:')) {
        setStagedPreviews([]); setSelectedImageIndices([]);
        setStagedFiles(current => current.filter(file => companionWorkspace.fileId(file) !== action.slice(7)));
      } else if (action === 'continue') { if (stagedFiles.length) await handleContinueImages(); else await handleSubmitPrompt(); }
      else throw new Error('This action is unavailable.');
    },
  });

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmitPrompt();
    } else if (e.key === 'Tab' && !prompt.trim() && !selectedTool) {
      e.preventDefault();
      setPrompt(PROMPT_IDEAS[ideaIndex]);
    }
  };

  const containerRef = useRef<HTMLDivElement>(null);
  const glowGridRef = useRef<HTMLDivElement>(null);

  const handleMouseMove = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (!containerRef.current || !glowGridRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    containerRef.current.style.setProperty('--mouse-x', `${x}px`);
    containerRef.current.style.setProperty('--mouse-y', `${y}px`);
    glowGridRef.current.style.opacity = '1';
  }, []);

  const handleMouseLeave = useCallback(() => {
    if (glowGridRef.current) {
      glowGridRef.current.style.opacity = '0';
    }
  }, []);

  const hasText = !photogrammetrySelected && prompt.trim().length > 0;
  const hasStagedImages = stagedFiles.length > 0;
  const hasImageIntake = hasStagedImages;
  const hasAction = hasText || hasStagedImages || isGeneratingConcept;

  return (
    <div
      ref={containerRef}
      data-genie-omnibox
      onMouseMove={handleMouseMove}
      onMouseLeave={handleMouseLeave}
      onDragEnter={handleLibraryDragOver}
      onDragOver={handleLibraryDragOver}
      onDrop={handleMediaLibraryDrop}
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '24px clamp(12px, 50% - 146px, 24px)',
        position: 'relative',
        overflow: 'hidden',
      }}
    >
      {/* Base subtle background grid with Tron pulse on startup */}
      <motion.div
        initial={isIntro ? { opacity: 0.16 } : { opacity: 0.035 }}
        animate={{ opacity: 0.035 }}
        transition={{ duration: 1.2, ease: 'easeOut' }}
        style={{
          position: 'absolute',
          inset: 0,
          backgroundImage: 'linear-gradient(var(--blue-500) 1px, transparent 1px), linear-gradient(90deg, var(--blue-500) 1px, transparent 1px)',
          backgroundSize: '48px 48px',
          pointerEvents: 'none',
        }}
      />

      {/* Interactive mouse hover wireframe grid glow layer (wireframe only, zero bg tint) */}
      <div
        ref={glowGridRef}
        style={{
          position: 'absolute',
          inset: 0,
          pointerEvents: 'none',
          opacity: 0,
          transition: 'opacity 0.35s ease',
          WebkitMaskImage: 'radial-gradient(200px circle at var(--mouse-x, -500px) var(--mouse-y, -500px), black 0%, rgba(0,0,0,0.6) 45%, transparent 75%)',
          maskImage: 'radial-gradient(200px circle at var(--mouse-x, -500px) var(--mouse-y, -500px), black 0%, rgba(0,0,0,0.6) 45%, transparent 75%)',
          backgroundImage: 'linear-gradient(rgba(96, 165, 250, 0.16) 1.2px, transparent 1.2px), linear-gradient(90deg, rgba(96, 165, 250, 0.16) 1.2px, transparent 1.2px)',
          backgroundSize: '48px 48px',
          filter: 'drop-shadow(0 0 2px rgba(96, 165, 250, 0.2))',
        }}
      />

      {/* Hidden file input for plus button */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".png,.jpg,.jpeg,.webp"
        style={{ display: 'none' }}
        onChange={handleManualFileSelect}
      />

      {/* Folder intake uses the same staging and tool choice as drop/paste. */}
      <input
        ref={node => {
          folderInputRef.current = node;
          node?.setAttribute('webkitdirectory', '');
          node?.setAttribute('directory', '');
        }}
        type="file"
        accept=".png,.jpg,.jpeg,.webp"
        multiple
        style={{ display: 'none' }}
        onChange={e => {
          const raw = Array.from(e.target.files || []);
          e.target.value = '';
          const chosen = raw.filter(file => /\.(png|jpe?g|webp)$/i.test(file.name));
          if (chosen.length > 0) {
            if (!selectedTool) setUnassignedFolder(true);
            void stageImages(chosen);
          }
        }}
      />

      {/* App title: starts dead-center during intro and glides up with fluid motion */}
      <motion.div
        initial={isIntro ? { y: 115 } : { y: 0 }}
        animate={{ y: 0 }}
        transition={{
          duration: 0.55,
          delay: isIntro ? 0.42 : 0,
          ease: [0.16, 1, 0.3, 1], // Fluid Apple/Tron deceleration curve
        }}
        style={{ marginBottom: 36, textAlign: 'center', position: 'relative', zIndex: 1 }}
      >
        <motion.div
          data-guide-anchor="wordmark"
          animate={isIntro ? {
            filter: [
              'drop-shadow(0 0 35px rgba(96,165,250,0.9)) drop-shadow(0 0 70px rgba(167,139,250,0.6))',
              'drop-shadow(0 0 18px rgba(96,165,250,0.5)) drop-shadow(0 0 36px rgba(167,139,250,0.3))',
              'drop-shadow(0 0 8px rgba(96,165,250,0.25))',
            ],
            scale: [0.98, 1.02, 1],
          } : {}}
          transition={{ duration: 0.85, ease: 'easeOut' }}
          style={{
            fontSize: 48, fontWeight: 800, letterSpacing: '-2px', lineHeight: 1,
            background: 'linear-gradient(135deg, #60A5FA 0%, #A78BFA 50%, #60A5FA 100%)',
            backgroundSize: '200%',
            WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent',
            backgroundClip: 'text',
            animation: 'shimmer 3s linear infinite',
          }}
        >
          Genie 3D
        </motion.div>
      </motion.div>

      {/* ── Modern Omnibox ── */}
      <motion.div
        {...(getRootProps({
          onClick: (event: React.MouseEvent<HTMLElement>) => {
            if (event.defaultPrevented || event.button !== 0) return;
            const control = (event.target as Element).closest('button, input, textarea, select, a, label, [role="button"], [role="menu"], [role^="menuitem"], [tabindex], [contenteditable]:not([contenteditable="false"])');
            if (control && control !== event.currentTarget) return;
            const textarea = textareaRef.current;
            if (!textarea || textarea.disabled || textarea.readOnly || !textarea.getClientRects().length) return;
            textarea.focus({ preventScroll: true });
          },
        }) as any)}
        data-genie-document-drop-target
        className="genie-omnibox"
        data-drag-active={isDragActive}
        onDragEnterCapture={handleLibraryDragOver}
        onDragOverCapture={handleLibraryDragOver}
        onDragLeaveCapture={event => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setIsLibraryDragActive(false);
          }
        }}
        onDropCapture={handleMediaLibraryDrop}
        onContextMenu={event => {
          if ((event.target as HTMLElement).closest('button, [role="button"], input[type="file"]')) return;
          event.preventDefault();
          event.stopPropagation();
          const menuWidth = 175;
          const menuHeight = 150;
          const x = Math.max(10, Math.min(event.clientX, window.innerWidth - menuWidth - 10));
          const y = Math.max(10, Math.min(event.clientY, window.innerHeight - menuHeight - 10));
          setPasteMenu({ x, y });
        }}
        initial={isIntro ? { opacity: 0, scale: 0.94, y: 16 } : { opacity: 1, scale: 1, y: 0 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        transition={{
          duration: 0.45,
          delay: isIntro ? 0.85 : 0.15,
          ease: [0.16, 1, 0.3, 1],
        }}
        style={{
          width: '100%',
          maxWidth: 640,
          minHeight: 148,
          borderRadius: 22,
          position: 'relative',
          border: isDragActive
            ? '1.5px dashed var(--blue-400)'
            : 'none',
          display: 'flex',
          flexDirection: 'column',
          padding: '18px 12px 12px',
          gap: 10,
          transition: 'all 0.22s cubic-bezier(0.4, 0, 0.2, 1)',
          zIndex: 50,
        }}
        data-guide-anchor="omnibox"
        data-guide-files={stagedFiles.length}
      >
        {/* Keep glass off the content ancestor so nested popups can blur the scene behind it. */}
        <div aria-hidden="true" style={{
          position: 'absolute',
          inset: 0,
          borderRadius: 'inherit',
          pointerEvents: 'none',
          zIndex: -1,
          background: isDragActive
            ? 'rgba(59, 130, 246, 0.08)'
            : isFocused
            ? 'rgba(14, 14, 26, 0.85)'
            : 'rgba(14, 14, 26, 0.62)',
          backdropFilter: 'blur(20px) saturate(1.4)',
          WebkitBackdropFilter: 'blur(20px) saturate(1.4)',
          transition: 'background 0.22s cubic-bezier(0.4, 0, 0.2, 1)',
        }} />
        {/* Focus stays within the composer while moving between its input and tools. */}
        <OmniboxBorder />
        <input {...getInputProps()} />

        {/* Drag Overlay */}
        <AnimatePresence>
          {isDragActive && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              style={{
                position: 'absolute',
                inset: 0,
                borderRadius: 22,
                background: 'rgba(10, 16, 32, 0.88)',
                backdropFilter: 'blur(8px)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 12,
                zIndex: 20,
                pointerEvents: 'none',
              }}
            >
              <span style={{ fontSize: 24 }}>✨</span>
              <span style={{ fontSize: 17, fontWeight: 600, color: 'var(--blue-400)' }}>
                Release to add image{stagedFiles.length ? 's' : ''}
              </span>
            </motion.div>
          )}
        </AnimatePresence>

        {hasImageIntake && (
          <div style={{ display: 'flex', gap: 8, overflowX: 'auto', padding: '0 6px 2px', position: 'relative', zIndex: 2 }}>
              {stagedFiles.slice(0, 48).map((file, index) => {
                const isSelected = selectedImageIndices.includes(index);
                return (
                  <div
                    key={`${file.webkitRelativePath || file.name}-${file.size}-${file.lastModified}`}
                    onClick={() => {
                      setSelectedImageIndices(prev =>
                        prev.includes(index) ? prev.filter(i => i !== index) : [...prev, index]
                      );
                    }}
                    onContextMenu={e => {
                      e.preventDefault();
                      e.stopPropagation();
                      setSelectedImageIndices([index]);
                      const menuWidth = 175;
                      const menuHeight = 150;
                      const x = Math.max(10, Math.min(e.clientX, window.innerWidth - menuWidth - 10));
                      const y = Math.max(10, Math.min(e.clientY, window.innerHeight - menuHeight - 10));
                      setPasteMenu({ x, y });
                    }}
                    style={{
                      width: 72,
                      height: 72,
                      borderRadius: 10,
                      overflow: 'hidden',
                      position: 'relative',
                      flex: '0 0 auto',
                      background: 'rgba(255,255,255,0.04)',
                      border: isSelected ? '2px solid var(--blue-400)' : '1px solid var(--border)',
                      boxShadow: isSelected ? '0 0 14px rgba(59, 130, 246, 0.6)' : 'none',
                      cursor: 'pointer',
                      transition: 'border-color 0.15s ease, box-shadow 0.15s ease',
                    }}
                  >
                    {stagedPreviews[index]
                      ? <img src={stagedPreviews[index]} alt={file.name} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                      : <div aria-label={`Preparing ${file.name}`} style={{ width: '100%', height: '100%', background: 'rgba(255,255,255,.04)' }} />}
                    <button
                      type="button"
                      aria-label={`Remove ${file.name}`}
                      disabled={isGeneratingConcept}
                      onClick={e => {
                        e.stopPropagation();
                        setStagedPreviews([]);
                        setSelectedImageIndices(prev => prev.filter(i => i !== index));
                        setStagedFiles(previous => previous.filter((_, itemIndex) => itemIndex !== index));
                      }}
                      style={{
                        position: 'absolute', top: 3, right: 3, width: 20, height: 20, borderRadius: '50%',
                        border: '1px solid rgba(255,255,255,0.22)', background: 'rgba(5,5,10,0.78)', color: '#fff',
                        display: 'grid', placeItems: 'center', padding: 0, cursor: 'pointer', lineHeight: 1,
                      }}
                    >
                      <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                        <path d="M4 4l8 8m0-8-8 8" />
                      </svg>
                    </button>
                  </div>
                );
              })}
          </div>
        )}
        {batchSelected && stagedFiles.length > 0 && <div style={{ fontSize: 11, color: 'var(--text-muted)', margin: '7px 0 12px' }}>{stagedFiles.length.toLocaleString()} images staged{stagedFiles.length > 48 ? ' · showing the first 48' : ''} · Press Enter or click the arrow to review</div>}

        {/* Textarea Input Area - Vertically Centered */}
        <div style={{ flex: 1, display: hasImageIntake ? 'none' : 'flex', flexDirection: 'column', paddingInline: 8, minHeight: 48 }}>
          <div style={{ position: 'relative', width: '100%' }}>
            <textarea
              ref={textareaRef}
              value={photogrammetrySelected ? '' : prompt}
              aria-label={photogrammetrySelected ? 'Advanced photogrammetry photos' : 'Describe your idea'}
              readOnly={photogrammetrySelected}
              onChange={e => setPrompt(e.target.value)}
              onFocus={() => setIsFocused(true)}
              onBlur={() => setIsFocused(false)}
              onKeyDown={handleKeyDown}
              disabled={isGeneratingConcept}
              placeholder={
                isGeneratingConcept
                  ? "Synthesizing isolated 2D concept with diffusion"
                  : cookieCutterSelected
                  ? 'Drop an image or describe your cookie cutter'
                  : batchSelected
                  ? 'Drop images or describe the models you want to create'
                  : photogrammetrySelected
                  ? 'Drop photos of the same object from different angles'
                  : isFocused
                  ? ""
                  : "Drop an image or describe your 3D model"
              }
              rows={2}
              style={{
                width: '100%',
                display: 'block',
                background: 'transparent',
                border: 'none',
                outline: 'none',
                color: 'var(--text-primary)',
                fontFamily: 'inherit',
                fontSize: 15,
                lineHeight: 1.45,
                minHeight: 44,
                resize: 'none',
                padding: 0,
                margin: 0,
                opacity: isGeneratingConcept ? 0.6 : 1,
                position: 'relative',
                zIndex: 2,
              }}
            />

            {/* Typewriter Animated Suggestion with Tab Key Badge */}
            {!selectedTool && isFocused && !hasText && !isGeneratingConcept && (
              <div
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  right: 0,
                  pointerEvents: 'none',
                  userSelect: 'none',
                  fontSize: 15,
                  lineHeight: 1.45,
                  fontFamily: 'inherit',
                  color: 'rgba(148, 163, 184, 0.65)',
                  zIndex: 1,
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                }}
              >
                <span>{typedText}</span>
                {/* Muted Keycap Tab Badge */}
                {typedText.length > 0 && (
                  <span
                    onClick={() => setPrompt(PROMPT_IDEAS[ideaIndex])}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      padding: '1px 6px',
                      borderRadius: 4,
                      background: 'rgba(255, 255, 255, 0.07)',
                      border: '1px solid rgba(255, 255, 255, 0.14)',
                      boxShadow: '0 1px 2px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.08)',
                      fontSize: 10.5,
                      fontWeight: 600,
                      letterSpacing: '0.03em',
                      color: 'var(--text-muted)',
                      pointerEvents: 'auto',
                      cursor: 'pointer',
                      verticalAlign: '1px',
                      marginLeft: 6,
                      lineHeight: '14px',
                      transition: 'all 0.15s ease',
                    }}
                    onMouseEnter={e => {
                      e.currentTarget.style.background = 'rgba(59, 130, 246, 0.16)';
                      e.currentTarget.style.borderColor = 'rgba(96, 165, 250, 0.35)';
                      e.currentTarget.style.color = 'var(--text-primary)';
                    }}
                    onMouseLeave={e => {
                      e.currentTarget.style.background = 'rgba(255, 255, 255, 0.07)';
                      e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.14)';
                      e.currentTarget.style.color = 'var(--text-muted)';
                    }}
                    title="Press Tab or click to insert this prompt idea"
                  >
                    Tab
                  </span>
                )}
              </div>
            )}


          </div>
        </div>

        {/* Bottom Action Bar */}
        <div className="home-actions" style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8,
          marginTop: 'auto',
          position: 'relative',
          zIndex: 50, // Higher than the SVG gradient border (zIndex: 15) so tooltips render completely on top
        }}>
          {/* Shared appearance and motion keep the composer actions consistent. */}
          <div ref={addMenuRef} className="home-input-actions">
            {(['add', 'plug'] as const).map(action => {
              const isBatchPromptChoice = action === 'plug' && activeActionMenu === 'batch-prompt';
              const isOpen = activeActionMenu === action || isBatchPromptChoice;
              const isToolPill = action === 'plug' && Boolean(selectedTool);
              const selectedToolLabel = cookieCutterSelected ? 'Cookie cutter' : photogrammetrySelected ? 'Advanced photogrammetry' : 'Batch processing';
              const label = action === 'add' ? 'Add images' : isBatchPromptChoice ? 'Batch prompt options' : 'Modes';
              const options: { label: string; description?: string; badge?: string; promptMode?: 'randomized' | 'custom'; multiple?: boolean; folder?: boolean; phone?: boolean; editor?: boolean; batch?: boolean; cutter?: boolean; photo?: boolean; emptyScene?: boolean; icon: React.ComponentProps<typeof ConnectionIcon>['variant'] }[] = isBatchPromptChoice
                ? [
                    { label: 'Auto', description: 'Create a varied list from your idea', promptMode: 'randomized', icon: 'layers' },
                    { label: 'Manual', description: 'Write or edit every prompt yourself', promptMode: 'custom', icon: 'layers' },
                  ]
                : action === 'add'
                ? [
                    { label: 'Select images', multiple: !cookieCutterSelected, icon: 'images' as const },
                    ...(!cookieCutterSelected ? [
                      { label: 'Choose a folder', folder: true, icon: 'folder' as const },
                    ] : []),
                    ...(cookieCutterSelected && onOpenCookieCutter ? [{ label: 'Open editor', editor: true, icon: 'cutter' as const }] : []),
                    { label: 'Send from phone', phone: true, icon: 'phone' },
                  ]
                : [
                    { label: 'Batch processing', description: needsToolChoice ? 'Separate models from independent images' : undefined, batch: true, icon: 'batch' },
                    ...(onOpenCookieCutter && !needsToolChoice ? [{ label: 'Cookie cutter', badge: 'EXPERIMENTAL', cutter: true, icon: 'cutter' as const }] : []),
                    ...(onOpenEmptyScene && !needsToolChoice ? [{ label: 'Empty 3D Scene', description: 'Model and sculpt from scratch', emptyScene: true, icon: 'axes' as const }] : []),
                  ];
              return (
                <div key={action} style={{
                  position: 'relative',
                  display: 'flex',
                  alignItems: 'center',
                  flexShrink: isToolPill ? 1 : 0,
                  minWidth: 0,
                  maxWidth: isToolPill ? 'calc(100% - 44px)' : undefined,
                  borderRadius: 999,
                  background: isToolPill ? 'rgba(59, 130, 246, 0.12)' : undefined,
                  boxShadow: isToolPill ? 'inset 0 0 0 1px rgba(96, 165, 250, 0.35)' : undefined,
                }}>
                  {isOpen && (
                    <div
                      role="menu"
                      aria-label={label}
                      onKeyDown={event => {
                        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
                        event.preventDefault();
                        const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role^="menuitem"]:not(:disabled)'));
                        const current = items.indexOf(document.activeElement as HTMLButtonElement);
                        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : event.key === 'ArrowDown' ? (current + 1) % items.length : (current - 1 + items.length) % items.length;
                        items[next]?.focus();
                      }}
                      className={`popup-glass-surface omnibox-popup${isBatchPromptChoice || (action === 'plug' && needsToolChoice) ? ' omnibox-tool-choice' : ''}`}
                      style={{
                        position: 'absolute',
                        left: isBatchPromptChoice ? -44 : 0,
                        bottom: 44,
                        minWidth: `min(${action === 'add' ? 232 : needsToolChoice || isBatchPromptChoice ? 300 : 272}px, calc(100vw - 96px))`,
                        maxWidth: 'calc(100vw - 96px)',
                        padding: 6,
                        borderRadius: 16,
                        zIndex: 1000,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 2,
                      }}
                    >
                      {isBatchPromptChoice && <div className="omnibox-tool-choice-heading">
                        <strong>What would you like to do next?</strong>
                        <span>Choose how to build your batch prompts</span>
                      </div>}
                      {action === 'plug' && needsToolChoice && <div className="omnibox-tool-choice-heading" role="status">
                        <strong>Choose a mode for your images</strong>
                        <span>{stagedFiles.length.toLocaleString()} images ready · choose how to use them</span>
                      </div>}
                      {options.map((option) => {
                        const optionSelected = option.promptMode ? batchPromptMode === option.promptMode : Boolean((option.batch && batchSelected) || (option.cutter && cookieCutterSelected) || (option.photo && photogrammetrySelected));
                        return (
                        <button
                          key={option.label}
                          type="button"
                          role={option.promptMode ? 'menuitemradio' : option.batch || option.cutter || option.photo ? 'menuitemcheckbox' : 'menuitem'}
                          aria-checked={option.promptMode || option.cutter || option.batch || option.photo ? optionSelected : undefined}
                          disabled={pendingIntake > 0 || isGeneratingConcept || (option.photo && singleStagedFiles.length > MAX_IMAGES)}
                          className="omnibox-popup-row"
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 11,
                            width: '100%',
                            minHeight: 44,
                            padding: '6px 10px',
                            background: optionSelected ? 'rgba(59, 130, 246, 0.12)' : 'transparent',
                            border: 'none',
                            borderRadius: 9,
                            color: 'var(--text-primary)',
                            fontSize: 14,
                            fontWeight: 500,
                            cursor: 'pointer',
                            textAlign: 'left',
                            whiteSpace: 'normal',
                            outline: 'none',
                            transition: 'background 0.12s ease, color 0.12s ease',
                            boxSizing: 'border-box',
                          }}
                          onMouseEnter={(e) => {
                            e.currentTarget.style.background = 'rgba(59, 130, 246, 0.12)';
                            e.currentTarget.style.color = '#FFFFFF';
                          }}
                          onMouseLeave={(e) => {
                            e.currentTarget.style.background = optionSelected ? 'rgba(59, 130, 246, 0.12)' : 'transparent';
                            e.currentTarget.style.color = 'var(--text-primary)';
                          }}
                          onClick={() => {
                            if (option.promptMode) {
                              setBatchPromptMode(option.promptMode);
                              if (option.promptMode === 'custom') {
                                if (customPrompts.source !== prompt) setCustomPrompts({ source: prompt, prompts: prompt.split(/\r?\n/).map(line => line.trim()).filter(Boolean) });
                                setActiveActionMenu(null);
                                setCustomPromptsOpen(true);
                              } else {
                                setActiveActionMenu(null);
                                const count = autoBatchIterations(prompt);
                                if (count !== null && validAutoBatchIterations(String(count)) !== null) {
                                  openAutoPrompts(count);
                                } else if (autoDraft?.source === prompt && autoDraft.plan) {
                                  openAutoPrompts(autoDraft.count);
                                } else {
                                  if (iterationsDraft.source !== prompt) setIterationsDraft({ source: prompt, value: count === null ? '' : String(count) });
                                  setIterationsOpen(true);
                                }
                              }
                              return;
                            }
                            setActiveActionMenu(null);
                            if (option.emptyScene) { onOpenEmptyScene?.(); return; }
                            if (option.cutter || option.batch || option.photo) { selectTool(option.cutter ? 'cutter' : option.batch ? 'batch' : 'photogrammetry'); return; }
                            if (action === 'plug' && option.multiple === undefined) return;
                            if (option.phone) {
                              phonePanelRef.current?.open();
                            } else if (option.editor) {
                              onOpenCookieCutter?.();
                            } else if (option.folder) {
                              if (isTauri()) {
                                void (async () => {
                                  try {
                                    const picked = await invoke<{
                                      folderPath: string;
                                      files: Array<{ name: string; path: string; mimeType: string; bytesBase64: string }>;
                                    } | null>('pick_folder_images');
                                    if (!picked || !picked.files?.length) return;
                                    const files = picked.files.map(item => {
                                      const binary = atob(item.bytesBase64);
                                      const bytes = new Uint8Array(binary.length);
                                      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
                                      return new File([bytes], item.name, { type: item.mimeType || 'image/png' });
                                    });
                                    if (files.length > 0) {
                                      if (!selectedTool) setUnassignedFolder(true);
                                      void stageImages(files);
                                    }
                                  } catch (error) {
                                    setIntakeError(`Could not open folder: ${String(error)}`);
                                  }
                                })();
                              } else {
                                folderInputRef.current?.click();
                              }
                            } else if (fileInputRef.current) {
                              fileInputRef.current.multiple = Boolean(option.multiple);
                              fileInputRef.current.click();
                            }
                          }}
                        >
                          <span className="omnibox-popup-icon" aria-hidden="true">{option.promptMode ?
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                              {option.promptMode === 'randomized' ? <><path d="m17 3 4 4-4 4M3 17h3c5 0 7-10 12-10h3M17 13l4 4-4 4M3 7h3c1.5 0 2.8.9 4 2.3M14 14.7c1.2 1.4 2.5 2.3 4 2.3h3" /></> : <><path d="m14 5 5 5M4 20l5-1L21 7a2 2 0 0 0-5-5L4 14Z" /><path d="M12 20h8" /></>}
                            </svg> : <ConnectionIcon variant={option.icon} />}</span>
                          <span className="omnibox-tool-option-text">
                            <span style={{ display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                              <span>{option.label}</span>
                              {option.badge && (
                                <span style={{
                                  fontSize: 9.5,
                                  fontWeight: 700,
                                  textTransform: 'uppercase',
                                  letterSpacing: '0.06em',
                                  padding: '2px 6px',
                                  borderRadius: 4,
                                  background: 'rgba(167, 139, 250, 0.16)',
                                  border: '1px solid rgba(167, 139, 250, 0.35)',
                                  color: '#C4B5FD',
                                  lineHeight: 1.3,
                                }}>{option.badge}</span>
                              )}
                            </span>
                            {option.description && <small>{option.description}</small>}
                          </span>
                          {optionSelected && <span aria-hidden="true" style={{ marginLeft: 'auto', paddingLeft: 16, color: '#93C5FD' }}>✓</span>}
                        </button>
                      );})}
                    </div>
                  )}
                  <button
                    ref={action === 'plug' ? connectionsButtonRef : undefined}
                    type="button"
                    className={`omnibox-action-trigger ${isToolPill ? 'has-mode' : action === 'add' ? 'is-add' : 'is-modes'}`}
                    data-guide-anchor={action === 'plug' ? 'modes' : undefined}
                    disabled={pendingIntake > 0 || isGeneratingConcept}
                    aria-label={isToolPill ? selectedToolLabel : label}
                    aria-haspopup="menu"
                    aria-expanded={isOpen}
                    onClick={() => {
                      setActiveActionMenu(previous => previous === action ? null : action);
                    }}
                    onKeyDown={event => {
                      if (event.key !== 'ArrowDown') return;
                      event.preventDefault();
                      setActiveActionMenu(action);
                      requestAnimationFrame(() => addMenuRef.current?.querySelector<HTMLButtonElement>('button[role^="menuitem"]:not(:disabled)')?.focus());
                    }}
                    data-tooltip={isOpen ? undefined : isToolPill ? selectedToolLabel : action === 'add' ? 'Add images' : 'Choose a mode'}
                    data-tooltip-align="left"
                  >
                    {action === 'add' ? (
                      <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <line x1="12" y1="5" x2="12" y2="19" />
                        <line x1="5" y1="12" x2="19" y2="12" />
                      </svg>
                    ) : isToolPill ? <ConnectionIcon variant={cookieCutterSelected ? 'cutter' : photogrammetrySelected ? 'images' : 'batch'} /> : (
                      <ModesIcon size={18} />
                    )}
                    {isToolPill && <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{selectedToolLabel}</span>}
                    {isToolPill && cookieCutterSelected && (
                      <span className="home-experimental" style={{
                        fontSize: 9.5,
                        fontWeight: 700,
                        textTransform: 'uppercase',
                        letterSpacing: '0.06em',
                        padding: '2px 6px',
                        borderRadius: 4,
                        background: 'rgba(167, 139, 250, 0.18)',
                        border: '1px solid rgba(167, 139, 250, 0.36)',
                        color: '#C4B5FD',
                        lineHeight: 1.3,
                        flexShrink: 0,
                      }}>EXPERIMENTAL</span>
                    )}
                  </button>
                  {isToolPill && (
                    <button
                      key="tool-clear-selection"
                      type="button"
                      className="omnibox-tool-clear"
                      disabled={pendingIntake > 0 || isGeneratingConcept}
                      aria-label={`Clear ${selectedToolLabel} selection`}
                      onClick={() => {
                        setActiveActionMenu(null);
                        connectionsButtonRef.current?.focus();
                        if (cookieCutterSelected) onClearCookieCutter?.(); else if (photogrammetrySelected) onClearPhotogrammetry?.(); else onClearBatch?.();
                      }}
                      style={{
                        height: 36,
                        width: 30,
                        display: 'grid',
                        placeItems: 'center',
                        padding: 0,
                        borderWidth: 0,
                        borderStyle: 'none',
                        borderColor: 'transparent',
                        borderRadius: 0,
                        background: 'transparent',
                        color: '#93C5FD',
                        cursor: 'pointer',
                      }}
                    >
                      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"><path d="m5 5 14 14M5 19 19 5" /></svg>
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          {/* Right: Consolidated Model Selector (with Instructions > View) + Circular CTA button */}
          <div className="home-submit-actions">
            {(!cookieCutterSelected || !hasImageIntake) && <ModelPicker
              onAvailableModels={updateCompanionModels}
              intakeMode={cookieCutterSelected ? 'cutter' : 'single'}
              singlePhotoStaged={!batchSelected && stagedFiles.length === 1}
              selectedModelId={selectedModelId}
              onSelectModel={handleSelectModel}
              viewMode={viewMode}
              onSelectViewMode={handleSelectViewMode}
              disabled={isGeneratingConcept}
            />}

            <button
              ref={proceedRef}
              type="button"
              className="glass-action"
              onClick={hasImageIntake ? handleContinueImages : handleSubmitPrompt}
              aria-label={needsToolChoice ? 'Choose a tool to continue' : cookieCutterSelected ? hasImageIntake ? 'Create cookie cutter from image' : 'Generate cookie cutter from prompt' : batchSelected ? hasImageIntake ? 'Proceed to batch review' : 'Choose batch prompt options' : hasImageIntake ? 'Review photos' : 'Generate reference image'}
              aria-haspopup={batchSelected && !hasImageIntake ? 'menu' : undefined}
              aria-expanded={batchSelected && !hasImageIntake ? activeActionMenu === 'batch-prompt' : undefined}
              disabled={!hasAction || isGeneratingConcept || pendingIntake > 0 || (photogrammetrySelected && stagedFiles.length < 2)}
              data-tooltip={
                isGeneratingConcept
                  ? "Generating concept…"
                  : needsToolChoice
                  ? 'Choose a tool for these images'
                  : photogrammetrySelected
                  ? stagedFiles.length < 2 ? 'Add at least two photos of the same object' : 'Continue to photo review (Enter)'
                  : cookieCutterSelected
                  ? hasImageIntake ? 'Create cookie cutter (Enter)' : 'Generate cutter image (Enter)'
                  : batchSelected && hasImageIntake
                  ? 'Proceed to subject review (Enter)'
                  : batchSelected
                  ? 'Choose batch prompt options (Enter)'
                  : stagedFiles.length === 1
                  ? "Continue with standard Hunyuan"
                  : stagedFiles.length > 1
                  ? "Choose a tool for these images"
                  : hasText
                  ? "Generate concept (Enter)"
                  : "Enter prompt or upload image"
              }
              data-tooltip-align="right"
              style={{
                position: 'relative',
                zIndex: 60,
                width: 36,
                height: 36,
                borderRadius: '50%',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: isGeneratingConcept ? 'wait' : hasText || hasStagedImages ? 'pointer' : 'default',
                padding: 0,
              }}
            >
              {isGeneratingConcept ? (
                <motion.span
                  animate={{ rotate: 360 }}
                  transition={{ repeat: Infinity, duration: 1, ease: 'linear' }}
                  style={{ display: 'inline-block', lineHeight: 1, fontSize: 16 }}
                >
                  ⟳
                </motion.span>
              ) : (
                <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round">
                  <line x1="5" y1="12" x2="19" y2="12" />
                  <polyline points="12 5 19 12 12 19" />
                </svg>
              )}
            </button>
          </div>
        </div>
      </motion.div>

      {intakeError && <div role="alert" style={{ marginTop: 12, color: 'var(--red-400)', fontSize: 12 }}>{intakeError}</div>}
      <div className="home-shortcuts">
        <div data-guide-anchor="phone-pairing">
          <GenieLinkPanel ref={phonePanelRef} disabled={isGeneratingConcept} onImagesReceived={stageImages} />
        </div>
      </div>
      {iterationsOpen && <BatchIterationsDialog value={iterationsDraft.value}
        onChange={value => setIterationsDraft({ source: prompt, value })}
        onProceed={count => {
          openAutoPrompts(count);
        }}
        onClose={() => {
          setIterationsOpen(false);
          requestAnimationFrame(() => proceedRef.current?.focus());
        }} />}
      {autoPromptsOpen && autoDraft && <AutoBatchPromptEditor draft={autoDraft}
        generationSettings={batchGenerationSettings}
        onChange={update => setAutoDraft(current => current ? update(current) : current)}
        onProceed={async prompts => {
          await onCustomBatchPromptsSubmit?.(prompts);
          setAutoPromptsOpen(false);
        }}
        onClose={() => {
          setAutoPromptsOpen(false);
          requestAnimationFrame(() => proceedRef.current?.focus());
        }} />}
      {customPromptsOpen && <BatchPromptEditor prompts={customPrompts.prompts}
        generationSettings={batchGenerationSettings}
        onChange={prompts => setCustomPrompts(current => ({ ...current, prompts }))}
        onProceed={async prompts => {
          await onCustomBatchPromptsSubmit?.(prompts);
          setCustomPromptsOpen(false);
        }}
        onClose={() => {
          setCustomPromptsOpen(false);
          requestAnimationFrame(() => proceedRef.current?.focus());
        }} />}

      {pasteMenu && (
        <div
          role="menu"
          aria-label="Omnibox edit menu"
          onPointerDown={event => event.stopPropagation()}
          onMouseDown={event => event.preventDefault()}
          style={{
            position: 'fixed',
            left: pasteMenu.x,
            top: pasteMenu.y,
            zIndex: 10000,
            padding: 4,
            width: 175,
            borderRadius: 8,
            background: 'var(--bg-panel)',
            border: '1px solid var(--border)',
            boxShadow: '0 12px 32px rgba(0, 0, 0, 0.7), 0 2px 8px rgba(0, 0, 0, 0.4)',
            backdropFilter: 'blur(16px)',
            WebkitBackdropFilter: 'blur(16px)',
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
            userSelect: 'none',
          }}
        >
          {[
            { label: 'Cut', shortcut: 'Ctrl+X', enabled: !isGeneratingConcept && (prompt.trim().length > 0 || stagedFiles.length > 0), action: () => void handleCut() },
            { label: 'Copy', shortcut: 'Ctrl+C', enabled: !isGeneratingConcept && (prompt.trim().length > 0 || stagedFiles.length > 0), action: () => void handleCopy() },
            { label: 'Paste', shortcut: 'Ctrl+V', enabled: !isGeneratingConcept, action: () => void pasteFromMouse() },
            { label: 'Select All', shortcut: 'Ctrl+A', enabled: !isGeneratingConcept && (prompt.trim().length > 0 || stagedFiles.length > 0), action: handleSelectAll },
          ].map(({ label, shortcut, enabled, action }) => (
            <button
              key={label}
              type="button"
              role="menuitem"
              disabled={!enabled}
              onClick={action}
              onMouseEnter={e => {
                if (enabled) {
                  e.currentTarget.style.background = 'rgba(59, 130, 246, 0.15)';
                  e.currentTarget.style.color = '#FFFFFF';
                }
              }}
              onMouseLeave={e => {
                e.currentTarget.style.background = 'transparent';
                e.currentTarget.style.color = enabled ? 'var(--text-primary)' : 'var(--text-dim)';
              }}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                width: '100%',
                height: 32,
                padding: '0 10px',
                background: 'transparent',
                border: 'none',
                borderRadius: 6,
                color: enabled ? 'var(--text-primary)' : 'var(--text-dim)',
                fontSize: 13,
                fontWeight: 500,
                cursor: enabled ? 'pointer' : 'default',
                opacity: enabled ? 1 : 0.38,
                outline: 'none',
                transition: 'background 0.12s ease, color 0.12s ease',
                boxSizing: 'border-box',
              }}
            >
              <span>{label}</span>
              <span style={{ color: 'var(--text-dim)', fontSize: 11.5, letterSpacing: '0.02em', opacity: 0.85 }}>
                {shortcut}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
