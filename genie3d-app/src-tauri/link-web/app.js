const MAX_IMAGES = 20;
const MAX_EDGE = 2400;
const storedToken = localStorage.getItem('genie3d-link-token') || '';
const hashToken = new URLSearchParams(location.hash.slice(1)).get('token') || '';
const token = hashToken || storedToken;
if (hashToken) localStorage.setItem('genie3d-link-token', hashToken);
if (location.hash) history.replaceState(null, '', location.pathname);

const selection = document.querySelector('#selection');
const grid = document.querySelector('#photo-grid');
const count = document.querySelector('#selection-count');
const sendCount = document.querySelector('#send-count');
const sendButton = document.querySelector('#send-button');
const sendLabel = document.querySelector('#send-label');
const progress = document.querySelector('#progress');
const progressBar = progress.querySelector('span');
const statusCard = document.querySelector('#status-card');
const statusTitle = document.querySelector('#status-title');
const statusMessage = document.querySelector('#status-message');
const statusSymbol = document.querySelector('#status-symbol');
const connection = document.querySelector('#connection');
let files = [];
let installPrompt = null;

function setStatus(title, message, isError = false) {
  statusTitle.textContent = title;
  statusMessage.textContent = message;
  statusSymbol.textContent = isError ? '!' : '✓';
  statusCard.classList.toggle('error', isError);
}

function safeName(name, index) {
  const base = name.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 60) || `phone-photo-${index + 1}`;
  return `${base}.jpg`;
}

async function normalizeImage(file, index) {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  try {
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('This browser cannot prepare images.');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    context.drawImage(bitmap, 0, 0, width, height);
    const blob = await new Promise((resolve, reject) => canvas.toBlob(
      value => value ? resolve(value) : reject(new Error('The photo could not be prepared.')),
      'image/jpeg',
      0.9,
    ));
    return new File([blob], safeName(file.name, index), { type: 'image/jpeg', lastModified: Date.now() });
  } finally {
    bitmap.close();
  }
}

function render() {
  selection.hidden = files.length === 0;
  count.textContent = `${files.length} photo${files.length === 1 ? '' : 's'}`;
  sendCount.textContent = String(files.length);
  grid.replaceChildren();
  files.forEach((item, index) => {
    const frame = document.createElement('div');
    frame.className = 'photo';
    const image = document.createElement('img');
    image.src = item.preview;
    image.alt = item.file.name;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.setAttribute('aria-label', `Remove ${item.file.name}`);
    remove.textContent = '×';
    remove.addEventListener('click', () => {
      URL.revokeObjectURL(item.preview);
      files.splice(index, 1);
      render();
    });
    frame.append(image, remove);
    grid.append(frame);
  });
}

async function addFiles(incoming) {
  const available = MAX_IMAGES - files.length;
  const images = Array.from(incoming).filter(file => file.type.startsWith('image/')).slice(0, available);
  if (!images.length) {
    setStatus('No supported photos', 'Choose PNG, JPEG, or WebP images.', true);
    return;
  }
  setStatus('Preparing photos', 'Optimizing images for a quick local transfer.');
  try {
    for (let index = 0; index < images.length; index += 1) {
      const prepared = await normalizeImage(images[index], files.length + index);
      files.push({ file: prepared, preview: URL.createObjectURL(prepared) });
    }
    render();
    setStatus('Ready', `${files.length} photo${files.length === 1 ? ' is' : 's are'} ready to send.`);
  } catch (error) {
    setStatus('Could not prepare a photo', String(error.message || error), true);
  }
}

let checkingConnection = false;
let sending = false;
let connectionState = 'checking';

async function checkConnection() {
  if (checkingConnection) return;
  checkingConnection = true;
  const previous = connectionState;
  try {
    if (!token) {
      connectionState = 'unpaired';
    } else {
      const response = await fetch('/api/status', {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      });
      if (response.status === 401 || response.status === 410) connectionState = 'unpaired';
      else if (!response.ok) throw new Error('Desktop unavailable');
      else connectionState = 'connected';
    }
  } catch {
    // A missing network never removes the remembered credential or selected photos.
    connectionState = 'offline';
  } finally {
    checkingConnection = false;
    connection.classList.toggle('offline', connectionState !== 'connected');
    connection.querySelector('span').textContent = connectionState === 'connected' ? 'Connected'
      : connectionState === 'unpaired' ? 'Not paired' : 'Reconnecting...';
    if (!sending && connectionState !== previous) {
      if (connectionState === 'unpaired') setStatus('Pair this phone', 'Scan the desktop QR code to grant access.', true);
      else if (connectionState === 'offline') setStatus('Pairing remembered', 'Return to the same Wi-Fi with Genie 3D open. Reconnecting automatically.');
      else if (previous === 'offline') setStatus('Connected again', 'Your phone is ready to send photos.');
    }
  }
}

