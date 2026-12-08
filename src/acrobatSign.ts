import fs from "node:fs/promises";
import path from "node:path";
import { ensureOk, type FetchLike } from "./pdfServices.js";

export interface AcrobatSignOptions {
  accessToken: string;
  apiAccessPoint?: string;
  fetchImpl?: FetchLike;
}

export interface SendForSignatureInput {
  filePath: string;
  name: string;
  signers: string[];
  message?: string;
  /** Sign in the order given (true) or all at once (false). */
  sequential: boolean;
}

/** Minimal client for the Acrobat Sign REST API v6. */
export class AcrobatSignClient {
  private apiBase?: string;
  private readonly fetch: FetchLike;

  constructor(private readonly opts: AcrobatSignOptions) {
    this.fetch = opts.fetchImpl ?? fetch;
    if (opts.apiAccessPoint) this.apiBase = joinApi(opts.apiAccessPoint);
  }

  /** Accounts live on regional shards, so discover the right one once. */
  private async base(): Promise<string> {
    if (this.apiBase) return this.apiBase;
    const res = await this.fetch("https://api.adobesign.com/api/rest/v6/baseUris", { headers: this.auth() });
    await ensureOk(res, "discovering the Acrobat Sign API endpoint");
    const { apiAccessPoint } = (await res.json()) as { apiAccessPoint: string };
    this.apiBase = joinApi(apiAccessPoint);
    return this.apiBase;
  }

  private auth(): Record<string, string> {
    return { Authorization: `Bearer ${this.opts.accessToken}` };
  }

  private async json<T>(method: string, route: string, body?: unknown, what = route): Promise<T> {
    const res = await this.fetch(`${await this.base()}${route}`, {
      method,
      headers: { ...this.auth(), ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    await ensureOk(res, what);
    const text = await res.text();
    return (text ? JSON.parse(text) : {}) as T;
  }

  async uploadTransientDocument(filePath: string): Promise<string> {
    const data = await fs.readFile(filePath);
    const form = new FormData();
    form.append("File-Name", path.basename(filePath));
    form.append("File", new Blob([data], { type: "application/pdf" }), path.basename(filePath));
    const res = await this.fetch(`${await this.base()}/transientDocuments`, {
      method: "POST",
      headers: this.auth(),
      body: form,
    });
    await ensureOk(res, "uploading the document to Acrobat Sign");
    const { transientDocumentId } = (await res.json()) as { transientDocumentId: string };
    return transientDocumentId;
  }

  async sendForSignature(input: SendForSignatureInput): Promise<{ id: string }> {
    const transientDocumentId = await this.uploadTransientDocument(input.filePath);
    const participantSetsInfo = input.sequential
      ? input.signers.map((email, i) => ({ memberInfos: [{ email }], order: i + 1, role: "SIGNER" }))
      : input.signers.map((email) => ({ memberInfos: [{ email }], order: 1, role: "SIGNER" }));
    return this.json<{ id: string }>(
      "POST",
      "/agreements",
      {
        fileInfos: [{ transientDocumentId }],
        name: input.name,
        participantSetsInfo,
        signatureType: "ESIGN",
        state: "IN_PROCESS",
        ...(input.message ? { message: input.message } : {}),
      },
      "creating the agreement",
    );
  }

  getAgreement(id: string) {
    return this.json<Record<string, unknown>>("GET", `/agreements/${encodeURIComponent(id)}`, undefined, "reading the agreement");
  }

  listAgreements(pageSize: number) {
    return this.json<{ userAgreementList?: Record<string, unknown>[] }>(
      "GET",
      `/agreements?pageSize=${pageSize}`,
      undefined,
      "listing agreements",
    );
  }

  async cancelAgreement(id: string, comment: string, notifyOthers: boolean): Promise<void> {
    await this.json(
      "PUT",
      `/agreements/${encodeURIComponent(id)}/state`,
      { state: "CANCELLED", agreementCancellationInfo: { comment, notifyOthers } },
      "cancelling the agreement",
    );
  }

  async downloadCombinedDocument(id: string): Promise<Uint8Array> {
    const res = await this.fetch(`${await this.base()}/agreements/${encodeURIComponent(id)}/combinedDocument`, {
      headers: this.auth(),
    });
    await ensureOk(res, "downloading the signed document");
    return new Uint8Array(await res.arrayBuffer());
  }
}

function joinApi(accessPoint: string): string {
  return `${accessPoint.replace(/\/+$/, "")}/api/rest/v6`;
}
