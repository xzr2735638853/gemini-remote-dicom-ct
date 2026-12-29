import dicomParser from "dicom-parser";
import jpegLossless from "jpeg-lossless-decoder-js";
import jpeg from "jpeg-js";

export type WindowPresetName =
  | "abdomen"
  | "urinary"
  | "bone"
  | "lung"
  | "mediastinum"
  | "brain"
  | "liver"
  | "default";

export const WINDOW_PRESETS: Record<
  Exclude<WindowPresetName, "default">,
  { label: string; ww: number; wl: number }
> = {
  abdomen: { label: "腹部软组织窗", ww: 400, wl: 40 },
  urinary: { label: "泌尿系/结石窗", ww: 400, wl: 50 },
  bone: { label: "骨窗", ww: 1500, wl: 400 },
  lung: { label: "肺窗", ww: 1500, wl: -600 },
  mediastinum: { label: "纵隔窗", ww: 350, wl: 40 },
  brain: { label: "颅脑窗", ww: 80, wl: 40 },
  liver: { label: "肝窗", ww: 150, wl: 60 },
};

export interface DecodedDicomSlice {
  rows: number;
  cols: number;
  huPixels: Float32Array;
  minHu: number;
  maxHu: number;
  defaultWw: number;
  defaultWl: number;
  invert: boolean;
  sliceThickness?: number;
  sliceLocation?: number;
  instanceNumber?: number;
  seriesDescription?: string;
  transferSyntaxUid: string;
  pixelSpacing?: string;
  kvp?: string;
}

// 精简 5x7 位图字体（用于给 CT 切片左上角烧录层面号、Z 坐标和窗宽窗位，方便 Gemini 精准定位）
const FONT_5X7: Record<string, string[]> = {
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01110", "10001", "10000", "10111", "10001", "10001", "01110"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
  ":": ["00000", "00100", "00100", "00000", "00100", "00100", "00000"],
  "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  "#": ["01010", "11111", "01010", "01010", "11111", "01010", "00000"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
};

function drawLabelOnRgba(
  rgba: Uint8Array,
  width: number,
  height: number,
  text: string,
  startX: number,
  startY: number,
  scale = 2,
): void {
  const upper = text.toUpperCase();
  const charW = 6 * scale;
  const charH = 7 * scale;
  const pad = 4;
  const boxW = Math.min(width - startX, upper.length * charW + pad * 2);
  const boxH = Math.min(height - startY, charH + pad * 2);

  // 半透明深色底条提升对比度
  for (let y = startY; y < startY + boxH; y++) {
    if (y < 0 || y >= height) continue;
    for (let x = startX; x < startX + boxW; x++) {
      if (x < 0 || x >= width) continue;
      const idx = (y * width + x) * 4;
      rgba[idx] = Math.round(rgba[idx] * 0.25);
      rgba[idx + 1] = Math.round(rgba[idx + 1] * 0.25);
      rgba[idx + 2] = Math.round(rgba[idx + 2] * 0.25);
      rgba[idx + 3] = 255;
    }
  }

  let cursorX = startX + pad;
  const cursorY = startY + pad;
  for (const ch of upper) {
    const glyph = FONT_5X7[ch] ?? FONT_5X7[" "];
    for (let row = 0; row < glyph.length; row++) {
      const line = glyph[row];
      for (let col = 0; col < line.length; col++) {
        if (line[col] !== "1") continue;
        for (let sy = 0; sy < scale; sy++) {
          const py = cursorY + row * scale + sy;
          if (py < 0 || py >= height) continue;
          for (let sx = 0; sx < scale; sx++) {
            const px = cursorX + col * scale + sx;
            if (px < 0 || px >= width) continue;
            const idx = (py * width + px) * 4;
            rgba[idx] = 255;
            rgba[idx + 1] = 232;
            rgba[idx + 2] = 128;
            rgba[idx + 3] = 255;
          }
        }
      }
    }
    cursorX += charW;
  }
}

function parseFirstNumber(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const first = raw.split("\\")[0]?.trim();
  const n = Number(first);
  return Number.isFinite(n) ? n : fallback;
}

export function resolveWindow(
  preset: WindowPresetName | undefined,
  customWw: number | undefined,
  customWl: number | undefined,
  defaultWw: number,
  defaultWl: number,
): { ww: number; wl: number; label: string } {
  if (typeof customWw === "number" && typeof customWl === "number" && customWw > 0) {
    return { ww: customWw, wl: customWl, label: `自定义(${customWw}/${customWl})` };
  }
  if (preset && preset !== "default" && preset in WINDOW_PRESETS) {
    const p = WINDOW_PRESETS[preset];
    return { ww: p.ww, wl: p.wl, label: p.label };
  }
  return {
    ww: defaultWw > 0 ? defaultWw : 400,
    wl: Number.isFinite(defaultWl) ? defaultWl : 40,
    label: "DICOM默认窗",
  };
}

