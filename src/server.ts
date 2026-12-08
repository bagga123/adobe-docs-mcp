import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "./config.js";
import { resolveInputFile, writeOutput } from "./files.js";
import { PdfServicesClient, type FetchLike } from "./pdfServices.js";
import { AcrobatSignClient } from "./acrobatSign.js";

export const VERSION = "0.1.0";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/** Run a tool body and turn thrown errors into readable tool errors. */
async function safely(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

export interface ServerDeps {
  config: Config;
  fetchImpl?: FetchLike;
  pollIntervalMs?: number;
}

export function createServer({ config, fetchImpl, pollIntervalMs }: ServerDeps): McpServer {
  const server = new McpServer({ name: "adobe-docs-mcp", version: VERSION });

  const pdf = config.pdfServices
    ? new PdfServicesClient({ ...config.pdfServices, fetchImpl, pollIntervalMs })
    : undefined;
  const sign = config.acrobatSign ? new AcrobatSignClient({ ...config.acrobatSign, fetchImpl }) : undefined;

  const needPdf = () => {
    if (!pdf) throw new Error("PDF Services is not configured. Set PDF_SERVICES_CLIENT_ID and PDF_SERVICES_CLIENT_SECRET.");
    return pdf;
  };
  const needSign = () => {
    if (!sign) throw new Error("Acrobat Sign is not configured. Set ACROBAT_SIGN_ACCESS_TOKEN.");
    return sign;
  };
  const input = (p: string) => resolveInputFile(p, config.allowedDirs);

  /** Upload, run, download the first result, and save it next to a sensible name. */
  async function runAndSave(operation: string, filePath: string, extra: Record<string, unknown>, outName: string) {
    const client = needPdf();
    const assetID = await client.uploadAsset(await input(filePath));
    const job = await client.runOperation(operation, { assetID, ...extra });
    const first = job.downloads[0];
    if (!first) throw new Error(`${operation} finished but returned no file.`);
    return writeOutput(config.outputDir, outName, await client.download(first.uri));
  }

  const stem = (p: string) => path.basename(p, path.extname(p));

  // ---------- PDF Services ----------

  server.registerTool(
    "pdf_create",
    {
      title: "Create PDF",
      description: "Convert a Word, PowerPoint, Excel, text, RTF or image file into a PDF.",
      inputSchema: { file_path: z.string().describe("Absolute path to the source file.") },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    ({ file_path }) =>
      safely(async () => ok(`Created ${await runAndSave("createpdf", file_path, {}, `${stem(file_path)}.pdf`)}`)),
  );

  server.registerTool(
    "pdf_export",
    {
      title: "Export PDF",
      description: "Convert a PDF into an editable Word, PowerPoint, Excel or RTF file.",
      inputSchema: {
        file_path: z.string().describe("Absolute path to the PDF."),
        target_format: z.enum(["docx", "doc", "pptx", "xlsx", "rtf"]),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    ({ file_path, target_format }) =>
      safely(async () =>
        ok(
          `Exported ${await runAndSave(
            "exportpdf",
            file_path,
            { targetFormat: target_format },
            `${stem(file_path)}.${target_format}`,
          )}`,
        ),
      ),
  );

  server.registerTool(
    "pdf_ocr",
    {
      title: "OCR PDF",
      description: "Make a scanned PDF searchable by running OCR on it.",
      inputSchema: {
        file_path: z.string(),
        language: z.string().default("en-US").describe("OCR language, e.g. en-US, en-GB, fr-FR."),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    ({ file_path, language }) =>
      safely(async () =>
        ok(`OCR complete: ${await runAndSave("ocr", file_path, { ocrLang: language }, `${stem(file_path)} (searchable).pdf`)}`),
      ),
  );

  server.registerTool(
    "pdf_compress",
    {
      title: "Compress PDF",
      description: "Reduce a PDF's file size.",
      inputSchema: {
        file_path: z.string(),
        level: z.enum(["LOW", "MEDIUM", "HIGH"]).default("MEDIUM"),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    ({ file_path, level }) =>
      safely(async () =>
        ok(
          `Compressed: ${await runAndSave(
            "compresspdf",
            file_path,
            { compressionLevel: level },
            `${stem(file_path)} (compressed).pdf`,
          )}`,
        ),
      ),
  );

  server.registerTool(
    "pdf_combine",
    {
      title: "Combine PDFs",
      description: "Merge two or more PDFs into one, in the order given.",
      inputSchema: {
        file_paths: z.array(z.string()).min(2).max(20),
        output_name: z.string().default("combined.pdf"),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    ({ file_paths, output_name }) =>
      safely(async () => {
        const client = needPdf();
        const assets = [];
        for (const p of file_paths) assets.push({ assetID: await client.uploadAsset(await input(p)) });
        const job = await client.runOperation("combinepdf", { assets });
        const first = job.downloads[0];
        if (!first) throw new Error("combinepdf finished but returned no file.");
        const name = output_name.toLowerCase().endsWith(".pdf") ? output_name : `${output_name}.pdf`;
        return ok(`Combined ${file_paths.length} files into ${await writeOutput(config.outputDir, name, await client.download(first.uri))}`);
      }),
  );

  server.registerTool(
    "pdf_extract",
    {
      title: "Extract text and tables",
      description:
        "Extract the text and tables of a PDF as structured data. Returns the document text (truncated to max_chars) and saves the full JSON.",
      inputSchema: {
        file_path: z.string(),
        max_chars: z.number().int().min(500).max(200_000).default(20_000),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ file_path, max_chars }) =>
      safely(async () => {
        const client = needPdf();
        const assetID = await client.uploadAsset(await input(file_path));
        const job = await client.runOperation("extractpdf", { assetID, elementsToExtract: ["text", "tables"] });
        const content = job.downloads.find((d) => d.key === "content") ?? job.downloads[0];
        if (!content) throw new Error("extractpdf finished but returned no content.");
        const bytes = await client.download(content.uri);
        const saved = await writeOutput(config.outputDir, `${stem(file_path)} (extracted).json`, bytes);
        const data = JSON.parse(new TextDecoder().decode(bytes)) as { elements?: { Text?: string; Path?: string }[] };
        const elements = data.elements ?? [];
        const text = elements.map((e) => e.Text?.trim()).filter(Boolean).join("\n");
        const tables = elements.filter((e) => e.Path && /\/Table(\[\d+\])?$/.test(e.Path)).length;
        const shown = text.length > max_chars ? `${text.slice(0, max_chars)}\n…[truncated]` : text;
        return ok(`Saved full extraction to ${saved}\nTables found: ${tables}\n\n${shown}`);
      }),
  );

  // ---------- Acrobat Sign ----------

  server.registerTool(
    "sign_send_for_signature",
    {
      title: "Send for signature",
      description:
        "Send a PDF to one or more people for e-signature with Acrobat Sign. This emails real people and cannot be unsent: " +
        "before calling, show the user the document, the agreement name and every signer email, and get an explicit yes. " +
        "Set confirmed=true only after that.",
      inputSchema: {
        file_path: z.string().describe("Absolute path to the PDF to send."),
        agreement_name: z.string().min(1),
        signer_emails: z.array(z.string().email()).min(1).max(20),
        message: z.string().max(1000).optional(),
        sequential: z.boolean().default(true).describe("Sign in the order listed (true) or all at once (false)."),
        confirmed: z.boolean().describe("Must be true: the user explicitly approved sending to these signers."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) =>
      safely(async () => {
        if (!args.confirmed) {
          return fail("Not sent. Ask the user to confirm the document, agreement name and signers, then call again with confirmed=true.");
        }
        const client = needSign();
        const { id } = await client.sendForSignature({
          filePath: await input(args.file_path),
          name: args.agreement_name,
          signers: args.signer_emails,
          message: args.message,
          sequential: args.sequential,
        });
        return ok(`Sent "${args.agreement_name}" to ${args.signer_emails.join(", ")}. Agreement ID: ${id}`);
      }),
  );

  server.registerTool(
    "sign_get_agreement",
    {
      title: "Agreement status",
      description: "Get the status and participants of an Acrobat Sign agreement.",
      inputSchema: { agreement_id: z.string().min(1) },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ agreement_id }) =>
      safely(async () => {
        const a = await needSign().getAgreement(agreement_id);
        const pick = { id: a.id, name: a.name, status: a.status, createdDate: a.createdDate, participantSetsInfo: a.participantSetsInfo };
        return ok(JSON.stringify(pick, null, 2));
      }),
  );

  server.registerTool(
    "sign_list_agreements",
    {
      title: "List agreements",
      description: "List recent Acrobat Sign agreements with their status.",
      inputSchema: { page_size: z.number().int().min(1).max(100).default(20) },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ page_size }) =>
      safely(async () => {
        const list = (await needSign().listAgreements(page_size)).userAgreementList ?? [];
        if (!list.length) return ok("No agreements found.");
        return ok(list.map((a) => `${a.id} | ${a.status} | ${a.name}`).join("\n"));
      }),
  );

  server.registerTool(
    "sign_download_signed",
    {
      title: "Download signed PDF",
      description: "Download the combined (signed) PDF of an agreement to the output folder.",
      inputSchema: { agreement_id: z.string().min(1), output_name: z.string().optional() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ agreement_id, output_name }) =>
      safely(async () => {
        const bytes = await needSign().downloadCombinedDocument(agreement_id);
        const name = output_name ?? `agreement-${agreement_id}.pdf`;
        return ok(`Saved ${await writeOutput(config.outputDir, name, bytes)}`);
      }),
  );

  server.registerTool(
    "sign_cancel_agreement",
    {
      title: "Cancel agreement",
      description:
        "Cancel an agreement that is out for signature. This cannot be undone: confirm the agreement with the user first and set confirmed=true only after they say yes.",
      inputSchema: {
        agreement_id: z.string().min(1),
        comment: z.string().max(500).default("Cancelled by sender."),
        notify_signers: z.boolean().default(true),
        confirmed: z.boolean(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    ({ agreement_id, comment, notify_signers, confirmed }) =>
      safely(async () => {
        if (!confirmed) return fail("Not cancelled. Confirm with the user, then call again with confirmed=true.");
        await needSign().cancelAgreement(agreement_id, comment, notify_signers);
        return ok(`Cancelled agreement ${agreement_id}.`);
      }),
  );

  return server;
}
