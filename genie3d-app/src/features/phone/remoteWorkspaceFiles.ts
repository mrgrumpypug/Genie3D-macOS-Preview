import { fromBase64, remoteCommand, type RemoteDevice } from './remoteClient';
import { isValidSha256Hex, PREVIEW_3D_RELAY_CHUNK_BYTES, type WorkspaceCommand, type WorkspaceDownload, type WorkspaceReply } from './workspaceProtocol';

const MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024;

export async function remoteWorkspace(device: RemoteDevice, command: WorkspaceCommand, signal?: AbortSignal) {
  const reply: WorkspaceReply = await remoteCommand(device, { ...command }, false, signal);
  if (reply.workspace?.protocol !== 1 || !Array.isArray(reply.workspace.inputs) || !Array.isArray(reply.workspace.actions)) {
    throw new Error('Update Genie 3D on the host computer to use its remote workspace.');
  }
  if (reply.conflict) throw new Error(reply.message || 'The host workspace changed. Try again.');
  return reply.workspace;
}

export async function downloadRemoteGlb(
  device: RemoteDevice, download: WorkspaceDownload, signal?: AbortSignal, progress?: (percent: number) => void,
): Promise<Blob> {
  const { id, sha256, size } = download;
  if (!id || !Number.isSafeInteger(size) || size <= 0 || size > MAX_DOWNLOAD_BYTES || !isValidSha256Hex(sha256)) {
    throw new Error('The host returned an invalid GLB download.');
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  // Use relay-sized chunks so a direct connection can fall back without restarting.
  while (offset < size) {
    const length = Math.min(PREVIEW_3D_RELAY_CHUNK_BYTES, size - offset);
    const { asset } = await remoteCommand(device, { type: 'workspace_download', asset: id, offset, length }, false, signal);
    if (!asset || asset.offset !== offset || asset.total !== size || typeof asset.bytes !== 'string'
        || asset.bytes.length > Math.ceil(length / 3) * 4) {
      throw new Error('The host returned an invalid GLB chunk.');
    }
    const chunk = fromBase64(asset.bytes);
    if (!chunk.byteLength || chunk.byteLength > length) throw new Error('The host returned an incomplete GLB chunk.');
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
    progress?.(Math.round(100 * offset / size));
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(digest, value => value.toString(16).padStart(2, '0')).join('') !== sha256) {
    throw new Error('The GLB checksum did not match. Download it again.');
  }
  return new Blob([bytes], { type: 'model/gltf-binary' });
}