export function decodeDicomBuffer(buffer: Uint8Array): DecodedDicomSlice {
  const ds = dicomParser.parseDicom(buffer);
  const rows = ds.uint16("x00280010") ?? 512;
  const cols = ds.uint16("x00280011") ?? 512;
  const bitsAllocated = ds.uint16("x00280100") ?? 16;
  const pixelRep = ds.uint16("x00280103") ?? 0;
  const photometric = (ds.string("x00280004") ?? "MONOCHROME2").trim();
  const slope = parseFirstNumber(ds.string("x00281053"), 1);
  const intercept = parseFirstNumber(ds.string("x00281052"), 0);
  const defaultWl = parseFirstNumber(ds.string("x00281050"), 40);
  const defaultWw = parseFirstNumber(ds.string("x00281051"), 400);
  const transferSyntaxUid = (ds.string("x00020010") ?? "1.2.840.10008.1.2.1").trim();

  const sliceThicknessRaw = ds.string("x00180050");
  const sliceLocationRaw = ds.string("x00201041");
  const instanceNumRaw = ds.string("x00200013");

  const pixelDataElem = ds.elements.x7fe00010;
  if (!pixelDataElem) {
    throw new Error("DICOM 文件缺少 PixelData (7FE0,0010) 元素");
  }

  let rawPixels: Int16Array | Uint16Array | Uint8Array;

  if (pixelDataElem.encapsulatedPixelData) {
    const frameBytes = pixelDataElem.basicOffsetTable?.length
      ? dicomParser.readEncapsulatedImageFrame(ds, pixelDataElem, 0)
      : dicomParser.readEncapsulatedPixelDataFromFragments(
          ds,
          pixelDataElem,
          0,
          pixelDataElem.fragments?.length ?? 1,
        );

    if (
      transferSyntaxUid === "1.2.840.10008.1.2.4.57" ||
      transferSyntaxUid === "1.2.840.10008.1.2.4.70"
    ) {
      const decoder = new jpegLossless.Decoder();
      const decodedBuf = decoder.decode(
        frameBytes.buffer,
        frameBytes.byteOffset,
        frameBytes.byteLength,
      );
      if (bitsAllocated <= 8) {
        rawPixels = new Uint8Array(decodedBuf);
      } else {
        rawPixels = pixelRep === 1 ? new Int16Array(decodedBuf) : new Uint16Array(decodedBuf);
      }
    } else if (
      transferSyntaxUid === "1.2.840.10008.1.2.4.50" ||
      transferSyntaxUid === "1.2.840.10008.1.2.4.51"
    ) {
      const decoded = jpeg.decode(frameBytes, { useTArray: true });
      const gray = new Uint8Array(decoded.width * decoded.height);
      for (let i = 0; i < gray.length; i++) {
        gray[i] = decoded.data[i * 4];
      }
      rawPixels = gray;
    } else {
      throw new Error(`暂不支持的 DICOM 压缩传输语法：${transferSyntaxUid}`);
    }
  } else {
    const byteSlice = buffer.slice(
      pixelDataElem.dataOffset,
      pixelDataElem.dataOffset + pixelDataElem.length,
    );
    if (bitsAllocated <= 8) {
      rawPixels = byteSlice;
    } else {
      rawPixels =
        pixelRep === 1
          ? new Int16Array(byteSlice.buffer, byteSlice.byteOffset, byteSlice.byteLength / 2)
          : new Uint16Array(byteSlice.buffer, byteSlice.byteOffset, byteSlice.byteLength / 2);
    }
  }

  const pixelCount = rows * cols;
  const huPixels = new Float32Array(pixelCount);
  let minHu = Infinity;
  let maxHu = -Infinity;
  const len = Math.min(pixelCount, rawPixels.length);
  for (let i = 0; i < len; i++) {
    const hu = rawPixels[i] * slope + intercept;
    huPixels[i] = hu;
    if (hu < minHu) minHu = hu;
    if (hu > maxHu) maxHu = hu;
  }

  return {
    rows,
    cols,
    huPixels,
    minHu,
    maxHu,
    defaultWw,
    defaultWl,
    invert: photometric === "MONOCHROME1",
    sliceThickness: sliceThicknessRaw ? Number(sliceThicknessRaw) : undefined,
    sliceLocation: sliceLocationRaw ? Number(sliceLocationRaw) : undefined,
    instanceNumber: instanceNumRaw ? Number(instanceNumRaw) : undefined,
    seriesDescription: ds.string("x0008103e")?.trim(),
    transferSyntaxUid,
    pixelSpacing: ds.string("x00280030")?.trim(),
    kvp: ds.string("x00180060")?.trim(),
  };
}

