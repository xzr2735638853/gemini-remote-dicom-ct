import { createExpressApp } from "./app.js";

const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "0.0.0.0";

const app = createExpressApp();

const httpServer = app.listen(PORT, HOST, () => {
  console.log(`[MCP DICOM Server] 已启动：http://${HOST}:${PORT}`);
  console.log(`[MCP DICOM Server] Streamable HTTP 端点：http://localhost:${PORT}/mcp`);
  console.log(`[MCP DICOM Server] 健康检查端点：http://localhost:${PORT}/health`);
});

function shutdown(signal: string): void {
  console.log(`[MCP DICOM Server] 收到 ${signal}，正在优雅关闭...`);
  httpServer.close(() => {
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