window.addEventListener('online', checkConnection);
window.addEventListener('pageshow', checkConnection);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void checkConnection();
});
setInterval(() => { if (!document.hidden) void checkConnection(); }, 5000);
void checkConnection();

async function send() {
  if (!token) {
    connection.classList.add('offline');
    connection.querySelector('span').textContent = 'Not paired';
    setStatus('Scan the QR code again', 'This page does not have an active Genie 3D pairing code.', true);
    return;
  }
  if (!files.length) return;
  sending = true;
  sendButton.disabled = true;
  progress.hidden = false;
  try {
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index].file;
      sendLabel.textContent = `Sending ${index + 1} of ${files.length}`;
      progressBar.style.width = `${Math.round((index / files.length) * 100)}%`;
      const response = await fetch('/api/images', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': file.type,
          'X-Genie-Filename': file.name,
        },
        body: file,
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || `Transfer failed (${response.status}).`);
      progressBar.style.width = `${Math.round(((index + 1) / files.length) * 100)}%`;
    }
    const sent = files.length;
    files.forEach(item => URL.revokeObjectURL(item.preview));
    files = [];
    render();
    setStatus('Sent to Genie 3D', `${sent} photo${sent === 1 ? '' : 's'} added to the desktop intake.`);
  } catch (error) {
    const message = String(error.message || error);
    if (/expired|pairing|failed to fetch/i.test(message)) {
      connection.classList.add('offline');
      connection.querySelector('span').textContent = 'Reconnect';
    }
    setStatus('Transfer stopped', message, true);
  } finally {
    sending = false;
    void checkConnection();
    sendButton.disabled = false;
    sendLabel.textContent = 'Send to Genie 3D';
    setTimeout(() => { progress.hidden = true; progressBar.style.width = '0'; }, 500);
  }
}

document.querySelector('#camera-input').addEventListener('change', event => {
  addFiles(event.target.files);
  event.target.value = '';
});
document.querySelector('#gallery-input').addEventListener('change', event => {
  addFiles(event.target.files);
  event.target.value = '';
});
document.querySelector('#clear-button').addEventListener('click', () => {
  files.forEach(item => URL.revokeObjectURL(item.preview));
  files = [];
  render();
  setStatus('Ready', 'Choose photos to begin.');
});
sendButton.addEventListener('click', send);

if (!token) {
  connection.classList.add('offline');
  connection.querySelector('span').textContent = 'Not paired';
  setStatus('Scan the desktop QR code', 'Open Genie3D Link from the QR code shown in Genie 3D.', true);
}

// PWA Install & Liquid Glass Popup Controller
const installPopup = document.querySelector('#install-popup');
const popupCloseBtn = document.querySelector('#popup-close-btn');
const popupActionBtn = document.querySelector('#popup-action-btn');
const popupActionLabel = document.querySelector('#popup-action-label');
const popupGuide = document.querySelector('#popup-guide');
const popupPlatformTag = document.querySelector('#popup-platform-tag');
const popupTitle = document.querySelector('#popup-title');
const popupDesc = document.querySelector('#popup-desc');
const topbarInstallBtn = document.querySelector('#topbar-install');
const footerInstallBtn = document.querySelector('#install-button');
const guideStep1Text = document.querySelector('#guide-step-1-text');
const guideStep2Text = document.querySelector('#guide-step-2-text');
const iosDownArrow = document.querySelector('#ios-down-arrow');

const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isAndroid = /Android/i.test(navigator.userAgent);
const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;

