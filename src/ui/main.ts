import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import type { CtViewerState, WindowPresetName } from "../server/types.js";

const app = new App(
  { name: "CloudDicomCtViewer", version: "2.0.0" },
  {},
  { autoResize: true },
);

let state: CtViewerState | null = null;
let currentPreset: WindowPresetName = "abdomen";
let canCallServerTools = false;
let canSendMessage = false;
let canUpdateContext = false;
let receivedInitialResult = false;
let renderTimer: number | undefined;
let requestSeq = 0;

const studyTitleEl = document.getElementById("study-title") as HTMLHeadingElement;
const studyMetaEl = document.getElementById("study-meta") as HTMLParagraphElement;
const connBadgeEl = document.getElementById("conn-badge") as HTMLSpanElement;
const seriesSelectEl = document.getElementById("series-select") as HTMLSelectElement;
const btnAskGemini = document.getElementById("btn-ask-gemini") as HTMLButtonElement;
const btnAttachCtx = document.getElementById("btn-attach-ctx") as HTMLButtonElement;
const viewportEl = document.getElementById("viewport") as HTMLElement;
const ctImageEl = document.getElementById("ct-image") as HTMLImageElement;
const placeholderEl = document.getElementById("empty-placeholder") as HTMLDivElement;
const hudTrEl = document.getElementById("hud-tr") as HTMLDivElement;
const hudBlEl = document.getElementById("hud-bl") as HTMLDivElement;
const hudBrEl = document.getElementById("hud-br") as HTMLDivElement;
const sliceSliderEl = document.getElementById("slice-slider") as HTMLInputElement;
const sliceCounterEl = document.getElementById("slice-counter") as HTMLSpanElement;
const statusMsgEl = document.getElementById("status-msg") as HTMLSpanElement;
const btnPrev10 = document.getElementById("btn-prev10") as HTMLButtonElement;
const btnPrev = document.getElementById("btn-prev") as HTMLButtonElement;
const btnNext = document.getElementById("btn-next") as HTMLButtonElement;
const btnNext10 = document.getElementById("btn-next10") as HTMLButtonElement;
const presetChips = Array.from(document.querySelectorAll<HTMLButtonElement>(".chip"));

function setStatus(text: string): void {
  statusMsgEl.textContent = text;
}

