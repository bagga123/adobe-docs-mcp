import fs from "node:fs/promises";
import { mediaTypeFor } from "./files.js";

export type FetchLike = typeof fetch;

export interface PdfServicesOptions {
  clientId: string;
  clientSecret: string;
  baseUrl: string;
  fetchImpl?: FetchLike;
  /** Delay between status polls, in ms. */
  pollIntervalMs?: number;
  /** Give up after this long, in ms. */
  timeoutMs?: number;
}

export interface JobResult {
  /** Every pre-signed download URI found in the finished job, keyed by where it was found. */
  downloads: { key: string; uri: string }[];
  raw: unknown;
}

/**
 * Minimal client for the Adobe PDF Services REST API:
 * token -> upload asset -> submit operation -> poll -> download.
 */
export class PdfServicesClient {
  private token?: { value: string; expiresAt: number };
  private readonly fetch: FetchLike;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;

  constructor(private readonly opts: PdfServicesOptions) {
    this.fetch = opts.fetchImpl ?? fetch;
    this.pollIntervalMs = opts.pollIntervalMs ?? 2000;
    this.timeoutMs = opts.timeoutMs ?? 5 * 60 * 1000;
  }

  private async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt) return this.token.value;
    const res = await this.fetch(`${this.opts.baseUrl}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: this.opts.clientId, client_secret: this.opts.clientSecret }),
    });
    await ensureOk(res, "getting a PDF Services access token");
    const body = (await res.json()) as { access_token: string; expires_in?: number };
    // Refresh a minute early.
    this.token = { value: body.access_token, expiresAt: Date.now() + ((body.expires_in ?? 3600) - 60) * 1000 };
    return body.access_token;
  }

  private async headers(json = true): Promise<Record<string, string>> {
    const h: Record<string, string> = {
      Authorization: `Bearer ${await this.accessToken()}`,
      "X-API-Key": this.opts.clientId,
    };
    if (json) h["Content-Type"] = "application/json";
    return h;
  }

  /** Upload a local file and return its assetID. */
  async uploadAsset(filePath: string): Promise<string> {
    const mediaType = mediaTypeFor(filePath);
    const res = await this.fetch(`${this.opts.baseUrl}/assets`, {
      method: "POST",
      headers: await this.headers(),
      body: JSON.stringify({ mediaType }),
    });
    await ensureOk(res, "creating an upload URI");
    const { uploadUri, assetID } = (await res.json()) as { uploadUri: string; assetID: string };
    const data = await fs.readFile(filePath);
    const put = await this.fetch(uploadUri, { method: "PUT", headers: { "Content-Type": mediaType }, body: data });
    await ensureOk(put, "uploading the file");
    return assetID;
  }

  /** Submit an operation (e.g. "compresspdf") and wait for it to finish. */
  async runOperation(operation: string, body: Record<string, unknown>): Promise<JobResult> {
    const res = await this.fetch(`${this.opts.baseUrl}/operation/${operation}`, {
      method: "POST",
      headers: await this.headers(),
      body: JSON.stringify(body),
    });
    await ensureOk(res, `submitting ${operation}`);
    const location = res.headers.get("location");
    if (!location) throw new Error(`PDF Services did not return a job location for ${operation}.`);
    return this.poll(location, operation);
  }

  private async poll(location: string, operation: string): Promise<JobResult> {
    const deadline = Date.now() + this.timeoutMs;
    for (;;) {
      const res = await this.fetch(location, { headers: await this.headers(false) });
      await ensureOk(res, `checking ${operation} status`);
      const body = (await res.json()) as { status?: string; error?: { message?: string } };
      if (body.status === "done") return { downloads: findDownloadUris(body), raw: body };
      if (body.status === "failed") {
        throw new Error(`${operation} failed: ${body.error?.message ?? JSON.stringify(body)}`);
      }
      if (Date.now() > deadline) throw new Error(`${operation} timed out after ${this.timeoutMs / 1000}s.`);
      await sleep(this.pollIntervalMs);
    }
  }

  async download(uri: string): Promise<Uint8Array> {
    // Pre-signed storage URL: no Adobe auth headers.
    const res = await this.fetch(uri);
    await ensureOk(res, "downloading the result");
    return new Uint8Array(await res.arrayBuffer());
  }
}

/** Collect every downloadUri in a finished job (asset, content, resource, ...). */
export function findDownloadUris(body: unknown, prefix = ""): { key: string; uri: string }[] {
  if (!body || typeof body !== "object") return [];
  const out: { key: string; uri: string }[] = [];
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if ((k === "downloadUri" || k === "dowloadUri") && typeof v === "string") out.push({ key: prefix || "asset", uri: v });
    else if (v && typeof v === "object") out.push(...findDownloadUris(v, k));
  }
  return out;
}

export async function ensureOk(res: Response, what: string): Promise<void> {
  if (res.ok) return;
  let detail = "";
  try {
    detail = (await res.text()).slice(0, 500);
  } catch {
    /* ignore */
  }
  throw new Error(`Error ${what}: HTTP ${res.status}${detail ? ` - ${detail}` : ""}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
