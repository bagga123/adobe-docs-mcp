import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/server.js";
import { findDownloadUris } from "../dist/pdfServices.js";

const PDF_BASE = "https://pdf-services.adobe.io";
const SIGN_BASE = "https://api.eu1.adobesign.com";

/** A fake fetch that records calls and answers like the Adobe APIs. */
function fakeAdobe({ jobStatuses = ["in progress", "done"] } = {}) {
  const calls = [];
  let polls = 0;
  const json = (body, init = {}) => new Response(JSON.stringify(body), { status: 200, ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
  const fetchImpl = async (url, init = {}) => {
    url = String(url);
    calls.push({ url, method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body });
    if (url === `${PDF_BASE}/token`) return json({ access_token: "tok", expires_in: 86399 });
    if (url === `${PDF_BASE}/assets`) return json({ uploadUri: "https://storage.example/upload/1", assetID: `urn:aaid:AS:UE1:${calls.length}` });
    if (url.startsWith("https://storage.example/upload/")) return new Response(null, { status: 200 });
    if (url.startsWith(`${PDF_BASE}/operation/`) && !url.endsWith("/status"))
      return new Response(null, { status: 201, headers: { location: `${url}/job-1/status` } });
    if (url.endsWith("/status")) {
      const status = jobStatuses[Math.min(polls++, jobStatuses.length - 1)];
      if (status === "failed") return json({ status, error: { message: "Bad file" } });
      if (url.includes("extractpdf"))
        return json({ status, content: { downloadUri: "https://storage.example/dl/content" }, resource: { downloadUri: "https://storage.example/dl/resource" } });
      return json({ status, asset: { assetID: "out", downloadUri: "https://storage.example/dl/out" } });
    }
    if (url === "https://storage.example/dl/content")
      return json({ elements: [{ Path: "//Document/H1", Text: "Invoice " }, { Path: "//Document/P", Text: "Total £100" }, { Path: "//Document/Table" }] });
    if (url.startsWith("https://storage.example/dl/")) return new Response(new Uint8Array([37, 80, 68, 70]), { status: 200 });
    // Acrobat Sign
    if (url === `${SIGN_BASE}/api/rest/v6/transientDocuments`) return json({ transientDocumentId: "td-1" });
    if (url === `${SIGN_BASE}/api/rest/v6/agreements` && init.method === "POST") return json({ id: "ag-1" });
    if (url === `${SIGN_BASE}/api/rest/v6/agreements/ag-1`) return json({ id: "ag-1", name: "NDA", status: "OUT_FOR_SIGNATURE", secret: "x" });
    if (url.startsWith(`${SIGN_BASE}/api/rest/v6/agreements?`)) return json({ userAgreementList: [{ id: "ag-1", status: "SIGNED", name: "NDA" }] });
    if (url === `${SIGN_BASE}/api/rest/v6/agreements/ag-1/state`) return new Response(null, { status: 204 });
    if (url === `${SIGN_BASE}/api/rest/v6/agreements/ag-1/combinedDocument`) return new Response(new Uint8Array([37, 80, 68, 70]), { status: 200 });
    return new Response(`unexpected ${url}`, { status: 404 });
  };
  return { fetchImpl, calls };
}

async function setup(opts) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "adobe-mcp-"));
  const inDir = path.join(dir, "in");
  const outDir = path.join(dir, "out");
  await fs.mkdir(inDir);
  await fs.writeFile(path.join(inDir, "report.pdf"), "%PDF-1.7 test");
  await fs.writeFile(path.join(inDir, "notes.docx"), "docx");
  await fs.writeFile(path.join(dir, "secret.pdf"), "%PDF outside");
  const fake = fakeAdobe(opts);
  const server = createServer({
    config: {
      pdfServices: { clientId: "cid", clientSecret: "secret", baseUrl: PDF_BASE },
      acrobatSign: { accessToken: "sign-token", apiAccessPoint: `${SIGN_BASE}/` },
      allowedDirs: [inDir],
      outputDir: outDir,
    },
    fetchImpl: fake.fetchImpl,
    pollIntervalMs: 1,
  });
  const client = new Client({ name: "test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name, args) => {
    const res = await client.callTool({ name, arguments: args });
    return { text: res.content.map((c) => c.text).join("\n"), isError: !!res.isError };
  };
  return { dir, inDir, outDir, client, call, calls: fake.calls };
}

