import cors from "cors";
import express, { type Express, type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { APP_RESOURCE_URI, createMcpServer } from "./mcp-server.js";

export function createExpressApp(): Express {
  const app = express();

  app.set("trust proxy", true);

  app.use(
    cors({
      origin: "*",
      methods: ["GET", "POST", "DELETE", "OPTIONS"],
      allowedHeaders: [
        "Content-Type",
        "Accept",
        "Authorization",
        "Mcp-Session-Id",
        "Mcp-Protocol-Version",
        "Last-Event-ID",
      ],
      exposedHeaders: ["Mcp-Session-Id", "Mcp-Protocol-Version"],
    }),
  );

  app.use(express.json({ limit: "4mb" }));

  app.get("/", (_req: Request, res: Response) => {
    res.json({
      name: "gemini-remote-dicom-ct",
      description:
        "面向 Gemini 自定义连接器的云影像薄层 CT 下载与影像观察远程 MCP App（Streamable HTTP）",
      status: "running",
      runtime: process.env.VERCEL ? "vercel-serverless" : "node",
      endpoints: {
        mcp: "/mcp",
        health: "/health",
      },
      tools: ["inspect_cloud_dicom", "get_ct_slices", "download_thin_ct_series"],
      uiResource: APP_RESOURCE_URI,
    });
  });

  app.get("/health", (_req: Request, res: Response) => {
    res.status(200).json({
      status: "ok",
      service: "gemini-remote-dicom-ct",
      transport: "streamable-http",
      mode: "stateless",
      runtime: process.env.VERCEL ? "vercel-serverless" : "node",
      uiResource: APP_RESOURCE_URI,
      timestamp: new Date().toISOString(),
    });
  });

  app.post("/mcp", async (req: Request, res: Response) => {
    const mcpServer = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on("close", () => {
      void transport.close();
      void mcpServer.close();
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("[MCP] 处理 /mcp 请求时发生异常:", error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: "Internal server error",
          },
          id: null,
        });
      }
    }
  });

  app.get("/mcp", (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Method not allowed: stateless Streamable HTTP server only accepts POST /mcp.",
      },
      id: null,
    });
  });

  app.delete("/mcp", (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Method not allowed: stateless mode does not maintain server-side sessions.",
      },
      id: null,
    });
  });

  return app;
}
