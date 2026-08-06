/**
 * Public API.
 *
 * The worker speaks a low-level message protocol. This wraps it in a single
 * promise-returning function and handles the parts that are easy to get wrong:
 * sniffing the real input format, picking the right decoder, and flattening
 * alpha when the target cannot carry it.
 */

import type { ConvertRequest, DecoderKind, EncoderKind, WorkerResponse } from './convert.worker';

export interface FormatInfo {
  id: string;
  name: string;
  ext: string;
  mime: string;
  decoder: DecoderKind;
  encoder?: EncoderKind;
  /** Whether the format can carry an alpha channel */
  alpha: boolean;
}

/**
 * Supported formats.
 *
 * HEIC, GIF and BMP are input-only. For HEIC that is a hard constraint (see the
 * worker); for GIF and BMP it is a deliberate omission — nobody is asking to
 * convert *into* them.
 */
export const FORMATS: Record<string, FormatInfo> = {
  heic: { id: 'heic', name: 'HEIC', ext: 'heic', mime: 'image/heic', decoder: 'heic', alpha: true },
  jpeg: { id: 'jpeg', name: 'JPEG', ext: 'jpg', mime: 'image/jpeg', decoder: 'native', encoder: 'jpeg', alpha: false },
  png:  { id: 'png',  name: 'PNG',  ext: 'png', mime: 'image/png',  decoder: 'native', encoder: 'png',  alpha: true },
  webp: { id: 'webp', name: 'WebP', ext: 'webp', mime: 'image/webp', decoder: 'native', encoder: 'webp', alpha: true },
  avif: { id: 'avif', name: 'AVIF', ext: 'avif', mime: 'image/avif', decoder: 'native', encoder: 'avif', alpha: true },
  jxl:  { id: 'jxl',  name: 'JPEG XL', ext: 'jxl', mime: 'image/jxl', decoder: 'jxl', encoder: 'jxl', alpha: true },
  gif:  { id: 'gif',  name: 'GIF',  ext: 'gif', mime: 'image/gif',  decoder: 'native', alpha: true },
  bmp:  { id: 'bmp',  name: 'BMP',  ext: 'bmp', mime: 'image/bmp',  decoder: 'native', alpha: false },
};

/**
 * Identify a format from the file header rather than the extension or MIME type.
 *
 * This matters more than it looks. HEIC files coming off an iPhone often arrive
 * with an empty `file.type`, and renamed extensions are common. File headers
 * do not lie.
 */
export function sniffFormat(bytes: Uint8Array): string | null {
  const ascii = (start: number, len: number) =>
    String.fromCharCode(...bytes.subarray(start, start + len));

  if (bytes.length < 12) return null;

  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes[0] === 0x89 && ascii(1, 3) === 'PNG') return 'png';
  if (ascii(0, 3) === 'GIF') return 'gif';
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'bmp';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') return 'webp';

  // JPEG XL ships in two containers: raw codestream and ISOBMFF
  if (bytes[0] === 0xff && bytes[1] === 0x0a) return 'jxl';
  if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x00 && bytes[3] === 0x0c &&
      ascii(4, 4) === 'JXL ') {
    return 'jxl';
  }

  // HEIC and AVIF share the ISOBMFF box structure; the brand tells them apart
  if (ascii(4, 4) === 'ftyp') {
    const brand = ascii(8, 4);
    if (brand === 'avif' || brand === 'avis') return 'avif';
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heim', 'heis'].includes(brand)) {
      return 'heic';
    }
  }

  return null;
}

export interface ConvertOptions {
  /** Target format id, e.g. `'jpeg'` */
  to: string;
  /** 0–100, ignored by PNG. Defaults to 75. */
  quality?: number;
  /** Reuse an existing worker instead of spawning one per call */
  worker?: Worker;
}

export interface ConvertResult {
  blob: Blob;
  width: number;
  height: number;
  /** Suggested filename with the extension swapped */
  filename: string;
}

function createWorker(): Worker {
  return new Worker(new URL('./convert.worker.ts', import.meta.url), { type: 'module' });
}

let sharedWorker: Worker | null = null;
let seq = 0;

/**
 * Convert a File or Blob to another image format, entirely in the browser.
 *
 * ```ts
 * const { blob, filename } = await convert(file, { to: 'jpeg', quality: 80 });
 * ```
 *
 * Conversions are processed one at a time by design. Running them in parallel
 * is an easy way to run out of memory — a 50-megapixel image needs about 200 MB
 * just to hold its ImageData.
 */
export async function convert(input: File | Blob, options: ConvertOptions): Promise<ConvertResult> {
  const target = FORMATS[options.to];
  if (!target) throw new Error(`Unknown target format: ${options.to}`);
  if (!target.encoder) throw new Error(`${target.name} is input-only and cannot be produced`);

  const buffer = await input.arrayBuffer();
  const sourceId = sniffFormat(new Uint8Array(buffer.slice(0, 32)));
  if (!sourceId) throw new Error('Unrecognised image format');

  const source = FORMATS[sourceId]!;
  const name = input instanceof File ? input.name : 'image';
  const dot = name.lastIndexOf('.');
  const filename = `${dot > 0 ? name.slice(0, dot) : name}.${target.ext}`;

  // Same format in and out: nothing to do
  if (sourceId === target.id) {
    return { blob: new Blob([buffer], { type: target.mime }), width: 0, height: 0, filename };
  }

  const worker = options.worker ?? (sharedWorker ??= createWorker());
  const id = `c${++seq}`;

  const response = await new Promise<WorkerResponse>((resolve) => {
    const onMessage = (event: MessageEvent<WorkerResponse>) => {
      if (event.data.id !== id) return;
      worker.removeEventListener('message', onMessage);
      resolve(event.data);
    };
    worker.addEventListener('message', onMessage);

    const request: ConvertRequest = {
      id,
      buffer,
      mime: source.mime,
      decoder: source.decoder,
      encoder: target.encoder!,
      quality: options.quality ?? 75,
      targetSupportsAlpha: target.alpha,
    };
    // Transfer ownership rather than copying — saves a full duplicate of the file
    worker.postMessage(request, [buffer]);
  });

  if (response.type === 'error') {
    throw new Error(`${response.code}: ${response.detail ?? 'conversion failed'}`);
  }

  return {
    blob: new Blob([response.buffer], { type: target.mime }),
    width: response.width,
    height: response.height,
    filename,
  };
}

/** Release the shared worker. Only needed if you are tearing down the page. */
export function dispose(): void {
  sharedWorker?.terminate();
  sharedWorker = null;
}

export type { ConvertRequest, WorkerResponse, DecoderKind, EncoderKind };
