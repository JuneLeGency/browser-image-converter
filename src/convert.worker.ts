/// <reference lib="webworker" />

/**
 * Image conversion worker.
 *
 * All decoding and encoding happens here so the main thread stays free.
 * This is not fussiness: encoding a 40-megapixel image to AVIF occupies the
 * CPU for several seconds, and doing that on the main thread freezes the page
 * and wrecks INP — which is a Core Web Vitals ranking signal.
 *
 * Codecs are always imported dynamically. Someone converting HEIC to JPEG
 * should not be made to download the JXL and AVIF WASM binaries too.
 */

export type DecoderKind = 'native' | 'heic' | 'jxl';
export type EncoderKind = 'jpeg' | 'png' | 'webp' | 'avif' | 'jxl';

export interface ConvertRequest {
  id: string;
  buffer: ArrayBuffer;
  /** MIME type of the input; the native decode path needs it to build a Blob */
  mime: string;
  decoder: DecoderKind;
  encoder: EncoderKind;
  /** 0–100. Ignored by PNG. */
  quality: number;
  /** Whether the target format has an alpha channel; if not, transparency is flattened */
  targetSupportsAlpha: boolean;
}

export type WorkerResponse =
  | { type: 'done'; id: string; buffer: ArrayBuffer; width: number; height: number }
  | { type: 'error'; id: string; code: 'decode' | 'encode' | 'noSupport'; detail?: string };

/* ------------------------------------------------------------------ */
/* Decoding                                                            */
/* ------------------------------------------------------------------ */

/**
 * Browser-native decoding, used for JPEG / PNG / WebP / GIF / BMP. Those
 * decoders already ship in the browser; downloading another copy as WASM
 * would be pure waste.
 *
 * `imageOrientation: 'from-image'` makes the browser apply the EXIF orientation
 * tag. Without it, photos taken in portrait on a phone come out lying on their
 * side — the single most common complaint about tools in this category.
 */
async function decodeNative(buffer: ArrayBuffer, mime: string): Promise<ImageData> {
  const blob = new Blob([buffer], { type: mime });
  const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('2d context unavailable');
    ctx.drawImage(bitmap, 0, 0);
    return ctx.getImageData(0, 0, bitmap.width, bitmap.height);
  } finally {
    bitmap.close();
  }
}

let heifModule: Promise<any> | null = null;

async function loadHeif(): Promise<any> {
  if (!heifModule) {
    heifModule = import('libheif-js/libheif-wasm/libheif-bundle.mjs').then(async (mod) => {
      const factory = (mod as any).default ?? mod;
      const instance = factory();
      // Emscripten factories sometimes return the module synchronously and
      // sometimes a promise. Handle both.
      const resolved = typeof instance?.then === 'function' ? await instance : instance;
      if (resolved?.ready && typeof resolved.ready.then === 'function') {
        await resolved.ready;
      }
      return resolved;
    });
  }
  return heifModule;
}

/**
 * HEIC / HEIF decoding.
 *
 * HEIC is input-only here. It is built on HEVC, whose encoders are
 * patent-encumbered, and there is no usable open-source implementation for the
 * browser. That matches real demand anyway: people want to get *out* of HEIC.
 */
async function decodeHeic(buffer: ArrayBuffer): Promise<ImageData> {
  const libheif = await loadHeif();
  const decoder = new libheif.HeifDecoder();
  const images = decoder.decode(new Uint8Array(buffer));

  if (!images || images.length === 0) {
    throw new Error('no images in container');
  }

  // A HEIC container can hold several images (Live Photos, bursts).
  // The primary one is what people want.
  const image = images[0];
  const width = image.get_width();
  const height = image.get_height();

  const imageData = new ImageData(new Uint8ClampedArray(width * height * 4), width, height);

  await new Promise<void>((resolve, reject) => {
    image.display(imageData, (result: unknown) => {
      if (!result) reject(new Error('libheif display failed'));
      else resolve();
    });
  });

  // Free the WASM heap immediately, or batch conversions climb until they crash
  images.forEach((img: any) => img.free?.());

  return imageData;
}

