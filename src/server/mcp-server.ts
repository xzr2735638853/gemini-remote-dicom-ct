import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  RESOURCE_MIME_TYPE,
  RESOURCE_URI_META_KEY,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import {
  renderMontageToJpegBase64,
  renderSliceToJpegBase64,
  resolveWindow,
  type WindowPresetName,
} from "./dicom-codec.js";
import type { CtSlicePayload, CtViewerState } from "./types.js";
import {
  downloadFullSeries,
  getDecodedSlice,
  getLatestStudy,
  getStudyByKeyOrUrl,
  pickSeries,
  resolveYzhCloudStudy,
  type CloudSeriesInfo,
  type CloudStudyInfo,
} from "./yzhcloud.js";

export const APP_RESOURCE_URI = "ui://ct-viewer/app.html";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_HTML_PATH = path.resolve(__dirname, "../ui/app.html");

const WINDOW_PRESET_ENUM = z.enum([
  "abdomen",
  "urinary",
  "bone",
  "lung",
  "mediastinum",
  "brain",
  "liver",
  "default",
]);

function loadAppHtml(): string {
  const candidates = [
    process.env.CT_VIEWER_HTML_PATH,
    DEFAULT_HTML_PATH,
    path.resolve(process.cwd(), "dist/ui/app.html"),
    path.resolve(__dirname, "../../dist/ui/app.html"),
  ].filter((p): p is string => Boolean(p));

  for (const htmlPath of candidates) {
    if (fs.existsSync(htmlPath)) {
      return fs.readFileSync(htmlPath, "utf-8");
    }
  }
  throw new Error(
    `找不到打包后的 CT 浏览界面 HTML 文件，已尝试路径：${candidates.join(", ")}。请先执行 npm run build。`,
  );
}

function uiToolMeta(visibility?: Array<"model" | "app">) {
  return {
    ui: {
      resourceUri: APP_RESOURCE_URI,
      ...(visibility ? { visibility } : {}),
    },
    [RESOURCE_URI_META_KEY]: APP_RESOURCE_URI,
  };
}

function sampleEvenIndices(start: number, end: number, count: number): number[] {
  const s = Math.max(1, Math.round(start));
  const e = Math.max(s, Math.round(end));
  const n = Math.max(1, Math.min(count, e - s + 1));
  if (n === 1) return [Math.round((s + e) / 2)];
  const indices: number[] = [];
  for (let i = 0; i < n; i++) {
    const val = Math.round(s + ((e - s) * i) / (n - 1));
    if (!indices.includes(val)) indices.push(val);
  }
  return indices;
}

function buildSliceLabel(
  sliceIndex: number,
  total: number,
  zLoc: number | undefined,
  ww: number,
  wl: number,
): string {
  const zPart =
    typeof zLoc === "number" && Number.isFinite(zLoc) ? ` Z:${zLoc.toFixed(1)}` : "";
  return `#${sliceIndex}/${total}${zPart} W:${Math.round(ww)} L:${Math.round(wl)}`;
}

async function buildSlicePayload(
  study: CloudStudyInfo,
  series: CloudSeriesInfo,
  sliceIndex: number,
  windowPreset?: WindowPresetName,
  customWw?: number,
  customWl?: number,
): Promise<{
  payload: CtSlicePayload;
  jpegBase64: string;
  bytes: number;
}> {
  const fetched = await getDecodedSlice(study, series, sliceIndex);
  const { decoded } = fetched;
  const win = resolveWindow(
    windowPreset,
    customWw,
    customWl,
    decoded.defaultWw,
    decoded.defaultWl,
  );
  const label = buildSliceLabel(
    fetched.sliceIndex,
    series.sliceCount,
    decoded.sliceLocation,
    win.ww,
    win.wl,
  );
  const rendered = renderSliceToJpegBase64(decoded, win.ww, win.wl, {
    targetSize: 512,
    quality: 82,
    label,
  });

  const payload: CtSlicePayload = {
    seriesNumber: series.seriesNumber,
    sliceIndex: fetched.sliceIndex,
    totalSlices: series.sliceCount,
    instanceId: fetched.instanceId,
    sliceLocation:
      typeof decoded.sliceLocation === "number" && Number.isFinite(decoded.sliceLocation)
        ? decoded.sliceLocation
        : null,
    sliceThickness:
      typeof decoded.sliceThickness === "number" && Number.isFinite(decoded.sliceThickness)
        ? decoded.sliceThickness
        : series.sliceThickness,
    ww: win.ww,
    wl: win.wl,
    windowLabel: win.label,
    minHu: Math.round(decoded.minHu),
    maxHu: Math.round(decoded.maxHu),
    rows: decoded.rows,
    cols: decoded.cols,
    imageDataUrl: `data:image/jpeg;base64,${rendered.base64}`,
  };

  return { payload, jpegBase64: rendered.base64, bytes: rendered.bytes };
}

