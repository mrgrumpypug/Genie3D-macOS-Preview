import { create } from 'zustand';
import React from 'react';

export interface ToolOption {
  id: string;
  type: 'slider' | 'toggle' | 'number';
  label: string;
  min?: number;
  max?: number;
  step?: number;
  defaultValue: any;
}

export interface ToolModeDef {
  id: string;
  label: string;
  icon?: React.ReactNode;
  tooltip?: string;
}

export interface ToolDefinition {
  id: string;
  label: React.ReactNode;
  tooltip: string;
  target: 'image' | 'mask' | 'mesh' | 'texture' | 'any';
  shortcut?: string;
  modes?: ToolModeDef[];
  options?: ToolOption[];
}

interface ToolState {
  registeredTools: ToolDefinition[];
  activeToolId: string | null;
  activeToolModeId: string | null;
  toolOptions: Record<string, any>;
  modifierState: Record<string, boolean>;
  toolSelectionTimestamp: number;

  registerTools: (tools: ToolDefinition[]) => void;
  setActiveTool: (id: string | null) => void;
  setActiveToolMode: (modeId: string | null) => void;
  setToolOption: (toolId: string, optionId: string, value: any) => void;
  setModifier: (key: string, active: boolean) => void;
}

export const useToolStore = create<ToolState>((set) => ({
  registeredTools: [],
  activeToolId: null,
  activeToolModeId: null,
  toolOptions: {},
  modifierState: {},
  toolSelectionTimestamp: 0,

  registerTools: (tools) => set((state) => {
    // Retain currently active tool if it exists in the new tools list, otherwise keep it null (neutral navigation by default)
    const stillExists = tools.find(t => t.id === state.activeToolId);
    let nextActiveId = stillExists ? state.activeToolId : null;
    let nextModeId = null;

    if (nextActiveId) {
       // Validate mode
       const tool = tools.find(t => t.id === nextActiveId);
       if (tool?.modes && tool.modes.length > 0) {
          nextModeId = tool.modes.find(m => m.id === state.activeToolModeId) ? state.activeToolModeId : tool.modes[0].id;
       }
    }

    return {
      registeredTools: tools,
      activeToolId: nextActiveId,
      activeToolModeId: nextModeId
    };
  }),

  setActiveTool: (id) => set((state) => {
    if (!id) {
      return {
        activeToolId: null,
        activeToolModeId: null,
        toolSelectionTimestamp: Date.now(),
      };
    }
    const tool = state.registeredTools.find(t => t.id === id);
    const nextModeId = tool?.modes && tool.modes.length > 0 ? tool.modes[0].id : null;
    return {
      activeToolId: id,
      activeToolModeId: nextModeId,
      toolSelectionTimestamp: Date.now(),
    };
  }),

  setActiveToolMode: (modeId) => set({ activeToolModeId: modeId }),

  setToolOption: (toolId, optionId, value) => set((state) => ({
    toolOptions: {
      ...state.toolOptions,
      [`${toolId}:${optionId}`]: value,
    }
  })),

  setModifier: (key, active) => set((state) => ({
    modifierState: {
      ...state.modifierState,
      [key]: active
    }
  })),
}));
