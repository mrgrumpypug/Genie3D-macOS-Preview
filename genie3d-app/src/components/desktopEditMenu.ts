import { Menu } from '@tauri-apps/api/menu';

let editMenu: Promise<Menu> | undefined;

export async function showDesktopEditMenu() {
  // OS edit commands use the focused WebView's normal clipboard events.
  // No navigator.clipboard.read(), origin permission prompt or browser menu.
  editMenu ??= Menu.new({ items: [
    { item: 'Cut', text: 'Cut' },
    { item: 'Copy', text: 'Copy' },
    { item: 'Paste', text: 'Paste' },
    { item: 'SelectAll', text: 'Select All' },
  ] }).catch(error => { editMenu = undefined; throw error; });
  await (await editMenu).popup();
}
