import { useEffect, useRef, useState } from 'react';
import ToolShell, { useConverter } from '../components/ToolShell';
import { ColorInput, Field, Segmented, Toggle } from '../components/controls';
import { baseName, formatBytes, nextFrame } from '../lib/files';
import { FORMATS, canvasToBlob, decodeImage, drawToCanvas, targetSize } from '../lib/image';

/** Longest side sent to the model; the mask is scaled back up to full size. */
const WORK_SIZE = 2048;

const QUALITY = {
  standard: { label: 'Standard', download: '44 MB', gpuDownload: '88 MB' },
  high: { label: 'High', download: '224 MB', gpuDownload: '115 MB' },
};

let gpuCheck;
/** True when WebGPU is usable (much faster, and lets the high-quality model use fp16). */
const hasWebGPU = () =>
  (gpuCheck ??= (async () => {
    try {
      return !!(await navigator.gpu?.requestAdapter());
    } catch {
      return false;
    }
  })());

/**
 * Runs the segmentation model in a worker. The worker keeps the model loaded
 * between images and is terminated on cancel or when leaving the page.
 */
function useSegmenter() {
  const worker = useRef(null);
  const jobs = useRef(new Map());

  const stop = () => {
    worker.current?.terminate();
    worker.current = null;
    jobs.current.forEach(({ reject }) => reject(new DOMException('Cancelled', 'AbortError')));
    jobs.current.clear();
  };
  useEffect(() => stop, []);

  return (imageData, { model, device, onDownload, onReady, signal }) => {
    if (!worker.current) {
      worker.current = new Worker(new URL('../workers/bgremove.worker.js', import.meta.url), { type: 'module' });
      worker.current.onmessage = ({ data }) => {
        const job = jobs.current.get(data.id);
        if (data.type === 'download') {
          jobs.current.forEach((j) => j.onDownload?.(data.loaded, data.total));
          return;
        }
        if (!job) return;
        if (data.type === 'ready') return job.onReady?.();
        jobs.current.delete(data.id);
        if (data.type === 'error') job.reject(new Error(data.error));
        else job.resolve(data.mask);
      };
      worker.current.onerror = (e) => {
        const err = new Error(e.message || 'The background remover failed to start.');
        jobs.current.forEach(({ reject }) => reject(err));
        jobs.current.clear();
      };
    }
    const id = Math.random().toString(36).slice(2);
    return new Promise((resolve, reject) => {
      jobs.current.set(id, { resolve, reject, onDownload, onReady });
      signal?.addEventListener('abort', stop, { once: true });
      worker.current.postMessage({ id, model, device, imageData }, [imageData.data.buffer]);
    });
  };
}

