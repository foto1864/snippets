import { AutoModel, AutoProcessor, RawImage, env } from '@huggingface/transformers';

// Models come from the Hugging Face hub and are kept in the browser cache.
env.allowLocalModels = false;

/** Open-licensed segmentation models. `dtype` is picked per device. */
const MODELS = {
  standard: { id: 'onnx-community/ormbg-ONNX', dtype: { webgpu: 'fp16', wasm: 'uint8' } },
  high: { id: 'onnx-community/BiRefNet_lite-ONNX', dtype: { webgpu: 'fp16', wasm: 'fp32' } },
};

let loaded = null; // { key, device, model, processor }

async function load(key, device) {
  if (loaded?.key === key && loaded.device === device) return loaded;
  await loaded?.model.dispose?.();
  loaded = null;
  const spec = MODELS[key];
  const progress_callback = (info) => {
    if (info.status === 'progress_total') {
      self.postMessage({ type: 'download', loaded: info.loaded, total: info.total });
    }
  };
  const [model, processor] = await Promise.all([
    AutoModel.from_pretrained(spec.id, { device, dtype: spec.dtype[device], progress_callback }),
    AutoProcessor.from_pretrained(spec.id),
  ]);
  loaded = { key, device, model, processor };
  return loaded;
}

/** Returns a single-channel alpha mask (0–255) at the image's size. */
async function segment({ model, processor }, imageData) {
  const { width, height } = imageData;
  const image = new RawImage(new Uint8ClampedArray(imageData.data), width, height, 4);
  const { pixel_values } = await processor(image);
  const session = model.sessions.model;
  const output = await model({ [session.inputNames[0]]: pixel_values });
  const item = output[session.outputNames[0]][0].to('float32'); // fp16 models return float16
  if (item.data.some((x) => x < -1e-5 || x > 1 + 1e-5)) item.sigmoid_();
  const mask = await RawImage.fromTensor(item.mul_(255).to('uint8')).resize(width, height);
  return new Uint8ClampedArray(mask.data); // own buffer, safe to transfer
}

self.onmessage = async ({ data }) => {
  const { id, model: key, device, imageData } = data;
  try {
    let m;
    try {
      m = await load(key, device);
    } catch (err) {
      // Some GPUs lack fp16 or WebGPU features; the CPU backend always works.
      if (device !== 'webgpu') throw err;
      console.warn('WebGPU failed, falling back to WASM:', err);
      m = await load(key, 'wasm');
    }
    self.postMessage({ type: 'ready', id });
    const mask = await segment(m, imageData);
    self.postMessage({ type: 'done', id, mask }, [mask.buffer]);
  } catch (err) {
    self.postMessage({ type: 'error', id, error: err?.message || String(err) });
  }
};
