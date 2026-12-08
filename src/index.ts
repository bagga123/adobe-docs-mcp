#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createServer } from "./server.js";

const config = loadConfig();
if (!config.pdfServices && !config.acrobatSign) {
  console.error(
    "adobe-docs-mcp: no credentials set. Configure PDF_SERVICES_CLIENT_ID/PDF_SERVICES_CLIENT_SECRET and/or ACROBAT_SIGN_ACCESS_TOKEN.",
  );
}
const server = createServer({ config });
await server.connect(new StdioServerTransport());