/** Bounding box of mask pixels above a threshold, or null when the mask is empty. */
function maskBounds(mask, width, height, threshold = 16) {
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (mask[row + x] > threshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return maxX < 0 ? null : { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

/** Turns a single-channel mask into a canvas whose alpha is the mask. */
function maskCanvas(mask, width, height, sharp) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(width, height);
  const d = img.data;
  for (let i = 0; i < mask.length; i++) {
    d[i * 4 + 3] = sharp ? (mask[i] >= 128 ? 255 : 0) : mask[i];
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

export default function RemoveBackground({ tool }) {
  const c = useConverter({ kinds: tool.accepts });
  const segment = useSegmenter();
  const [quality, setQuality] = useState('standard');
  const [gpu, setGpu] = useState(null);
  const [background, setBackground] = useState('transparent');
  const [color, setColor] = useState('#ffffff');
  const [format, setFormat] = useState('png');
  const [crop, setCrop] = useState(false);
  const [sharp, setSharp] = useState(false);

  useEffect(() => {
    hasWebGPU().then(setGpu);
  }, []);

  // JPG has no transparency, so it is only offered with a colour background.
  const outFormat = background === 'transparent' && format === 'jpg' ? 'png' : format;

  const onRun = () =>
    c.run(async (report, signal) => {
      const device = gpu ? 'webgpu' : 'wasm';
      const outputs = [];
      const total = c.items.length;
      for (const [n, { file }] of c.items.entries()) {
        const step = total > 1 ? ` ${n + 1} of ${total}` : '';
        report(n / total, `Reading image${step}…`);
        await nextFrame();

        const decoded = await decodeImage(file);
        const { width, height } = decoded;
        let full, mask, small;
        try {
          full = drawToCanvas(decoded, width, height, null);
          small = targetSize(width, height, { mode: 'fit', width: WORK_SIZE, height: WORK_SIZE });
          const work = drawToCanvas(decoded, small.width, small.height, null);
          const imageData = work.getContext('2d').getImageData(0, 0, small.width, small.height);
          work.width = work.height = 0;

          report(n / total, n === 0 ? 'Loading the AI model…' : `Removing background${step}…`);
          mask = await segment(imageData, {
            model: quality,
            device,
            signal,
            onDownload: (loaded, size) =>
              report(
                (n + Math.min(0.9, loaded / size) * 0.9) / total,
                `Downloading the AI model (one time): ${formatBytes(loaded)} of ${formatBytes(size)}`,
              ),
            onReady: () => report((n + 0.9) / total, `Removing background${step}…`),
          });
        } finally {
          decoded.close();
        }

        // Cut out the subject: keep the original pixels where the mask is opaque.
        const alpha = maskCanvas(mask, small.width, small.height, sharp);
        const ctx = full.getContext('2d');
        ctx.globalCompositeOperation = 'destination-in';
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(alpha, 0, 0, width, height);
        alpha.width = alpha.height = 0;

        let out = full;
        if (crop) {
          const b = maskBounds(mask, small.width, small.height);
          if (b) {
            const sx = width / small.width;
            const sy = height / small.height;
            const pad = Math.round(Math.max(b.w * sx, b.h * sy) * 0.02);
            const x = Math.max(0, Math.floor(b.x * sx) - pad);
            const y = Math.max(0, Math.floor(b.y * sy) - pad);
            const w = Math.min(width, Math.ceil((b.x + b.w) * sx) + pad) - x;
            const h = Math.min(height, Math.ceil((b.y + b.h) * sy) + pad) - y;
            out = document.createElement('canvas');
            out.width = w;
            out.height = h;
            out.getContext('2d').drawImage(full, x, y, w, h, 0, 0, w, h);
            full.width = full.height = 0;
          }
        }

        if (background === 'color') {
          const octx = out.getContext('2d');
          octx.globalCompositeOperation = 'destination-over';
          octx.fillStyle = color;
          octx.fillRect(0, 0, out.width, out.height);
        }

        const fmt = FORMATS[outFormat];
        const blob = await canvasToBlob(out, fmt.mime, fmt.lossy ? 0.92 : undefined);
        outputs.push({
          name: `${baseName(file.name)}-no-bg.${fmt.ext}`,
          blob,
          note: `${out.width}×${out.height}${background === 'color' ? `, ${color} background` : ', transparent'}`,
        });
        out.width = out.height = 0;
      }
      return outputs;
    });

  const q = QUALITY[quality];

  return (
    <ToolShell
      converter={c}
      kinds={tool.accepts}
      onRun={onRun}
      canRun={gpu !== null}
      runLabel="Remove background"
      zipName="no-background.zip"
      options={
        <>
          <Field
            label="Quality"
            hint={
              <>
                {quality === 'high'
                  ? 'Cleaner edges on hair, fur and fine detail.'
                  : 'Good for people, products and most photos.'}{' '}
                The model ({gpu ? q.gpuDownload : q.download}) downloads once, then stays cached in your browser.
                {gpu === false && quality === 'high' && ' Without WebGPU this is slow; Chrome or Edge on a recent computer is fastest.'}
              </>
            }
          >
            <Segmented
              ariaLabel="Quality"
              value={quality}
              onChange={setQuality}
              options={Object.entries(QUALITY).map(([value, d]) => ({ value, label: d.label }))}
            />
          </Field>
          <Field label="Background">
            <Segmented
              ariaLabel="Background"
              value={background}
              onChange={setBackground}
              options={[
                { value: 'transparent', label: 'Transparent' },
                { value: 'color', label: 'Colour' },
              ]}
            />
          </Field>
          {background === 'color' && (
            <Field>
              <ColorInput value={color} onChange={setColor} />
            </Field>
          )}
          <Field label="Format">
            <Segmented
              ariaLabel="Format"
              value={outFormat}
              onChange={setFormat}
              options={(background === 'color' ? ['png', 'jpg', 'webp'] : ['png', 'webp']).map((v) => ({
                value: v,
                label: FORMATS[v].label,
              }))}
            />
          </Field>
          <Field>
            <Toggle checked={crop} onChange={setCrop}>
              Crop to subject
            </Toggle>
          </Field>
          <Field hint="Sharp edges suit logos and products; soft edges keep hair natural.">
            <Toggle checked={sharp} onChange={setSharp}>
              Sharp edges
            </Toggle>
          </Field>
        </>
      }
    />
  );
}
