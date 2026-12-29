declare module "dicom-parser" {
  export interface DicomElement {
    tag: string;
    vr?: string;
    dataOffset: number;
    length: number;
    encapsulatedPixelData?: boolean;
    basicOffsetTable?: number[];
    fragments?: Array<{
      offset: number;
      position: number;
      length: number;
    }>;
  }

  export interface DataSet {
    byteArray: Uint8Array;
    elements: Record<string, DicomElement>;
    string(tag: string, index?: number): string | undefined;
    uint16(tag: string, index?: number): number | undefined;
    int16(tag: string, index?: number): number | undefined;
    uint32(tag: string, index?: number): number | undefined;
    floatString(tag: string, index?: number): number | undefined;
    intString(tag: string, index?: number): number | undefined;
  }

  export function parseDicom(byteArray: Uint8Array): DataSet;
  export function readEncapsulatedImageFrame(
    dataSet: DataSet,
    pixelDataElement: DicomElement,
    frameIndex: number,
  ): Uint8Array;
  export function readEncapsulatedPixelDataFromFragments(
    dataSet: DataSet,
    pixelDataElement: DicomElement,
    startFragmentIndex: number,
    numFragments?: number,
  ): Uint8Array;
}

declare module "jpeg-lossless-decoder-js" {
  export class Decoder {
    decode(buffer: ArrayBufferLike, offset?: number, length?: number): ArrayBuffer;
  }
  const mod: {
    Decoder: typeof Decoder;
  };
  export default mod;
}

declare module "jpeg-js" {
  export interface RawImageData {
    width: number;
    height: number;
    data: Uint8Array | Buffer;
  }
  export function encode(imgData: RawImageData, quality?: number): { data: Buffer; width: number; height: number };
  export function decode(jpegData: Uint8Array | Buffer, opts?: { useTArray?: boolean }): RawImageData;
  const mod: {
    encode: typeof encode;
    decode: typeof decode;
  };
  export default mod;
}
