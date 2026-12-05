const workerQueues = new WeakMap();
function runRecognition(worker, ...args) {
  const last = workerQueues.get(worker) || Promise.resolve();
  const next = last.then(() => worker.recognize(...args));
  workerQueues.set(worker, next.catch(() => {}));
  return next;
}

// Map pointer coordinates to the visible picture, including portrait and letterboxed sources.
function containedVideo(width, height, sourceWidth, sourceHeight) {
  if (!sourceWidth || !sourceHeight) return { left: 0, top: 0, width, height };
  const scale = Math.min(width / sourceWidth, height / sourceHeight);
  const w = sourceWidth * scale, h = sourceHeight * scale;
  return { left: (width - w) / 2, top: (height - h) / 2, width: w, height: h };
}

function captureCrop(source, box) {
  const width = source.videoWidth || source.naturalWidth;
  const height = source.videoHeight || source.naturalHeight;
  if (!width || !height) return null;
  const x = Math.max(0, Math.floor(box.x * width)), y = Math.max(0, Math.floor(box.y * height));
  const w = Math.min(width - x, Math.ceil(box.w * width)), h = Math.min(height - y, Math.ceil(box.h * height));
  if (w < 1 || h < 1) return null;
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  canvas.getContext('2d').drawImage(source, x, y, w, h, 0, 0, w, h);
  return canvas;
}

// Stretch each crop's own luminance range. Pale gray digits can sit below a fixed white-text threshold.
function contrastImage(source, binary = false) {
  const scale = Math.min(2, 1800 / Math.max(source.width, source.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(source.width * scale));
  canvas.height = Math.max(1, Math.round(source.height * scale));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height), pixels = image.data;
  const histogram = new Uint32Array(256);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = Math.round(.2126 * pixels[i] + .7152 * pixels[i + 1] + .0722 * pixels[i + 2]);
    histogram[pixels[i]]++;
  }
  function percentile(fraction) {
    const target = pixels.length / 4 * fraction;
    let sum = 0;
    for (let i = 0; i < 256; i++) if ((sum += histogram[i]) >= target) return i;
    return 255;
  }
  const low = percentile(.01), high = percentile(.99), reverse = percentile(.5) < (low + high) / 2;
  for (let i = 0; i < pixels.length; i += 4) {
    let level = Math.max(0, Math.min(255, 255 * (pixels[i] - low) / Math.max(1, high - low)));
    if (reverse) level = 255 - level;
    if (binary) level = level < 178 ? 0 : 255;
    pixels[i] = pixels[i + 1] = pixels[i + 2] = level;
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}

function numericReading(data, width) {
  const words = (data.blocks || []).flatMap(b => b.paragraphs.flatMap(p => p.lines.flatMap(l => l.words)));
  const matches = [];
  for (const word of words) {
    const text = word.text.normalize('NFKC').trim();
    const value = text.match(/^(?:[^0-9]*[：:·]\s*)?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*([万亿wWkK])?$/);
    if (!value) continue;
    matches.push({ value: (value[1] + (value[2] || '') + (value[3] || '')).replaceAll(',', ''), bbox: word.bbox, confidence: word.confidence, clipped: word.bbox.x0 <= 1 || word.bbox.x1 >= width - 1 });
  }
  if (matches.length !== 1) return null;
  // Some language models segment the Chinese unit into its own word.
  const separateUnit = data.text.normalize('NFKC').match(/\d\s*([万亿wWkK])(?:\s|$|[)）])/);
  if (separateUnit && !/[万亿wWkK]$/.test(matches[0].value)) matches[0].value += separateUnit[1];
  return matches[0];
}

function magnitude(value) {
  const text = String(value || '').replaceAll(',', '');
  const unit = text.slice(-1).toLowerCase();
  return parseFloat(text) * ({'亿': 1e8, '万': 1e4, w: 1e4, k: 1e3}[unit] || 1);
}

let digitWorkerPromise;
async function readDigits(image, bbox) {
  if (!digitWorkerPromise) {
    digitWorkerPromise = Tesseract.createWorker('eng', 1, workerOptions()).then(async worker => {
      await worker.setParameters({ tessedit_pageseg_mode: '8', tessedit_char_whitelist: '0123456789.,' });
      return worker;
    }).catch(error => { digitWorkerPromise = null; throw error; });
  }
  const canvas = document.createElement('canvas');
  const w = bbox.x1 - bbox.x0, h = bbox.y1 - bbox.y0;
  canvas.width = w + 24; canvas.height = h + 24;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'white'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, bbox.x0, bbox.y0, w, h, 12, 12, w, h);
  const worker = await digitWorkerPromise;
  const { data } = await runRecognition(worker, canvas);
  const text = data.text.trim().replaceAll(',', '');
  return /^\d+(?:\.\d+)?$/.test(text) && data.confidence >= 75 ? text : null;
}

async function readNumber(worker, crop, previous, pending) {
  const img = contrastImage(crop);
  const read = async image => {
    const { data } = await runRecognition(worker, image, {}, { text: true, blocks: true });
    return numericReading(data, image.width);
  };
  const first = await read(img);
  const largeChange = value => {
    const old = magnitude(previous), next = magnitude(value);
    return Number.isFinite(old) && Math.abs(next - old) > Math.max(10, old * .5);
  };
  if (first && !first.clipped && first.confidence >= 85 && !largeChange(first.value)) return { value: first.value };
  const binary = contrastImage(crop, true);
  const second = await read(binary);
  const usable = [first, second].filter(r => r && !r.clipped);
  const best = usable.reduce((a,b) => !a || b.confidence > a.confidence ? b : a, null);
  let value = null;
  if (best && !/[万亿wWkK]/.test(best.value)) {
    const grayBox = first && !first.clipped ? first.bbox : best.bbox;
    const a = await readDigits(img, grayBox);
    const b = await readDigits(binary, second && !second.clipped ? second.bbox : grayBox);
    if (a && a === b) value = a;
  } else if (usable.length === 2 && first.value === second.value && best.confidence >= 70) value = best.value;
  // A large swing must also be present in a separate frame.
  const confirmed = pending && Math.abs(magnitude(pending) - magnitude(value)) <= Math.max(1, magnitude(pending) * .05);
  if (value && (!largeChange(value) || confirmed)) return { value };
  return { value: null, candidate: value || best?.value || '', review: true, confirm: value || null };
}