export function renderWindowedRgba(
  slice: DecodedDicomSlice,
  ww: number,
  wl: number,
  targetSize?: number,
): { rgba: Uint8Array; width: number; height: number } {
  const { rows, cols, huPixels, invert } = slice;
  const low = wl - ww / 2;
  const range = ww > 0 ? ww : 1;

  const outW = targetSize && targetSize < cols ? targetSize : cols;
  const outH = targetSize && targetSize < rows ? Math.round((rows * outW) / cols) : rows;
  const rgba = new Uint8Array(outW * outH * 4);

  if (outW === cols && outH === rows) {
    for (let i = 0; i < rows * cols; i++) {
      let norm = (huPixels[i] - low) / range;
      if (norm < 0) norm = 0;
      else if (norm > 1) norm = 1;
      if (invert) norm = 1 - norm;
      const g = Math.round(norm * 255);
      const off = i * 4;
      rgba[off] = g;
      rgba[off + 1] = g;
      rgba[off + 2] = g;
      rgba[off + 3] = 255;
    }
  } else {
    const scaleX = cols / outW;
    const scaleY = rows / outH;
    for (let y = 0; y < outH; y++) {
      const sy = Math.min(rows - 1, Math.floor((y + 0.5) * scaleY));
      for (let x = 0; x < outW; x++) {
        const sx = Math.min(cols - 1, Math.floor((x + 0.5) * scaleX));
        let norm = (huPixels[sy * cols + sx] - low) / range;
        if (norm < 0) norm = 0;
        else if (norm > 1) norm = 1;
        if (invert) norm = 1 - norm;
        const g = Math.round(norm * 255);
        const off = (y * outW + x) * 4;
        rgba[off] = g;
        rgba[off + 1] = g;
        rgba[off + 2] = g;
        rgba[off + 3] = 255;
      }
    }
  }

  return { rgba, width: outW, height: outH };
}

export function renderSliceToJpegBase64(
  slice: DecodedDicomSlice,
  ww: number,
  wl: number,
  options?: {
    targetSize?: number;
    quality?: number;
    label?: string;
  },
): { base64: string; bytes: number; width: number; height: number } {
  const { rgba, width, height } = renderWindowedRgba(slice, ww, wl, options?.targetSize);
  if (options?.label) {
    drawLabelOnRgba(rgba, width, height, options.label, 8, 8, width >= 400 ? 2 : 1);
  }
  const encoded = jpeg.encode({ data: rgba, width, height }, options?.quality ?? 85);
  return {
    base64: encoded.data.toString("base64"),
    bytes: encoded.data.length,
    width,
    height,
  };
}

export function renderMontageToJpegBase64(
  items: Array<{
    slice: DecodedDicomSlice;
    label: string;
  }>,
  ww: number,
  wl: number,
  options?: {
    columns?: number;
    tileSize?: number;
    quality?: number;
  },
): { base64: string; bytes: number; width: number; height: number } {
  const cols = options?.columns ?? Math.min(3, Math.max(1, items.length));
  const rows = Math.ceil(items.length / cols);
  const tileSize = options?.tileSize ?? 320;
  const gap = 4;
  const totalW = cols * tileSize + (cols - 1) * gap;
  const totalH = rows * tileSize + (rows - 1) * gap;
  const canvas = new Uint8Array(totalW * totalH * 4);
  // 填充纯黑背景（alpha=255）
  for (let i = 3; i < canvas.length; i += 4) {
    canvas[i] = 255;
  }

  items.forEach((item, idx) => {
    const gx = idx % cols;
    const gy = Math.floor(idx / cols);
    const ox = gx * (tileSize + gap);
    const oy = gy * (tileSize + gap);

    const { rgba, width, height } = renderWindowedRgba(item.slice, ww, wl, tileSize);
    drawLabelOnRgba(rgba, width, height, item.label, 6, 6, tileSize >= 300 ? 2 : 1);

    for (let y = 0; y < Math.min(height, tileSize); y++) {
      const dstRowStart = ((oy + y) * totalW + ox) * 4;
      const srcRowStart = y * width * 4;
      canvas.set(rgba.subarray(srcRowStart, srcRowStart + Math.min(width, tileSize) * 4), dstRowStart);
    }
  });

  const encoded = jpeg.encode(
    { data: canvas, width: totalW, height: totalH },
    options?.quality ?? 82,
  );
  return {
    base64: encoded.data.toString("base64"),
    bytes: encoded.data.length,
    width: totalW,
    height: totalH,
  };
}