function buildViewerState(study: CloudStudyInfo, activeSlice: CtSlicePayload): CtViewerState {
  return {
    studyKey: study.studyKey,
    modality: study.modality,
    studyDate: study.studyDate,
    checkItems: study.checkItems,
    patientSex: study.patientSex,
    patientAge: study.patientAge,
    recommendedThinSeriesNumber: study.recommendedThinSeriesNumber,
    series: study.series.map((s) => ({
      seriesNumber: s.seriesNumber,
      description: s.description,
      sliceCount: s.sliceCount,
      sliceThickness: s.sliceThickness,
      isThinCandidate: s.isThinCandidate,
    })),
    activeSlice,
    updatedAt: new Date().toISOString(),
  };
}

function formatStudySummaryText(study: CloudStudyInfo): string {
  const seriesLines = study.series.map((s) => {
    const thick = s.sliceThickness !== null ? `${s.sliceThickness.toFixed(2)} mm` : "未知层厚";
    const badge = s.isThinCandidate ? " [推荐薄层序列]" : "";
    return `- 序列 Se ${s.seriesNumber}（${s.description}）：共 ${s.sliceCount} 层，层厚 ${thick}${badge}`;
  });
  return [
    `已成功解析云影像检查（studyKey: ${study.studyKey}）：`,
    `- 检查项目：${study.checkItems}`,
    `- 模态 / 时间：${study.modality} / ${study.studyDate || "未知"}`,
    `- 患者信息（已脱敏）：性别 ${study.patientSex}，年龄 ${study.patientAge}`,
    `- 序列列表：`,
    ...seriesLines,
  ].join("\n");
}