test("lists all eleven tools with annotations", async () => {
  const { client } = await setup();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    "pdf_combine", "pdf_compress", "pdf_create", "pdf_export", "pdf_extract", "pdf_ocr",
    "sign_cancel_agreement", "sign_download_signed", "sign_get_agreement", "sign_list_agreements", "sign_send_for_signature",
  ]);
  const cancel = tools.find((t) => t.name === "sign_cancel_agreement");
  assert.equal(cancel.annotations.destructiveHint, true);
});

test("compress: token, upload, submit, poll until done, download, save", async () => {
  const { call, inDir, outDir, calls } = await setup();
  const res = await call("pdf_compress", { file_path: path.join(inDir, "report.pdf"), level: "HIGH" });
  assert.equal(res.isError, false, res.text);
  const saved = path.join(outDir, "report (compressed).pdf");
  assert.match(res.text, /report \(compressed\)\.pdf/);
  assert.deepEqual([...(await fs.readFile(saved))], [37, 80, 68, 70]);
  const submit = calls.find((c) => c.url.endsWith("/operation/compresspdf"));
  assert.deepEqual(JSON.parse(submit.body).compressionLevel, "HIGH");
  assert.equal(submit.headers["X-API-Key"], "cid");
  assert.equal(submit.headers.Authorization, "Bearer tok");
  assert.equal(calls.filter((c) => c.url.endsWith("/status")).length, 2, "polled twice");
  assert.equal(calls.filter((c) => c.url.endsWith("/token")).length, 1, "token cached");
});

test("does not overwrite an existing output file", async () => {
  const { call, inDir, outDir } = await setup();
  await call("pdf_compress", { file_path: path.join(inDir, "report.pdf") });
  const res = await call("pdf_compress", { file_path: path.join(inDir, "report.pdf") });
  assert.match(res.text, /report \(compressed\) \(1\)\.pdf/);
  assert.equal((await fs.readdir(outDir)).length, 2);
});

test("refuses files outside the allowed directories", async () => {
  const { call, dir, calls } = await setup();
  const res = await call("pdf_compress", { file_path: path.join(dir, "secret.pdf") });
  assert.equal(res.isError, true);
  assert.match(res.text, /outside ADOBE_MCP_ALLOWED_DIRS/);
  assert.equal(calls.length, 0, "nothing sent to Adobe");
});

test("refuses path traversal out of the allowed directory", async () => {
  const { call, inDir } = await setup();
  const res = await call("pdf_create", { file_path: path.join(inDir, "..", "secret.pdf") });
  assert.equal(res.isError, true);
});

test("export sends the target format and names the output", async () => {
  const { call, inDir, calls } = await setup();
  const res = await call("pdf_export", { file_path: path.join(inDir, "report.pdf"), target_format: "docx" });
  assert.match(res.text, /report\.docx/);
  assert.equal(JSON.parse(calls.find((c) => c.url.endsWith("/operation/exportpdf")).body).targetFormat, "docx");
});

test("create uploads with the right media type", async () => {
  const { call, inDir, calls } = await setup();
  await call("pdf_create", { file_path: path.join(inDir, "notes.docx") });
  const assets = calls.find((c) => c.url.endsWith("/assets"));
  assert.match(JSON.parse(assets.body).mediaType, /wordprocessingml/);
});

test("combine uploads every file in order", async () => {
  const { call, inDir, calls } = await setup();
  await fs.writeFile(path.join(inDir, "b.pdf"), "%PDF b");
  const res = await call("pdf_combine", { file_paths: [path.join(inDir, "report.pdf"), path.join(inDir, "b.pdf")], output_name: "pack" });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /pack\.pdf/);
  const body = JSON.parse(calls.find((c) => c.url.endsWith("/operation/combinepdf")).body);
  assert.equal(body.assets.length, 2);
});

