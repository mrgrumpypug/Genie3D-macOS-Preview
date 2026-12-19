import { companionWorkspace, WORKSPACE_RELAY_JSON_MAX_BYTES } from './workspaceDesktop.ts';
import type {
  WorkspaceAssetReply,
  WorkspaceCommand,
  WorkspaceMediaListReply,
  WorkspaceProjectsReply,
  WorkspaceReply,
} from './workspaceProtocol.ts';
import {
  PREVIEW_3D_DC_CHUNK_BYTES,
  PREVIEW_3D_RELAY_CHUNK_BYTES,
} from './workspaceProtocol.ts';

const DEFAULT_API_BASE = 'http://127.0.0.1:8765';
const deviceModes = new Map<string, 'headless' | 'mirror_desktop'>();

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 8192;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + step));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

async function fetchJson(url: string, init?: RequestInit): Promise<any> {
  const res = await fetch(url, init);
  const text = await res.text();
  let parsed: any = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {}
  if (!res.ok) {
    throw new Error(parsed.detail || parsed.message || `Backend error (${res.status})`);
  }
  return parsed;
}

export async function dispatchHeadlessWorkspaceCommand(
  device: string,
  command: WorkspaceCommand,
  options?: { direct?: boolean; apiBase?: string },
): Promise<WorkspaceReply | WorkspaceAssetReply | WorkspaceProjectsReply | WorkspaceMediaListReply> {
  const direct = options?.direct !== false;
  const apiBase = (options?.apiBase || DEFAULT_API_BASE).replace(/\/+$/, '');
  const mode = deviceModes.get(device) ?? 'headless';

  // Explicit mirror_desktop mode or desktop-only commands delegate to companionWorkspace
  if (mode === 'mirror_desktop' && !(command.type === 'workspace_edit' && command.field === 'session_mode')) {
    return companionWorkspace.dispatch(device, command, { direct });
  }

  try {
    const route = direct ? 'direct_p2p' : 'signaling_only';
    const maxChunk = direct ? PREVIEW_3D_DC_CHUNK_BYTES : PREVIEW_3D_RELAY_CHUNK_BYTES;

    if (command.type === 'workspace_get') {
      const workspace = await fetchJson(`${apiBase}/remote-sessions/${encodeURIComponent(device)}/snapshot?route=${route}`);
      if (workspace.sessionMode === 'mirror_desktop') {
        deviceModes.set(device, 'mirror_desktop');
      } else {
        deviceModes.set(device, 'headless');
      }
      return { workspace };
    }

    if (command.type === 'workspace_edit') {
      if (command.field === 'session_mode' && (command.value === 'headless' || command.value === 'mirror_desktop')) {
        deviceModes.set(device, command.value);
      }
      const workspace = await fetchJson(`${apiBase}/remote-sessions/${encodeURIComponent(device)}/edit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ field: command.field, value: command.value }),
      });
      return { workspace };
    }

    if (command.type === 'workspace_action') {
      const workspace = await fetchJson(`${apiBase}/remote-sessions/${encodeURIComponent(device)}/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: command.action, value: command.value, selectedIds: command.selectedIds }),
      });
      return { workspace };
    }

    if (command.type === 'workspace_projects') {
      const q = new URLSearchParams({
        offset: String(command.offset ?? 0),
        limit: String(command.limit ?? 20),
        ...(command.query ? { query: String(command.query) } : {}),
      });
      return await fetchJson(`${apiBase}/remote-sessions/${encodeURIComponent(device)}/projects?${q.toString()}`);
    }

    if (command.type === 'workspace_open_project') {
      const workspace = await fetchJson(`${apiBase}/remote-sessions/${encodeURIComponent(device)}/projects/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: command.projectId }),
      });
      return { workspace };
    }

    if (command.type === 'workspace_new_project') {
      const workspace = await fetchJson(`${apiBase}/remote-sessions/${encodeURIComponent(device)}/projects/new`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: command.name, mode: command.mode }),
      });
      return { workspace };
    }

    if (command.type === 'workspace_preview_3d') {
      const fmtQuery = command.format ? `?format=${encodeURIComponent(command.format)}` : '';
      const res = await fetch(`${apiBase}/remote-sessions/assets/preview/${encodeURIComponent(command.sha256 || '')}${fmtQuery}`);
      if (!res.ok) {
        return await companionWorkspace.dispatch(device, command, { direct });
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      const offset = Number(command.offset ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= buf.byteLength) {
        throw new Error('Invalid 3D preview offset.');
      }
      const len = Math.min(maxChunk, Number(command.length ?? maxChunk), buf.byteLength - offset);
      const mime = (res.headers.get('content-type')?.split(';')[0] || 'application/x-genie-octa-atlas') as
        | 'application/x-genie-octa-atlas'
        | 'model/gltf-binary';
      return {
        asset: {
          bytes: bytesToBase64(buf.subarray(offset, offset + len)),
          offset,
          total: buf.byteLength,
          mime,
          sha256: command.sha256,
        },
      };
    }

    if (command.type === 'workspace_asset') {
      const res = await fetch(`${apiBase}/remote-sessions/assets/input/${encodeURIComponent(command.asset || '')}`);
      if (!res.ok) {
        return await companionWorkspace.dispatch(device, command, { direct });
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      const offset = Number(command.offset ?? 0);
      const len = Math.min(PREVIEW_3D_RELAY_CHUNK_BYTES, Number(command.length ?? PREVIEW_3D_RELAY_CHUNK_BYTES), buf.byteLength - offset);
      return {
        asset: {
          bytes: bytesToBase64(buf.subarray(offset, offset + len)),
          offset,
          total: buf.byteLength,
          mime: res.headers.get('content-type')?.split(';')[0] || 'image/webp',
        },
      };
    }

    if (command.type === 'workspace_download') {
      const res = await fetch(`${apiBase}/remote-sessions/assets/download/${encodeURIComponent(command.asset || '')}`);
      if (!res.ok) {
        return await companionWorkspace.dispatch(device, command, { direct });
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      const offset = Number(command.offset ?? 0);
      const len = Math.min(maxChunk, Number(command.length ?? maxChunk), buf.byteLength - offset);
      return {
        asset: {
          bytes: bytesToBase64(buf.subarray(offset, offset + len)),
          offset,
          total: buf.byteLength,
          mime: 'model/gltf-binary',
        },
      };
    }

    return await companionWorkspace.dispatch(device, command, { direct });
  } catch (error) {
    // Only fall back to companionWorkspace on network unavailability, not validation errors
    if (error instanceof TypeError && command.type !== 'workspace_action' && command.type !== 'workspace_new_project') {
      return companionWorkspace.dispatch(device, command, { direct });
    }
    throw error;
  }
}

export async function forwardRemoteInputToBackend(
  device: string,
  file: File,
  apiBase = DEFAULT_API_BASE,
): Promise<void> {
  const form = new FormData();
  form.append('file', file, file.name);
  await fetchJson(`${apiBase.replace(/\/+$/, '')}/remote-sessions/${encodeURIComponent(device)}/inputs`, {
    method: 'POST',
    body: form,
  });
}

export { WORKSPACE_RELAY_JSON_MAX_BYTES };