export function createMcpServer(): McpServer {
  const server = new McpServer(
    {
      name: "gemini-remote-dicom-ct",
      version: "2.0.0",
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  );

  // 1. 注册交互式 CT 切片浏览 MCP App 资源（单文件自包含 HTML）
  server.registerResource(
    "ct-viewer-ui",
    APP_RESOURCE_URI,
    {
      title: "云影像薄层 CT 交互浏览器",
      description: "在对话内交互式滑动浏览薄层 CT 切片与切换窗宽/窗位的 MCP App",
      mimeType: RESOURCE_MIME_TYPE,
    },
    async () => {
      const html = loadAppHtml();
      return {
        contents: [
          {
            uri: APP_RESOURCE_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                prefersBorder: true,
              },
            },
          },
        ],
      };
    },
  );

  // 2. 核心模型工具：解析云影像链接，自动定位薄层 CT，并返回 3x3 关键层面总览拼图 + 交互浏览器
  server.registerTool(
    "inspect_cloud_dicom",
    {
      title: "解析云影像并总览薄层 CT",
      description:
        "解析云影像链接（如 m.yzhcloud.com/dicom_2020/...），自动识别薄层 CT 序列，渲染一张 3×3 均匀采样的薄层总览拼图（含层面编号与 Z 轴位置）直接返回供影像观察，同时打开交互式 CT 切片浏览器。随后可用 get_ct_slices 查看任意区间的精细单层，或用 download_thin_ct_series 下载全套薄层 DICOM 文件。",
      inputSchema: z.object({
        url: z
          .string()
          .min(10)
          .describe("云影像链接（支持直接粘贴原始链接或带方括号的链接）"),
        windowPreset: WINDOW_PRESET_ENUM.optional().describe(
          "窗宽/窗位预设：abdomen(腹部软组织400/40)、urinary(泌尿系结石400/50)、bone(骨窗1500/400)、lung(肺窗1500/-600)、liver(肝窗150/60)、default(默认窗)。默认为 abdomen。",
        ),
        seriesNumber: z
          .string()
          .optional()
          .describe("可选：手动指定序列号；留空则自动选择最薄层 CT 序列。"),
      }),
      annotations: {
        readOnlyHint: true,
      },
      _meta: uiToolMeta(),
    },
    async ({ url, windowPreset, seriesNumber }) => {
      const study = await resolveYzhCloudStudy(url);
      const series = pickSeries(study, seriesNumber);
      const preset: WindowPresetName = windowPreset ?? "abdomen";

      // 均匀抽取 9 个关键层面生成 3x3 总览拼图，方便模型一次性把握全腹/盆腔结构
      const overviewIndices = sampleEvenIndices(
        Math.max(1, Math.round(series.sliceCount * 0.08)),
        Math.max(1, Math.round(series.sliceCount * 0.92)),
        Math.min(9, series.sliceCount),
      );

      const decodedList = await Promise.all(
        overviewIndices.map((idx) => getDecodedSlice(study, series, idx)),
      );

      const firstDecoded = decodedList[0].decoded;
      const win = resolveWindow(
        preset,
        undefined,
        undefined,
        firstDecoded.defaultWw,
        firstDecoded.defaultWl,
      );

      const montage = renderMontageToJpegBase64(
        decodedList.map((item) => ({
          slice: item.decoded,
          label: `#${item.sliceIndex} Z:${
            item.decoded.sliceLocation !== undefined
              ? item.decoded.sliceLocation.toFixed(0)
              : "?"
          }`,
        })),
        win.ww,
        win.wl,
        { columns: 3, tileSize: 280, quality: 80 },
      );

      const midIdx = overviewIndices[Math.floor(overviewIndices.length / 2)];
      const active = await buildSlicePayload(study, series, midIdx, preset);
      const viewerState = buildViewerState(study, active.payload);

      const sliceInfoLines = decodedList.map(
        (d) =>
          `#${d.sliceIndex} (Z=${
            d.decoded.sliceLocation !== undefined ? `${d.decoded.sliceLocation.toFixed(1)}mm` : "N/A"
          })`,
      );

      const summaryText = [
        formatStudySummaryText(study),
        "",
        `当前已选序列：Se ${series.seriesNumber}（共 ${series.sliceCount} 层，层厚 ${
          series.sliceThickness ?? "未知"
        } mm），窗宽/窗位：${win.label} (W:${win.ww} / L:${win.wl})。`,
        `下方附图为该薄层序列 3×3 均匀采样总览图，包含层面：${sliceInfoLines.join("、")}。`,
        `提示：如需对特定解剖区间（如双肾、输尿管走行区、膀胱或可疑病灶）进行高分辨率逐层细看，请调用 get_ct_slices(studyKeyOrUrl="${study.studyKey}", startSlice=..., endSlice=..., count=6, mode="individual" 或 "montage")；如需将全套 ${series.sliceCount} 张原始 .dcm 落盘保存，请调用 download_thin_ct_series(studyKeyOrUrl="${study.studyKey}")。`,
      ].join("\n");

      return {
        content: [
          { type: "text", text: summaryText },
          {
            type: "image",
            data: montage.base64,
            mimeType: "image/jpeg",
          },
        ],
        structuredContent: viewerState as unknown as Record<string, unknown>,
      };
    },
  );

  // 3. 精细看片工具：获取任意薄层区间的高清切片（支持单图逐层返回或拼图返回 + 自由调窗）
  server.registerTool(
    "get_ct_slices",
    {
      title: "获取指定薄层 CT 切片图像",
      description:
        "拉取指定云影像薄层 CT 序列的特定层面或区间，按指定窗宽/窗位（腹部软组织窗、泌尿系结石窗、骨窗、肺窗、肝窗或自定义 WW/WL）渲染为带层面号与 Z 坐标标注的高清图像返回给模型细看。",
      inputSchema: z.object({
        studyKeyOrUrl: z
          .string()
          .min(4)
          .describe("inspect_cloud_dicom 返回的 studyKey，或直接传入云影像链接"),
        seriesNumber: z.string().optional().describe("可选序列号，默认使用推荐薄层序列"),
        sliceNumbers: z
          .array(z.number().int().min(1))
          .max(12)
          .optional()
          .describe("直接指定要查看的 1-based 层面号数组（最多 12 层），如 [85, 95, 105, 115]"),
        startSlice: z.number().int().min(1).optional().describe("区间起始层面号（1-based）"),
        endSlice: z.number().int().min(1).optional().describe("区间结束层面号（1-based）"),
        count: z
          .number()
          .int()
          .min(1)
          .max(12)
          .optional()
          .describe("在 [startSlice, endSlice] 区间内均匀采样的层数（默认 6，最多 12）"),
        windowPreset: WINDOW_PRESET_ENUM.optional().describe("预设窗宽窗位，默认 abdomen"),
        windowWidth: z.number().positive().optional().describe("自定义窗宽 WW（需与 windowCenter 同时提供）"),
        windowCenter: z.number().optional().describe("自定义窗位 WL（需与 windowWidth 同时提供）"),
        mode: z
          .enum(["individual", "montage"])
          .optional()
          .describe("返回模式：individual 返回逐张高清 512×512 单图（建议 <=4 张），montage 返回高清网格拼图（建议 4~12 张）。留空时 <=4 张默认 individual，>4 张默认 montage。"),
      }),
      annotations: {
        readOnlyHint: true,
      },
      _meta: uiToolMeta(),
    },
    async ({
      studyKeyOrUrl,
      seriesNumber,
      sliceNumbers,
      startSlice,
      endSlice,
      count,
      windowPreset,
      windowWidth,
      windowCenter,
      mode,
    }) => {
      const study = await getStudyByKeyOrUrl(studyKeyOrUrl);
      const series = pickSeries(study, seriesNumber);

      let targetIndices: number[];
      if (sliceNumbers && sliceNumbers.length > 0) {
        targetIndices = Array.from(
          new Set(sliceNumbers.map((n) => Math.max(1, Math.min(series.sliceCount, n)))),
        ).slice(0, 12);
      } else {
        const s = startSlice ?? 1;
        const e = endSlice ?? series.sliceCount;
        targetIndices = sampleEvenIndices(
          Math.min(s, e),
          Math.min(series.sliceCount, Math.max(s, e)),
          count ?? 6,
        );
      }

      const decodedList = await Promise.all(
        targetIndices.map((idx) => getDecodedSlice(study, series, idx)),
      );

      const refDecoded = decodedList[0].decoded;
      const win = resolveWindow(
        windowPreset ?? "abdomen",
        windowWidth,
        windowCenter,
        refDecoded.defaultWw,
        refDecoded.defaultWl,
      );

      const effectiveMode = mode ?? (decodedList.length <= 4 ? "individual" : "montage");

      const contentBlocks: Array<
        { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
      > = [];

      const metaLines = decodedList.map((d) => {
        const zStr =
          d.decoded.sliceLocation !== undefined
            ? `${d.decoded.sliceLocation.toFixed(2)} mm`
            : "未知";
        return `- 层面 #${d.sliceIndex}/${series.sliceCount}（Instance ${d.instanceId}，Z=${zStr}，HU范围 ${Math.round(
          d.decoded.minHu,
        )} ~ ${Math.round(d.decoded.maxHu)}）`;
      });

      contentBlocks.push({
        type: "text",
        text: [
          `薄层 CT 切片已就绪（Se ${series.seriesNumber}，共 ${series.sliceCount} 层，层厚 ${
            series.sliceThickness ?? "未知"
          } mm，窗宽/窗位：${win.label} W:${win.ww}/L:${win.wl}，模式：${effectiveMode}）：`,
          ...metaLines,
        ].join("\n"),
      });

      if (effectiveMode === "individual") {
        // 限制单次最多 6 张独立高清图，避免超出传输体上限
        const sliceSubset = decodedList.slice(0, 6);
        for (const item of sliceSubset) {
          const label = buildSliceLabel(
            item.sliceIndex,
            series.sliceCount,
            item.decoded.sliceLocation,
            win.ww,
            win.wl,
          );
          const jpg = renderSliceToJpegBase64(item.decoded, win.ww, win.wl, {
            targetSize: 512,
            quality: 84,
            label,
          });
          contentBlocks.push({
            type: "image",
            data: jpg.base64,
            mimeType: "image/jpeg",
          });
        }
      } else {
        const cols = decodedList.length <= 4 ? 2 : decodedList.length <= 9 ? 3 : 4;
        const montage = renderMontageToJpegBase64(
          decodedList.map((item) => ({
            slice: item.decoded,
            label: `#${item.sliceIndex} Z:${
              item.decoded.sliceLocation !== undefined
                ? item.decoded.sliceLocation.toFixed(0)
                : "?"
            }`,
          })),
          win.ww,
          win.wl,
          { columns: cols, tileSize: 300, quality: 82 },
        );
        contentBlocks.push({
          type: "image",
          data: montage.base64,
          mimeType: "image/jpeg",
        });
      }

      const activeIdx = targetIndices[Math.floor(targetIndices.length / 2)];
      const active = await buildSlicePayload(
        study,
        series,
        activeIdx,
        windowPreset ?? "abdomen",
        windowWidth,
        windowCenter,
      );
      const viewerState = buildViewerState(study, active.payload);

      return {
        content: contentBlocks,
        structuredContent: viewerState as unknown as Record<string, unknown>,
      };
    },
  );

  // 4. 下载全套薄层 DICOM 工具：将全序列原始 .dcm 并发下载并保存到本地缓存目录
  server.registerTool(
    "download_thin_ct_series",
    {
      title: "下载完整薄层 CT DICOM 序列",
      description:
        "并发下载云影像薄层 CT 序列的全部原始 .dcm 文件到服务端本地缓存目录（已缓存文件自动跳过），并返回本地目录路径、总层数、体积（MB）与首尾层面 Z 轴范围。",
      inputSchema: z.object({
        studyKeyOrUrl: z
          .string()
          .min(4)
          .describe("inspect_cloud_dicom 返回的 studyKey，或直接传入云影像链接"),
        seriesNumber: z.string().optional().describe("可选序列号，留空则默认下载推荐薄层 CT 序列"),
      }),
    },
    async ({ studyKeyOrUrl, seriesNumber }) => {
      const study = await getStudyByKeyOrUrl(studyKeyOrUrl);
      const series = pickSeries(study, seriesNumber);

      const dl = await downloadFullSeries(study, series, 10);
      const first = await getDecodedSlice(study, series, 1);
      const last = await getDecodedSlice(study, series, series.sliceCount);

      const sizeMb = (dl.totalBytes / (1024 * 1024)).toFixed(2);
      const zRange =
        first.decoded.sliceLocation !== undefined && last.decoded.sliceLocation !== undefined
          ? `${first.decoded.sliceLocation.toFixed(1)} mm ~ ${last.decoded.sliceLocation.toFixed(1)} mm`
          : "未知";

      return {
        content: [
          {
            type: "text",
            text: [
              `薄层 CT 原始 DICOM 序列下载完成：`,
              `- 检查项目：${study.checkItems}（studyKey: ${study.studyKey}）`,
              `- 序列号：Se ${series.seriesNumber}（层厚 ${series.sliceThickness ?? "未知"} mm）`,
              `- 文件总数：${dl.totalSlices} 个 .dcm（本次新下载 ${dl.downloadedNow} 个，复用本地缓存 ${dl.fromCache} 个）`,
              `- 总体积：${sizeMb} MB`,
              `- Z 轴扫描范围：${zRange}`,
              `- 本地保存路径：${dl.directory}`,
            ].join("\n"),
          },
        ],
        structuredContent: {
          studyKey: study.studyKey,
          seriesNumber: series.seriesNumber,
          sliceThickness: series.sliceThickness,
          totalSlices: dl.totalSlices,
          downloadedNow: dl.downloadedNow,
          fromCache: dl.fromCache,
          totalBytes: dl.totalBytes,
          zRange,
          directory: dl.directory,
        },
      };
    },
  );

  // 5. 仅界面可调用工具：交互式 CT 浏览器拖动滑块或切换窗宽/窗位时实时渲染指定层面
  server.registerTool(
    "app_render_ct_slice",
    {
      title: "界面实时渲染 CT 层面",
      description: "仅供 CT 浏览界面调用，按层面号与窗宽/窗位返回实时渲染图像。",
      inputSchema: z.object({
        studyKey: z.string().min(4),
        seriesNumber: z.string().optional(),
        sliceIndex: z.number().int().min(1),
        windowPreset: WINDOW_PRESET_ENUM.optional(),
        windowWidth: z.number().positive().optional(),
        windowCenter: z.number().optional(),
      }),
      annotations: { readOnlyHint: true },
      _meta: uiToolMeta(["app"]),
    },
    async ({ studyKey, seriesNumber, sliceIndex, windowPreset, windowWidth, windowCenter }) => {
      const study = await getStudyByKeyOrUrl(studyKey);
      const series = pickSeries(study, seriesNumber);
      const active = await buildSlicePayload(
        study,
        series,
        sliceIndex,
        windowPreset ?? "abdomen",
        windowWidth,
        windowCenter,
      );
      const state = buildViewerState(study, active.payload);
      return {
        content: [{ type: "text", text: JSON.stringify(state) }],
        structuredContent: state as unknown as Record<string, unknown>,
      };
    },
  );

  // 6. 仅界面可调用工具：界面重新加载时拉取最近一次解析的检查
  server.registerTool(
    "app_get_latest_study",
    {
      title: "获取最近打开的云影像检查",
      description: "仅供 CT 浏览界面调用，获取当前服务端最近解析的检查状态。",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
      _meta: uiToolMeta(["app"]),
    },
    async () => {
      const latest = getLatestStudy();
      if (!latest) {
        return {
          isError: true,
          content: [{ type: "text", text: "尚未加载任何云影像检查，请在对话中发送云影像链接。" }],
        };
      }
      const series = pickSeries(latest);
      const mid = Math.max(1, Math.round(series.sliceCount / 2));
      const active = await buildSlicePayload(latest, series, mid, "abdomen");
      const state = buildViewerState(latest, active.payload);
      return {
        content: [{ type: "text", text: JSON.stringify(state) }],
        structuredContent: state as unknown as Record<string, unknown>,
      };
    },
  );

  return server;
}