test("extract returns text, counts tables and saves JSON", async () => {
  const { call, inDir } = await setup();
  const res = await call("pdf_extract", { file_path: path.join(inDir, "report.pdf") });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /Tables found: 1/);
  assert.match(res.text, /Invoice\nTotal £100/);
});

test("a failed job surfaces Adobe's message", async () => {
  const { call, inDir } = await setup({ jobStatuses: ["failed"] });
  const res = await call("pdf_ocr", { file_path: path.join(inDir, "report.pdf") });
  assert.equal(res.isError, true);
  assert.match(res.text, /ocr failed: Bad file/);
});

test("send for signature refuses without confirmation and sends nothing", async () => {
  const { call, inDir, calls } = await setup();
  const res = await call("sign_send_for_signature", {
    file_path: path.join(inDir, "report.pdf"), agreement_name: "NDA", signer_emails: ["a@example.com"], confirmed: false,
  });
  assert.equal(res.isError, true);
  assert.match(res.text, /Not sent/);
  assert.equal(calls.length, 0);
});

test("send for signature builds sequential participant sets", async () => {
  const { call, inDir, calls } = await setup();
  const res = await call("sign_send_for_signature", {
    file_path: path.join(inDir, "report.pdf"), agreement_name: "NDA",
    signer_emails: ["a@example.com", "b@example.com"], confirmed: true,
  });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /Agreement ID: ag-1/);
  const body = JSON.parse(calls.find((c) => c.url.endsWith("/agreements") && c.method === "POST").body);
  assert.deepEqual(body.participantSetsInfo.map((p) => p.order), [1, 2]);
  assert.equal(body.fileInfos[0].transientDocumentId, "td-1");
  assert.equal(body.state, "IN_PROCESS");
});

test("parallel signing puts every signer at order 1", async () => {
  const { call, inDir, calls } = await setup();
  await call("sign_send_for_signature", {
    file_path: path.join(inDir, "report.pdf"), agreement_name: "NDA",
    signer_emails: ["a@example.com", "b@example.com"], sequential: false, confirmed: true,
  });
  const body = JSON.parse(calls.find((c) => c.url.endsWith("/agreements") && c.method === "POST").body);
  assert.deepEqual(body.participantSetsInfo.map((p) => p.order), [1, 1]);
});

test("get, list, download and cancel agreements", async () => {
  const { call, outDir } = await setup();
  const got = await call("sign_get_agreement", { agreement_id: "ag-1" });
  assert.match(got.text, /OUT_FOR_SIGNATURE/);
  assert.doesNotMatch(got.text, /secret/, "only selected fields are returned");
  assert.match((await call("sign_list_agreements", {})).text, /ag-1 \| SIGNED \| NDA/);
  const dl = await call("sign_download_signed", { agreement_id: "ag-1" });
  assert.match(dl.text, /agreement-ag-1\.pdf/);
  assert.ok((await fs.readdir(outDir)).includes("agreement-ag-1.pdf"));
  assert.equal((await call("sign_cancel_agreement", { agreement_id: "ag-1", confirmed: false })).isError, true);
  assert.match((await call("sign_cancel_agreement", { agreement_id: "ag-1", confirmed: true })).text, /Cancelled/);
});

test("unconfigured services give a clear error", async () => {
  const server = createServer({ config: { allowedDirs: [os.tmpdir()], outputDir: os.tmpdir() } });
  const client = new Client({ name: "t", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const res = await client.callTool({ name: "sign_list_agreements", arguments: {} });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /ACROBAT_SIGN_ACCESS_TOKEN/);
});

test("findDownloadUris handles nested results and Adobe's typo", () => {
  assert.deepEqual(findDownloadUris({ asset: { dowloadUri: "u1" }, resource: { downloadUri: "u2" } }), [
    { key: "asset", uri: "u1" },
    { key: "resource", uri: "u2" },
  ]);
});
