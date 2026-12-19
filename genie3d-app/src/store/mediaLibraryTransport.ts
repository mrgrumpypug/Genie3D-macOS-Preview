const DIRECT_MEDIA_API = 'http://127.0.0.1:8765/project/library/media';

export function mediaLibraryApiBase(origin = window.location.origin): string {
  const url = new URL(origin);
  if ((url.hostname === 'localhost' || url.hostname === '127.0.0.1') && url.port === '1420') {
    return '/api-proxy/project/library/media';
  }
  return DIRECT_MEDIA_API;
}

export function mediaLibraryFileUrl(name: string, origin?: string): string {
  return `${mediaLibraryApiBase(origin)}/file?name=${encodeURIComponent(name)}`;
}