function applyThemeContext(ctx?: McpUiHostContext): void {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

function parseViewerState(result: {
  structuredContent?: unknown;
  content?: Array<{ type: string; text?: string }>;
}): CtViewerState | null {
  if (
    result.structuredContent &&
    typeof result.structuredContent === "object" &&
    "studyKey" in result.structuredContent &&
    "activeSlice" in result.structuredContent
  ) {
    return result.structuredContent as CtViewerState;
  }
  const textBlock = result.content?.find((c) => c.type === "text" && c.text);
  if (textBlock?.text) {
    try {
      const parsed = JSON.parse(textBlock.text);
      if (parsed && parsed.studyKey && parsed.activeSlice) {
        return parsed as CtViewerState;
      }
    } catch {
      // 忽略非 JSON 文本
    }
  }
  return null;
}

function syncPresetChips(): void {
  for (const chip of presetChips) {
    chip.classList.toggle("active", chip.dataset.preset === currentPreset);
  }
}

function renderState(next: CtViewerState): void {
  state = next;
  const s = next.activeSlice;

  studyTitleEl.textContent = next.checkItems || "云影像薄层 CT";
  studyMetaEl.textContent = `${next.modality} · 检查时间 ${next.studyDate || "未知"} · 性别 ${next.patientSex} · 年龄 ${next.patientAge}`;

  // 更新序列下拉框
  seriesSelectEl.replaceChildren();
  for (const ser of next.series) {
    const opt = document.createElement("option");
    opt.value = ser.seriesNumber;
    const thick = ser.sliceThickness ? `${ser.sliceThickness.toFixed(2)}mm` : "未知层厚";
    opt.textContent = `Se ${ser.seriesNumber} · ${ser.sliceCount}层 · ${thick}${ser.isThinCandidate ? " (薄层)" : ""}`;
    if (ser.seriesNumber === s.seriesNumber) opt.selected = true;
    seriesSelectEl.append(opt);
  }

  ctImageEl.src = s.imageDataUrl;
  ctImageEl.classList.remove("hidden");
  placeholderEl.classList.add("hidden");

  const zText = s.sliceLocation !== null ? `${s.sliceLocation.toFixed(1)} mm` : "N/A";
  const tText = s.sliceThickness !== null ? `${s.sliceThickness.toFixed(2)} mm` : "N/A";
  hudTrEl.textContent = `Se ${s.seriesNumber}  ${s.cols}×${s.rows}`;
  hudBlEl.textContent = `Im ${s.sliceIndex}/${s.totalSlices}  Z:${zText}  Thk:${tText}`;
  hudBrEl.textContent = `${s.windowLabel}  W:${Math.round(s.ww)} L:${Math.round(s.wl)}  HU[${s.minHu},${s.maxHu}]`;

  sliceSliderEl.min = "1";
  sliceSliderEl.max = String(s.totalSlices);
  sliceSliderEl.value = String(s.sliceIndex);
  sliceCounterEl.textContent = `Im: ${s.sliceIndex}/${s.totalSlices}`;
}

async function requestSlice(
  seriesNumber: string,
  sliceIndex: number,
  preset: WindowPresetName,
): Promise<void> {
  if (!state || !canCallServerTools) return;
  const clamped = Math.max(1, Math.min(state.activeSlice.totalSlices, sliceIndex));
  const mySeq = ++requestSeq;
  setStatus(`正在渲染 Se ${seriesNumber} 第 ${clamped} 层 (${preset})...`);

  try {
    const res = await app.callServerTool({
      name: "app_render_ct_slice",
      arguments: {
        studyKey: state.studyKey,
        seriesNumber,
        sliceIndex: clamped,
        windowPreset: preset,
      },
    });
    if (mySeq !== requestSeq) return;
    if (res.isError) {
      setStatus("渲染层面失败");
      return;
    }
    const next = parseViewerState(res);
    if (next) {
      renderState(next);
      setStatus(`已渲染 Se ${next.activeSlice.seriesNumber} 第 ${next.activeSlice.sliceIndex} 层`);
    }
  } catch (err) {
    if (mySeq !== requestSeq) return;
    setStatus(`渲染失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

function scheduleSliceRequest(sliceIndex: number): void {
  if (!state) return;
  const seriesNum = state.activeSlice.seriesNumber;
  sliceSliderEl.value = String(
    Math.max(1, Math.min(state.activeSlice.totalSlices, sliceIndex)),
  );
  sliceCounterEl.textContent = `Im: ${sliceSliderEl.value}/${state.activeSlice.totalSlices}`;
  window.clearTimeout(renderTimer);
  renderTimer = window.setTimeout(() => {
    void requestSlice(seriesNum, Number(sliceSliderEl.value), currentPreset);
  }, 120);
}

sliceSliderEl.addEventListener("input", () => {
  scheduleSliceRequest(Number(sliceSliderEl.value));
});

btnPrev10.addEventListener("click", () => {
  if (!state) return;
  scheduleSliceRequest(Number(sliceSliderEl.value) - 10);
});
btnPrev.addEventListener("click", () => {
  if (!state) return;
  scheduleSliceRequest(Number(sliceSliderEl.value) - 1);
});
btnNext.addEventListener("click", () => {
  if (!state) return;
  scheduleSliceRequest(Number(sliceSliderEl.value) + 1);
});
btnNext10.addEventListener("click", () => {
  if (!state) return;
  scheduleSliceRequest(Number(sliceSliderEl.value) + 10);
});

viewportEl.addEventListener(
  "wheel",
  (e) => {
    if (!state || !canCallServerTools) return;
    e.preventDefault();
    const delta = e.deltaY > 0 ? 1 : -1;
    scheduleSliceRequest(Number(sliceSliderEl.value) + delta);
  },
  { passive: false },
);

seriesSelectEl.addEventListener("change", () => {
  if (!state) return;
  const nextSeries = seriesSelectEl.value;
  const info = state.series.find((s) => s.seriesNumber === nextSeries);
  const mid = info ? Math.max(1, Math.round(info.sliceCount / 2)) : 1;
  void requestSlice(nextSeries, mid, currentPreset);
});

for (const chip of presetChips) {
  chip.addEventListener("click", () => {
    currentPreset = (chip.dataset.preset ?? "abdomen") as WindowPresetName;
    syncPresetChips();
    if (state) {
      void requestSlice(state.activeSlice.seriesNumber, state.activeSlice.sliceIndex, currentPreset);
    }
  });
}

btnAskGemini.addEventListener("click", async () => {
  if (!canSendMessage || !state) return;
  const s = state.activeSlice;
  const start = Math.max(1, s.sliceIndex - 4);
  const end = Math.min(s.totalSlices, s.sliceIndex + 4);
  try {
    const res = await app.sendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text: `请调用 get_ct_slices 查看 studyKey="${state.studyKey}" 序列 Se ${s.seriesNumber} 第 ${start} 到 ${end} 层（重点观察当前第 ${s.sliceIndex} 层，Z=${s.sliceLocation ?? "未知"}mm，窗宽/窗位 ${currentPreset}），并给出详细影像观察。`,
        },
      ],
    });
    setStatus(res.isError ? "宿主拒绝发送消息" : "已通知 Gemini 细看当前层面");
  } catch (err) {
    setStatus(`发送失败：${err instanceof Error ? err.message : String(err)}`);
  }
});

btnAttachCtx.addEventListener("click", async () => {
  if (!canUpdateContext || !state) return;
  const s = state.activeSlice;
  try {
    await app.updateModelContext({
      content: [
        {
          type: "text",
          text: `用户当前正在查看云影像（studyKey: ${state.studyKey}，${state.checkItems}）序列 Se ${s.seriesNumber} 第 ${s.sliceIndex}/${s.totalSlices} 层（Z=${s.sliceLocation ?? "未知"}mm，窗宽/窗位：${s.windowLabel} W:${s.ww}/L:${s.wl}）。`,
        },
      ],
    });
    setStatus(`已将第 ${s.sliceIndex} 层信息附加到下一条对话上下文`);
  } catch (err) {
    setStatus(`附加上下文失败：${err instanceof Error ? err.message : String(err)}`);
  }
});

// connect 前注册事件监听
app.addEventListener("toolinput", () => {
  setStatus("正在从云影像拉取薄层 CT 切片...");
});

app.addEventListener("toolresult", (result) => {
  receivedInitialResult = true;
  if (result.isError) {
    setStatus("云影像工具返回错误");
    return;
  }
  const next = parseViewerState(result);
  if (next) {
    renderState(next);
    setStatus("已加载云影像薄层 CT");
  }
});

app.addEventListener("hostcontextchanged", (ctx) => {
  applyThemeContext(ctx);
});

async function bootstrap(): Promise<void> {
  if (window.parent === window) {
    connBadgeEl.textContent = "独立预览";
    connBadgeEl.className = "badge badge-warning";
    setStatus("请在 Gemini 或 MCP App 宿主中调用 inspect_cloud_dicom 打开实时 CT 浏览器。");
    return;
  }

  try {
    await app.connect();
    applyThemeContext(app.getHostContext());

    const caps = app.getHostCapabilities();
    canCallServerTools = Boolean(caps?.serverTools);
    canSendMessage = Boolean(caps?.message);
    canUpdateContext = Boolean(caps?.updateModelContext);

    connBadgeEl.textContent = "已连接远程 DICOM MCP";
    connBadgeEl.className = "badge badge-success";

    if (canSendMessage) btnAskGemini.classList.remove("hidden");
    if (canUpdateContext) btnAttachCtx.classList.remove("hidden");
    setStatus("已建立 MCP App 连接");

    window.setTimeout(async () => {
      if (!receivedInitialResult && canCallServerTools) {
        const res = await app.callServerTool({
          name: "app_get_latest_study",
          arguments: {},
        });
        if (!res.isError) {
          const next = parseViewerState(res);
          if (next) renderState(next);
        }
      }
    }, 300);
  } catch (err) {
    connBadgeEl.textContent = "连接失败";
    connBadgeEl.className = "badge badge-danger";
    setStatus(`握手失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

void bootstrap();
