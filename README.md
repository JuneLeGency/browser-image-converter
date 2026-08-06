# browser-image-converter

Convert images between formats entirely in the browser. No upload, no server, no accounts.

```ts
import { convert } from 'browser-image-converter';

const { blob, filename } = await convert(file, { to: 'jpeg', quality: 80 });
```

Decoding and encoding run as WebAssembly inside a Web Worker. The file never leaves the page — you can verify that by opening DevTools, switching to the Network tab, and converting something. Zero outbound requests. Disconnect from the internet after the page loads and it still works.

A production deployment of this is at **[imgc.letvr.com](https://imgc.letvr.com)** if you want to try it before reading code.

## Supported formats

| Format | Decode | Encode |
|---|:---:|:---:|
| JPEG | ✅ | ✅ |
| PNG | ✅ | ✅ |
| WebP | ✅ | ✅ |
| AVIF | ✅ | ✅ |
| JPEG XL | ✅ | ✅ |
| HEIC / HEIF | ✅ | ❌ |
| GIF | ✅ | ❌ |
| BMP | ✅ | ❌ |

## Install

```bash
npm install browser-image-converter
```

Requires a bundler that understands `new Worker(new URL(...), { type: 'module' })` — Vite, Rollup and webpack 5 all do.

## What this actually solves

Most online converters upload your file, process it on a server, and send the result back. A copy of your photo sits on someone else's machine, at least briefly, and what happens to it afterwards is a matter of trust.

Browsers can do this work themselves now. Image codecs compiled to WebAssembly run at close to native speed on the user's own CPU, which removes the server entirely. Nothing uploaded, nothing retained, nothing to breach.

The measured cost on an M-series Mac, 1200×675:

| Operation | Time | Output |
|---|---|---|
| HEIC decode | 60 ms | — |
| JPEG encode | 65 ms | 71 KB |
| PNG encode | 11 ms | 1075 KB |
| WebP encode | 82 ms | 61 KB |
| AVIF encode | 246 ms | 96 KB |
| JXL encode | 538 ms | 61 KB |

## Things that will bite you

These are the non-obvious problems this library already handles. If you are building your own, they are worth knowing about.

### PNG → JPEG turns transparent areas black

Canvas transparent pixels have RGB 0, so a lossy encoder with no alpha channel writes them as black. Users just see "your tool ruined my logo".

Composite onto white before encoding whenever the target format has no alpha:

```ts
const a = alpha / 255;
data[i]     = Math.round(data[i]     * a + 255 * (1 - a));
data[i + 1] = Math.round(data[i + 1] * a + 255 * (1 - a));
data[i + 2] = Math.round(data[i + 2] * a + 255 * (1 - a));
```

### Phone photos come out sideways

`createImageBitmap` ignores the EXIF orientation tag unless you ask for it:

```ts
await createImageBitmap(blob, { imageOrientation: 'from-image' });
```

Without this, every portrait photo from a phone is rotated 90°. It is the most common complaint about tools in this category.

### `file.type` is often empty for HEIC

iPhone HEIC files frequently arrive with no MIME type at all, and renamed extensions are common. Sniff the file header instead — HEIC and AVIF share the ISOBMFF box structure and are distinguished by the brand at bytes 8–12:

```ts
if (ascii(4, 4) === 'ftyp') {
  const brand = ascii(8, 4);
  if (brand === 'avif' || brand === 'avis') return 'avif';
  if (['heic', 'heix', 'hevc', 'mif1', 'msf1'].includes(brand)) return 'heic';
}
```

### HEIC cannot be an output format

HEIC is built on HEVC, whose encoders are patent-encumbered. There is no usable open-source implementation for the browser and there probably won't be one.

This matches real demand anyway — people want to get *out* of HEIC, not into it.

### Animated GIFs lose everything but the first frame

Every target format here is a still image. There is nowhere for the remaining frames to go. Say so in your UI rather than letting people discover it after downloading.

### jSquash decoders return `null` instead of throwing

On a corrupt stream you get `null`, not an exception. Check explicitly or you will get a confusing failure two stack frames later:

```ts
const result = await decode(buffer);
if (!result) throw new Error('decode returned null');
```

### Free the libheif heap or batch conversions crash

`libheif` allocates on the WASM heap and does not clean up on its own:

```ts
images.forEach((img) => img.free?.());
```

Without this, converting a folder of photos climbs until the tab dies.

### Testing codecs in Node needs two workarounds

The browser-only APIs (`createImageBitmap`, `OffscreenCanvas`) can't be tested outside a browser, but **HEIC decoding and every encoder are pure WASM and do run in Node** — useful in CI.

Two obstacles:

**1. You need an `ImageData` polyfill.** libheif's `display()` only wants an object with `data` / `width` / `height`.

**2. Node's `fetch` cannot load `file://`.** Emscripten fetches the `.wasm` by default and fails with `fetch failed`. This is *not* a code problem — it does not happen in browsers. Compile the wasm yourself and inject it:

```js
const mod = await import('@jsquash/jpeg/encode.js');   // Node needs the explicit .js
const wasmModule = await WebAssembly.compile(await readFile(WASM_PATH));
await mod.init(wasmModule);
const out = await mod.default(imageData, { quality: 75 });
```

### Vite will silently break the WASM loading

Each jSquash codec loads its binary with `new URL('x.wasm', import.meta.url)`.
Vite's dependency pre-bundling rewrites those modules into `node_modules/.vite/deps/`,
which breaks the relative path. The request then falls through to the SPA
fallback and the codec receives `index.html` instead of a wasm binary:

```
CompileError: WebAssembly.instantiate(): expected magic word 00 61 73 6d,
found 3c 21 64 6f
```

`3c 21 64 6f` is `<!do` — the opening of `<!doctype html>`. If you see that
magic-word error, you are looking at an HTML page, not a broken binary.

Excluding the packages from `optimizeDeps` is the documented fix:

```ts
optimizeDeps: {
  exclude: ['@jsquash/jpeg', '@jsquash/png', '@jsquash/webp',
            '@jsquash/avif', '@jsquash/jxl', 'libheif-js'],
}
```

**But note that this does not apply to code inside a Worker.** Vite optimises
worker dependencies separately, and the exclusion is not honoured there. If your
conversion runs in a Worker — as it should — either load the wasm explicitly:

```ts
import wasmUrl from '@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm?url';
import encode, { init } from '@jsquash/jpeg/encode';
await init(undefined, { locateFile: () => wasmUrl });
```

…or use a framework whose build already handles it. Astro works out of the box,
which is what [imgc.letvr.com](https://imgc.letvr.com) is built on.

### Memory is the real ceiling

Images are held uncompressed during conversion. A 100-megapixel image needs roughly 400 MB just for its `ImageData`. Process files one at a time; running conversions in parallel is the fastest way to crash a tab.

## Credits

The heavy lifting is done by other people's work:

- [jSquash](https://github.com/jamsinclair/jSquash) — browser builds of the Squoosh codecs
- [libheif-js](https://github.com/catdad-experiments/libheif-js) — HEIC decoding

## License

MIT
