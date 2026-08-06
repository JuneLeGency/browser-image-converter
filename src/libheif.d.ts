/**
 * libheif-js 的 ESM bundle 没有附带类型声明。
 * 这里只声明我们实际用到的那部分 API，而不是照抄整个 libheif 的 C 接口。
 */
declare module 'libheif-js/libheif-wasm/libheif-bundle.mjs' {
  interface HeifImage {
    get_width(): number;
    get_height(): number;
    /** 把解码结果写入传入的 ImageData；失败时回调参数为 falsy */
    display(imageData: ImageData, callback: (result: ImageData | null) => void): void;
    /** 释放 WASM 堆上的图像内存 */
    free?(): void;
  }

  interface HeifDecoderInstance {
    decode(data: Uint8Array): HeifImage[];
  }

  interface LibHeifModule {
    HeifDecoder: new () => HeifDecoderInstance;
    ready?: Promise<unknown>;
  }

  const factory: (options?: Record<string, unknown>) => LibHeifModule | Promise<LibHeifModule>;
  export default factory;
}