function updatePopupContent() {
  if (isStandalone) {
    if (topbarInstallBtn) topbarInstallBtn.hidden = true;
    if (popupPlatformTag) popupPlatformTag.textContent = 'INSTALLED';
    if (popupTitle) popupTitle.textContent = 'Genie3D Link';
    if (popupDesc) popupDesc.textContent = 'Running from your home screen.';
    if (popupActionLabel) popupActionLabel.textContent = 'Installed ✓';
    if (popupActionBtn) popupActionBtn.disabled = true;
    if (popupGuide) popupGuide.hidden = true;
    return;
  }

  if (isIOS) {
    if (popupPlatformTag) popupPlatformTag.textContent = 'iOS SHORTCUT';
    if (popupTitle) popupTitle.textContent = 'Add to Home Screen';
    if (popupDesc) popupDesc.textContent = 'Fast 1-tap camera & photo sending.';
    if (popupActionLabel) popupActionLabel.textContent = 'Show Steps';
    if (guideStep1Text) {
      guideStep1Text.innerHTML = 'Tap the <strong>Share</strong> button <span class="ios-glyph" aria-hidden="true">⎋</span> below';
    }
    if (guideStep2Text) {
      guideStep2Text.innerHTML = 'Choose <strong>Add to Home Screen</strong> <span class="ios-glyph" aria-hidden="true">⊞</span>';
    }
    if (iosDownArrow) iosDownArrow.hidden = false;
  } else if (isAndroid) {
    if (popupPlatformTag) popupPlatformTag.textContent = 'ANDROID PWA';
    if (popupTitle) popupTitle.textContent = 'Add to Home Screen';
    if (popupDesc) popupDesc.textContent = 'Install 1-tap app to send photos to Genie3D.';
    if (popupActionLabel) popupActionLabel.textContent = installPrompt ? 'Add to Home' : 'How to Add';
    if (guideStep1Text) {
      guideStep1Text.innerHTML = 'Tap the menu <strong>⋮</strong> (three dots) in Chrome';
    }
    if (guideStep2Text) {
      guideStep2Text.innerHTML = 'Select <strong>Install app</strong> or <strong>Add to Home screen</strong>';
    }
    if (iosDownArrow) iosDownArrow.hidden = true;
  } else {
    if (popupPlatformTag) popupPlatformTag.textContent = 'WEB SHORTCUT';
    if (popupTitle) popupTitle.textContent = 'Add to Home Screen';
    if (popupDesc) popupDesc.textContent = 'Quick desktop or mobile shortcut.';
    if (popupActionLabel) popupActionLabel.textContent = installPrompt ? 'Install App' : 'Add Shortcut';
    if (guideStep1Text) {
      guideStep1Text.innerHTML = 'Open your browser menu or address bar';
    }
    if (guideStep2Text) {
      guideStep2Text.innerHTML = 'Click <strong>Install Genie3D Link</strong> or bookmark this page';
    }
    if (iosDownArrow) iosDownArrow.hidden = true;
  }
}

function showPopup(forceGuide = false) {
  if (isStandalone) {
    setStatus('Already installed', 'Genie3D Link is already installed on your home screen.');
    return;
  }
  updatePopupContent();
  if (forceGuide || isIOS) {
    if (popupGuide) popupGuide.hidden = false;
  }
  if (installPopup) installPopup.hidden = false;
}

function hidePopup() {
  if (installPopup) installPopup.hidden = true;
  sessionStorage.setItem('genie3d-link-popup-dismissed', '1');
}

window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  installPrompt = event;
  updatePopupContent();
  if (!isStandalone && !sessionStorage.getItem('genie3d-link-popup-dismissed')) {
    showPopup();
  }
});

window.addEventListener('appinstalled', () => {
  installPrompt = null;
  hidePopup();
  if (topbarInstallBtn) topbarInstallBtn.hidden = true;
  setStatus('Added to Home Screen', 'Genie3D Link shortcut is ready on your home screen.');
});

if (popupCloseBtn) {
  popupCloseBtn.addEventListener('click', hidePopup);
}

if (popupActionBtn) {
  popupActionBtn.addEventListener('click', async () => {
    if (installPrompt) {
      try {
        await installPrompt.prompt();
        const choice = await installPrompt.userChoice;
        if (choice && choice.outcome === 'accepted') {
          setStatus('Added to Home Screen', 'Genie3D Link shortcut added to your home screen.');
          hidePopup();
        }
        installPrompt = null;
        updatePopupContent();
      } catch {
        if (popupGuide) popupGuide.hidden = false;
      }
    } else {
      if (popupGuide) {
        popupGuide.hidden = !popupGuide.hidden;
        if (!popupGuide.hidden && popupActionLabel) {
          popupActionLabel.textContent = 'Got it';
        }
      }
    }
  });
}

if (topbarInstallBtn) {
  topbarInstallBtn.addEventListener('click', () => showPopup(true));
}

if (footerInstallBtn) {
  footerInstallBtn.addEventListener('click', () => showPopup(true));
}

// Auto-present liquid glass popup on mobile if not already dismissed
if (!isStandalone && !sessionStorage.getItem('genie3d-link-popup-dismissed')) {
  setTimeout(() => {
    showPopup();
  }, 900);
}

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
