---
title: Gemini Remote DICOM CT MCP
emoji: 🩻
colorFrom: blue
colorTo: indigo
sdk: docker
app_port: 7860
pinned: false
---

# 云影像薄层 CT 远程 MCP App（适配 Gemini 自定义连接器）

这是一个面向 **Gemini 自定义应用 / 自定义连接器** 的远程 **云影像薄层 CT 下载与影像观察 MCP App**，基于 TypeScript、`@modelcontextprotocol/sdk`、`@modelcontextprotocol/ext-apps` 和纯 JS DICOM 无损解码器构建，支持 **Hugging Face Spaces（Docker 免费版）**、**Google Cloud Run** 与 **本地运行**。

## 暴露给 Gemini 的工具

1. **`inspect_cloud_dicom`**：解析云影像链接（如 `m.yzhcloud.com/dicom_2020/...`），自动识别最薄层 CT 序列（例如 1.25mm / 301 层），返回脱敏检查信息、序列清单以及一张 **3×3 均匀采样薄层总览拼图**（直接作为 `image` 内容块返回给 Gemini 看图），同时打开交互式 CT 切片浏览器。
2. **`get_ct_slices`**：按指定层面号数组或区间 `[startSlice, endSlice]` 拉取任意薄层 CT 切片，支持腹部软组织窗（400/40）、泌尿系结石窗（400/50）、骨窗（1500/400）、肺窗（1500/-600）、肝窗（150/60）及自定义 WW/WL，支持高清逐张单图或拼图返回。
3. **`download_thin_ct_series`**：并发下载全套薄层 CT 原始 `.dcm` 文件到本地缓存目录（自动复用已缓存切片）。

## 仅界面可调用工具（`visibility: ["app"]`）

- `app_render_ct_slice`：供对话内交互式 CT 浏览器拖动滑块、滚轮翻层或切换窗宽/窗位时实时渲染。
- `app_get_latest_study`：界面重新加载时恢复最近一次检查状态。

## Hugging Face Spaces 免费部署（免手机号、免信用卡）

1. 在 `https://huggingface.co/new-space` 创建新 Space：
   - **Space SDK**：选择 **Docker** → **Blank**
   - **Visibility**：选择 **Public**（确保 Gemini 可直接访问 `/mcp`）
2. 将本项目推送到该 Space 仓库，构建完成后你的固定公网 HTTPS 端点即为：
   ```text
   https://<你的HF用户名>-<Space名称>.hf.space/mcp
   ```
3. 在 Gemini **设置 → 自定义连接器** 填入上述 URL，身份验证选 **无（None）** 即可使用。