async function decodeJxl(buffer: ArrayBuffer): Promise<ImageData> {
  const { default: decode } = await import('@jsquash/jxl/decode');
  const result = await decode(buffer);
  // jSquash decoders return null on a corrupt stream rather than throwing
  if (!result) throw new Error('jxl decode returned null');
  return result;
}

async function decode(req: ConvertRequest): Promise<ImageData> {
  switch (req.decoder) {
    case 'heic':
      return decodeHeic(req.buffer);
    case 'jxl':
      return decodeJxl(req.buffer);
    case 'native':
    default:
      try {
        return await decodeNative(req.buffer, req.mime);
      } catch (err) {
        // AVIF native decoding fails on a few older browsers; fall back to WASM.
        // No other format benefits from a fallback, so let those throw.
        if (req.mime === 'image/avif') {
          const { default: decodeAvif } = await import('@jsquash/avif/decode');
          const result = await decodeAvif(req.buffer);
          if (!result) throw new Error('avif decode returned null');
          return result;
        }
        throw err;
      }
  }
}

/* ------------------------------------------------------------------ */
/* Alpha handling                                                      */
/* ------------------------------------------------------------------ */

/**
 * Composite transparent pixels onto white when the target format has no
 * alpha channel.
 *
 * Skip this and PNG→JPEG turns transparent areas black, because canvas
 * transparent pixels have RGB 0. It is the classic bug in this category —
 * users just see "your tool made my logo black". White is the intuitive default.
 */
function flattenAlpha(imageData: ImageData): ImageData {
  const data = imageData.data;
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3]!;
    if (alpha === 255) continue;
    const a = alpha / 255;
    const inv = 1 - a;
    data[i] = Math.round(data[i]! * a + 255 * inv);
    data[i + 1] = Math.round(data[i + 1]! * a + 255 * inv);
    data[i + 2] = Math.round(data[i + 2]! * a + 255 * inv);
    data[i + 3] = 255;
  }
  return imageData;
}

/** Whether the image actually uses its alpha channel; if not, skip the pass entirely */
function hasTransparency(imageData: ImageData): boolean {
  const data = imageData.data;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i]! < 255) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Encoding                                                            */
/* ------------------------------------------------------------------ */

async function encode(
  imageData: ImageData,
  encoder: EncoderKind,
  quality: number,
): Promise<ArrayBuffer> {
  switch (encoder) {
    case 'jpeg': {
      const { default: enc } = await import('@jsquash/jpeg/encode');
      return enc(imageData, { quality });
    }
    case 'png': {
      // PNG is lossless; there is no quality knob
      const { default: enc } = await import('@jsquash/png/encode');
      return enc(imageData);
    }
    case 'webp': {
      const { default: enc } = await import('@jsquash/webp/encode');
      return enc(imageData, { quality });
    }
    case 'avif': {
      const { default: enc } = await import('@jsquash/avif/encode');
      // speed 6 is a pragmatic point between encode time and compression;
      // going lower gets slow enough that users assume it has hung
      return enc(imageData, { quality, speed: 6 });
    }
    case 'jxl': {
      const { default: enc } = await import('@jsquash/jxl/encode');
      return enc(imageData, { quality });
    }
  }
}

/* ------------------------------------------------------------------ */
/* Message loop                                                        */
/* ------------------------------------------------------------------ */

self.addEventListener('message', async (event: MessageEvent<ConvertRequest>) => {
  const req = event.data;
  const respond = (msg: WorkerResponse, transfer?: Transferable[]) => {
    (self as unknown as Worker).postMessage(msg, { transfer: transfer ?? [] });
  };

  let imageData: ImageData;
  try {
    imageData = await decode(req);
  } catch (err) {
    respond({
      type: 'error',
      id: req.id,
      code: 'decode',
      detail: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  try {
    if (!req.targetSupportsAlpha && hasTransparency(imageData)) {
      imageData = flattenAlpha(imageData);
    }
    const out = await encode(imageData, req.encoder, req.quality);
    respond(
      { type: 'done', id: req.id, buffer: out, width: imageData.width, height: imageData.height },
      [out],
    );
  } catch (err) {
    respond({
      type: 'error',
      id: req.id,
      code: 'encode',
      detail: err instanceof Error ? err.message : String(err),
    });
  }
});
