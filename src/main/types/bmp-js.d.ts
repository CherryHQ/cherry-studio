declare module 'bmp-js' {
  export interface BmpDecoded {
    /** RGBA pixels, four bytes per pixel, top-down. */
    data: Buffer
    width: number
    height: number
  }

  export function decode(buffer: Buffer): BmpDecoded
}
