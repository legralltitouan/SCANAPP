declare module 'utif2' {
  export interface UtifIfd {
    width: number;
    height: number;
    t256?: number[];
    t257?: number[];
    [key: string]: unknown;
  }
  export function decode(buffer: ArrayBuffer): UtifIfd[];
  export function decodeImage(buffer: ArrayBuffer, ifd: UtifIfd): void;
  export function toRGBA8(ifd: UtifIfd): Uint8Array;
}
