export interface PixelImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Component {
  count: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function components(mask: Uint8Array, width: number, height: number): Component[] {
  const visited = new Uint8Array(mask.length);
  const stack = new Int32Array(mask.length);
  const found: Component[] = [];

  for (let start = 0; start < mask.length; start += 1) {
    if (!mask[start] || visited[start]) continue;
    let top = 0;
    stack[top++] = start;
    visited[start] = 1;
    let count = 0;
    let minX = width;
    let minY = height;
    let maxX = 0;
    let maxY = 0;

    while (top) {
      const index = stack[--top];
      const x = index % width;
      const y = Math.floor(index / width);
      count += 1;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
      const neighbors = [index - 1, index + 1, index - width, index + width];
      for (let direction = 0; direction < neighbors.length; direction += 1) {
        const next = neighbors[direction];
        if (next < 0 || next >= mask.length || visited[next] || !mask[next]) continue;
        if (direction === 0 && x === 0) continue;
        if (direction === 1 && x === width - 1) continue;
        visited[next] = 1;
        stack[top++] = next;
      }
    }
    found.push({ count, minX, minY, maxX, maxY });
  }
  return found;
}

function readingOrder(a: CropRect, b: CropRect): number {
  const rowTolerance = Math.min(a.height, b.height) * 0.35;
  if (Math.abs(a.y - b.y) > rowTolerance) return a.y - b.y;
  return a.x - b.x;
}

function toRect(component: Component): CropRect {
  return {
    x: component.minX,
    y: component.minY,
    width: component.maxX - component.minX + 1,
    height: component.maxY - component.minY + 1,
  };
}

function padded(rect: CropRect, width: number, height: number, fraction: number): CropRect {
  const padding = Math.round(Math.max(rect.width, rect.height) * fraction);
  const x = Math.max(0, rect.x - padding);
  const y = Math.max(0, rect.y - padding);
  const right = Math.min(width, rect.x + rect.width + padding);
  const bottom = Math.min(height, rect.y + rect.height + padding);
  return { x, y, width: right - x, height: bottom - y };
}

function borderColor(image: PixelImage): { r: number; g: number; b: number; deviation: number } {
  const samples: Array<[number, number, number]> = [];
  const step = Math.max(1, Math.floor(Math.min(image.width, image.height) / 64));
  const add = (x: number, y: number) => {
    const index = (y * image.width + x) * 4;
    samples.push([image.data[index], image.data[index + 1], image.data[index + 2]]);
  };
  for (let x = 0; x < image.width; x += step) {
    add(x, 0);
    add(x, image.height - 1);
  }
  for (let y = step; y < image.height - 1; y += step) {
    add(0, y);
    add(image.width - 1, y);
  }
  const median = (values: number[]) => {
    values.sort((a, b) => a - b);
    return values[Math.floor(values.length / 2)];
  };
  const r = median(samples.map(sample => sample[0]));
  const g = median(samples.map(sample => sample[1]));
  const b = median(samples.map(sample => sample[2]));
  const deviation = median(samples.map(sample => Math.sqrt(
    ((sample[0] - r) ** 2 + (sample[1] - g) ** 2 + (sample[2] - b) ** 2) / 3)));
  return { r, g, b, deviation };
}

function detectPanels(image: PixelImage, borderLuminance: number): CropRect[] {
  const total = image.width * image.height;
  const mask = new Uint8Array(total);
  const threshold = Math.min(210, Math.max(65, borderLuminance + 48));
  for (let pixel = 0; pixel < total; pixel += 1) {
    const index = pixel * 4;
    const luminance = image.data[index] * 0.2126 + image.data[index + 1] * 0.7152 + image.data[index + 2] * 0.0722;
    if (luminance >= threshold && image.data[index + 3] > 32) mask[pixel] = 1;
  }
  const candidates = components(mask, image.width, image.height)
    .map(component => ({ component, rect: toRect(component) }))
    .filter(({ component, rect }) => {
      const boxArea = rect.width * rect.height;
      return boxArea >= total * 0.075
        && rect.width >= image.width * 0.15
        && rect.height >= image.height * 0.24
        && component.count / boxArea >= 0.48;
    })
    .sort((a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height)
    .slice(0, 4);
  if (candidates.length < 2) return [];
  const areas = candidates.map(({ rect }) => rect.width * rect.height);
  if (Math.min(...areas) / Math.max(...areas) < 0.22) return [];
  return candidates.map(({ rect }) => refinePanelSubject(image, rect)).sort(readingOrder);
}

function refinePanelSubject(image: PixelImage, panel: CropRect): CropRect {
  const panelData = new Uint8ClampedArray(panel.width * panel.height * 4);
  for (let y = 0; y < panel.height; y += 1) {
    const sourceStart = ((panel.y + y) * image.width + panel.x) * 4;
    panelData.set(image.data.subarray(sourceStart, sourceStart + panel.width * 4), y * panel.width * 4);
  }
  const panelImage = { data: panelData, width: panel.width, height: panel.height };
  const background = borderColor(panelImage);
  if (background.deviation > 30) return padded(panel, image.width, image.height, 0.005);

  const total = panel.width * panel.height;
  const foreground = new Uint8Array(total);
  for (let pixel = 0; pixel < total; pixel += 1) {
    const index = pixel * 4;
    const distance = Math.sqrt(
      (panelData[index] - background.r) ** 2
      + (panelData[index + 1] - background.g) ** 2
      + (panelData[index + 2] - background.b) ** 2);
    if (distance > 52 && panelData[index + 3] > 32) foreground[pixel] = 1;
  }

  const radius = Math.max(1, Math.round(Math.min(panel.width, panel.height) * 0.01));
  const dilated = new Uint8Array(total);
  for (let y = 0; y < panel.height; y += 1) {
    for (let x = 0; x < panel.width; x += 1) {
      if (!foreground[y * panel.width + x]) continue;
      for (let fillY = Math.max(0, y - radius); fillY <= Math.min(panel.height - 1, y + radius); fillY += 1) {
        dilated.fill(1, fillY * panel.width + Math.max(0, x - radius), fillY * panel.width + Math.min(panel.width, x + radius + 1));
      }
    }
  }

  const subjects = components(dilated, panel.width, panel.height)
    .map(component => ({ component, rect: toRect(component) }))
    .filter(({ component, rect }) => {
      const boxArea = rect.width * rect.height;
      const touchesBackgroundEdge = rect.y + rect.height >= panel.height - radius;
      return !touchesBackgroundEdge
        && boxArea >= total * 0.035
        && boxArea <= total * 0.88
        && component.count >= total * 0.012;
    })
    .sort((a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height);
  if (!subjects.length) return padded(panel, image.width, image.height, 0.005);
  const subject = padded(subjects[0].rect, panel.width, panel.height, 0.06);
  return {
    x: panel.x + subject.x,
    y: panel.y + subject.y,
    width: subject.width,
    height: subject.height,
  };
}

function detectSubjects(image: PixelImage, background: ReturnType<typeof borderColor>): CropRect[] {
  if (background.deviation > 34) return [];
  const total = image.width * image.height;
  const foreground = new Uint8Array(total);
  for (let pixel = 0; pixel < total; pixel += 1) {
    const index = pixel * 4;
    const distance = Math.sqrt(
      (image.data[index] - background.r) ** 2
      + (image.data[index + 1] - background.g) ** 2
      + (image.data[index + 2] - background.b) ** 2);
    if (distance > 42 && image.data[index + 3] > 32) foreground[pixel] = 1;
  }

  const radius = Math.max(2, Math.round(Math.min(image.width, image.height) * 0.012));
  const dilated = new Uint8Array(total);
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      if (!foreground[y * image.width + x]) continue;
      const minY = Math.max(0, y - radius);
      const maxY = Math.min(image.height - 1, y + radius);
      const minX = Math.max(0, x - radius);
      const maxX = Math.min(image.width - 1, x + radius);
      for (let fillY = minY; fillY <= maxY; fillY += 1) {
        dilated.fill(1, fillY * image.width + minX, fillY * image.width + maxX + 1);
      }
    }
  }

  const candidates = components(dilated, image.width, image.height)
    .map(component => toRect(component))
    .filter(rect => {
      const boxArea = rect.width * rect.height;
      let originalPixels = 0;
      for (let y = rect.y; y < rect.y + rect.height; y += 1) {
        for (let x = rect.x; x < rect.x + rect.width; x += 1) originalPixels += foreground[y * image.width + x];
      }
      return boxArea >= total * 0.035
        && boxArea <= total * 0.42
        && rect.width >= image.width * 0.12
        && rect.height >= image.height * 0.16
        && originalPixels >= total * 0.004;
    })
    .sort((a, b) => b.width * b.height - a.width * a.height)
    .slice(0, 4);
  if (candidates.length < 2) return [];
  const areas = candidates.map(rect => rect.width * rect.height);
  // Separate drawings/views are normally comparable in scale. A much smaller
  // disconnected component is usually part of one subject (base, prop, hand,
  // lettering), and treating it as another camera view duplicates the upload.
  if (Math.min(...areas) / Math.max(...areas) < 0.45) return [];
  if (areas.reduce((sum, area) => sum + area, 0) < total * 0.12) return [];
  return candidates.map(rect => padded(rect, image.width, image.height, 0.045)).sort(readingOrder);
}

export function detectEmbeddedViews(image: PixelImage): CropRect[] {
  if (image.width < 160 || image.height < 120 || image.data.length !== image.width * image.height * 4) return [];
  const background = borderColor(image);
  const borderLuminance = background.r * 0.2126 + background.g * 0.7152 + background.b * 0.0722;
  const panels = detectPanels(image, borderLuminance);
  if (panels.length >= 2) return panels;
  return detectSubjects(image, background);
}

function cropName(file: File, index: number): string {
  const dot = file.name.lastIndexOf('.');
  const stem = dot > 0 ? file.name.slice(0, dot) : file.name;
  return `${stem}-view-${index + 1}.jpg`;
}

export async function extractEmbeddedViews(file: File): Promise<File[]> {
  const bitmap = await createImageBitmap(file);
  try {
    const analysisScale = Math.min(1, 384 / Math.max(bitmap.width, bitmap.height));
    const analysisWidth = Math.max(1, Math.round(bitmap.width * analysisScale));
    const analysisHeight = Math.max(1, Math.round(bitmap.height * analysisScale));
    const analysisCanvas = document.createElement('canvas');
    analysisCanvas.width = analysisWidth;
    analysisCanvas.height = analysisHeight;
    const analysisContext = analysisCanvas.getContext('2d', { willReadFrequently: true });
    if (!analysisContext) return [file];
    analysisContext.drawImage(bitmap, 0, 0, analysisWidth, analysisHeight);
    const image = analysisContext.getImageData(0, 0, analysisWidth, analysisHeight);
    const regions = detectEmbeddedViews(image);
    if (regions.length < 2) return [file];

    const crops = await Promise.all(regions.slice(0, 4).map(async (region, index) => {
      const sourceX = Math.max(0, Math.round(region.x / analysisScale));
      const sourceY = Math.max(0, Math.round(region.y / analysisScale));
      const sourceWidth = Math.min(bitmap.width - sourceX, Math.round(region.width / analysisScale));
      const sourceHeight = Math.min(bitmap.height - sourceY, Math.round(region.height / analysisScale));
      const canvas = document.createElement('canvas');
      canvas.width = sourceWidth;
      canvas.height = sourceHeight;
      const context = canvas.getContext('2d');
      if (!context) return null;
      context.drawImage(bitmap, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, sourceWidth, sourceHeight);
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.95));
      return blob ? new File([blob], cropName(file, index), { type: 'image/jpeg', lastModified: file.lastModified }) : null;
    }));
    const files = crops.filter((crop): crop is File => crop !== null);
    return files.length >= 2 ? files : [file];
  } finally {
    bitmap.close();
  }
}
