import type { ModelPreflightInfo } from '../types/model_manifest';
import type { ViewOption } from './ModelPicker';

export type MenuPanel = 'model' | 'instructions' | 'view';
export type MenuRect = { left: number; top: number; right: number; bottom: number };
export type MenuModel = Pick<ModelPreflightInfo, 'id' | 'name' | 'status' | 'status_message' | 'tested_vram_mb' | 'is_installed' | 'adapter_available'>;
export interface MenuSnapshot {
  models: MenuModel[];
  selectedModelId: string;
  totalVramGb: number;
  intakeMode: 'single' | 'multi' | 'cutter';
  singlePhotoStaged?: boolean;
  options: ViewOption[];
  viewMode: string;
  instructionsOpen: boolean;
  viewOpen: boolean;
  guidance?: 'On' | 'Off';
}
export type MenuAction = {
  type: 'model' | 'download' | 'manager' | 'view' | 'open' | 'back' | 'enter' | 'leave' | 'trim';
  panel: MenuPanel;
  id?: string;
  anchor?: MenuRect;
  // Both Instructions children use the native third-level open route.
  // The owner renders the editor as a dialog instead of a floating panel.
  dialog?: 'custom-instructions';
  keyboard?: boolean;
};
export interface MenuMessage { session: string; actionId: string; caller: string; action: MenuAction }
export interface MenuPayload { session: string; panel: MenuPanel; revision: number; snapshot: MenuSnapshot; focus: boolean }
export const panelWidths: Record<MenuPanel, number> = { model: 280, instructions: 250, view: 200 };
export function rectOf(element: Element): MenuRect {
  const { left, top, right, bottom } = element.getBoundingClientRect();
  return { left, top, right, bottom };
}
// Used in both documents. Delayed messages from destroyed/replaced hosts cannot
// execute an owner callback, and a repeated IPC receipt cannot execute it twice.
export function actionGate(session: string) {
  const seen = new Set<string>();
  return (message: MenuMessage) => {
    if (message.session !== session || seen.has(message.actionId)) return false;
    seen.add(message.actionId);
    return true;
  };
}
// A delayed begin must never replace a newer owner session. Failures release
// the queue so containment fallback does not block the next open.
export function serialMenuStarts() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T,>(operation: () => Promise<T>): Promise<T> => {
    const next = tail.then(operation);
    tail = next.catch(() => undefined);
    return next;
  };
}
