import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  RESOURCE_MIME_TYPE,
  RESOURCE_URI_META_KEY,
} from "@modelcontextprotocol/ext-apps/server";

const BASE_URL = process.env.MCP_BASE_URL ?? "http://127.0.0.1:3000";
const MCP_URL = new URL("/mcp", BASE_URL);
const TEST_CLOUD_URL =
  process.env.TEST_DICOM_URL ??
  "[https://m.yzhcloud.com/dicom_2020/?org_id=715&f=dz&ak=xaV3D87V0RJkfGU34GtJquwgLgJOi2kGliZjr6xy9imtWIJkkg1x8kCYCMbIRPUdJ2dfTfDuwTXmiBhPmJrgM2yYDO7boI06djOEJsmrzDI=]";

async function main(): Promise<void> {
  console.log(`[Verify] 目标 MCP 服务：${BASE_URL}`);

  // 1. 健康检查
  const healthRes = await fetch(new URL("/health", BASE_URL));
  assert.equal(healthRes.status, 200, "健康检查必须返回 HTTP 200");
  const healthJson = (await healthRes.json()) as Record<string, unknown>;
  assert.equal(healthJson.status, "ok");
  console.log("[Verify] 1/6 健康检查通过:", JSON.stringify(healthJson));

  // 2. Streamable HTTP 连接握手
  const client = new Client({ name: "dicom-mcp-verifier", version: "2.0.0" });
  const transport = new StreamableHTTPClientTransport(MCP_URL);
  await client.connect(transport);
  console.log("[Verify] 2/6 Streamable HTTP initialize 握手成功");

  try {
    // 3. 验证工具清单与 UI 元数据
    const toolsResult = await client.listTools();
    const names = toolsResult.tools.map((t) => t.name);
    console.log("[Verify] 3/6 已发现工具:", names.join(", "));
    assert.ok(names.includes("inspect_cloud_dicom"), "缺少 inspect_cloud_dicom");
    assert.ok(names.includes("get_ct_slices"), "缺少 get_ct_slices");
    assert.ok(names.includes("download_thin_ct_series"), "缺少 download_thin_ct_series");
    assert.ok(names.includes("app_render_ct_slice"), "缺少 app_render_ct_slice");

    const inspectTool = toolsResult.tools.find((t) => t.name === "inspect_cloud_dicom")!;
    const meta = inspectTool._meta as Record<string, unknown> | undefined;
    assert.equal(
      (meta?.ui as Record<string, unknown> | undefined)?.resourceUri,
      "ui://ct-viewer/app.html",
    );
    assert.equal(meta?.[RESOURCE_URI_META_KEY], "ui://ct-viewer/app.html");

    // 4. 验证 UI 资源（单文件 HTML）
    const resources = await client.listResources();
    const uiRes = resources.resources.find((r) => r.uri === "ui://ct-viewer/app.html");
    assert.ok(uiRes, "缺少 ui://ct-viewer/app.html 资源");
    assert.equal(uiRes.mimeType, RESOURCE_MIME_TYPE);

    const readRes = await client.readResource({ uri: "ui://ct-viewer/app.html" });
    const first = readRes.contents[0];
    assert.ok(first && "text" in first && first.text.includes("云影像薄层 CT 浏览器"));
    console.log(
      `[Verify] 4/6 CT 交互界面单文件 HTML 读取成功（${Buffer.byteLength(first.text, "utf-8")} bytes）`,
    );

    // 5. 端到端测试真实云影像链接解析 + 3x3 总览图返回
    const inspectCall = await client.callTool({
      name: "inspect_cloud_dicom",
      arguments: {
        url: TEST_CLOUD_URL,
        windowPreset: "abdomen",
      },
    });
    assert.ok(!inspectCall.isError, "inspect_cloud_dicom 返回错误");
    const contentArr = inspectCall.content as Array<{
      type: string;
      text?: string;
      data?: string;
      mimeType?: string;
    }>;
    const textBlock = contentArr.find((c) => c.type === "text");
    const imgBlock = contentArr.find((c) => c.type === "image");
    assert.ok(textBlock?.text?.includes("Se 33733"), "未能自动识别薄层序列 Se 33733");
    assert.ok(imgBlock?.data && imgBlock.data.length > 10_000, "未返回 3x3 概览图 base64");
    const viewerState = inspectCall.structuredContent as {
      studyKey: string;
      recommendedThinSeriesNumber: string;
      activeSlice: { imageDataUrl: string; totalSlices: number };
    };
    assert.equal(viewerState.recommendedThinSeriesNumber, "33733");
    assert.equal(viewerState.activeSlice.totalSlices, 301);
    console.log(
      `[Verify] 5/6 inspect_cloud_dicom 真实链接验证通过（studyKey=${viewerState.studyKey}, 薄层 Se 33733 共 ${viewerState.activeSlice.totalSlices} 层, 3x3总览图 base64=${imgBlock.data.length} chars）`,
    );

    // 6. 测试 get_ct_slices 高清单层切片 + app_render_ct_slice 实时调窗
    const slicesCall = await client.callTool({
      name: "get_ct_slices",
      arguments: {
        studyKeyOrUrl: viewerState.studyKey,
        sliceNumbers: [100, 150],
        windowPreset: "urinary",
        mode: "individual",
      },
    });
    assert.ok(!slicesCall.isError, "get_ct_slices 返回错误");
    const sliceImgs = (slicesCall.content as Array<{ type: string; data?: string }>).filter(
      (c) => c.type === "image",
    );
    assert.equal(sliceImgs.length, 2, "应返回 2 张独立高清 CT 切片");

    const appRender = await client.callTool({
      name: "app_render_ct_slice",
      arguments: {
        studyKey: viewerState.studyKey,
        seriesNumber: "33733",
        sliceIndex: 180,
        windowPreset: "bone",
      },
    });
    assert.ok(!appRender.isError, "app_render_ct_slice 返回错误");
    const appState = appRender.structuredContent as {
      activeSlice: { sliceIndex: number; ww: number; wl: number; imageDataUrl: string };
    };
    assert.equal(appState.activeSlice.sliceIndex, 180);
    assert.equal(appState.activeSlice.ww, 1500);
    assert.ok(appState.activeSlice.imageDataUrl.startsWith("data:image/jpeg;base64,"));
    console.log(
      `[Verify] 6/6 get_ct_slices (2张高清泌尿窗单层) 与 app_render_ct_slice (骨窗第180层) 验证全部通过！`,
    );

    console.log("\n✅ 全部 6 项云影像薄层 CT 远程 MCP App 端到端验证通过！");
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error("❌ 验证失败:", err);
  process.exit(1);
});
