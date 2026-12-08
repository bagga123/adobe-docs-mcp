import path from "node:path";
import os from "node:os";

export interface Config {
  pdfServices?: {
    clientId: string;
    clientSecret: string;
    baseUrl: string;
  };
  acrobatSign?: {
    accessToken: string;
    /** Optional fixed API access point, e.g. https://api.eu1.adobesign.com/ */
    apiAccessPoint?: string;
  };
  /** Directories the server may read input files from. */
  allowedDirs: string[];
  /** Directory where downloaded results are written. */
  outputDir: string;
}

const REGIONS: Record<string, string> = {
  us: "https://pdf-services.adobe.io",
  eu: "https://pdf-services-ew1.adobe.io",
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const outputDir = path.resolve(expandHome(env.ADOBE_MCP_OUTPUT_DIR ?? path.join(os.homedir(), "adobe-mcp-output")));
  const allowedDirs = (env.ADOBE_MCP_ALLOWED_DIRS ?? os.homedir())
    .split(path.delimiter)
    .filter(Boolean)
    .map((d) => path.resolve(expandHome(d)));

  const config: Config = { allowedDirs, outputDir };

  if (env.PDF_SERVICES_CLIENT_ID && env.PDF_SERVICES_CLIENT_SECRET) {
    const region = (env.PDF_SERVICES_REGION ?? "us").toLowerCase();
    const baseUrl = REGIONS[region];
    if (!baseUrl) throw new Error(`PDF_SERVICES_REGION must be "us" or "eu", got "${region}"`);
    config.pdfServices = {
      clientId: env.PDF_SERVICES_CLIENT_ID,
      clientSecret: env.PDF_SERVICES_CLIENT_SECRET,
      baseUrl,
    };
  }

  if (env.ACROBAT_SIGN_ACCESS_TOKEN) {
    config.acrobatSign = {
      accessToken: env.ACROBAT_SIGN_ACCESS_TOKEN,
      apiAccessPoint: env.ACROBAT_SIGN_API_ACCESS_POINT,
    };
  }

  return config;
}

function expandHome(p: string): string {
  return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p;
}
