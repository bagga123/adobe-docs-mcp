# adobe-docs-mcp

An [MCP](https://modelcontextprotocol.io) server that lets Claude, and any other MCP client, work with **Adobe PDF Services** and **Acrobat Sign**: convert, compress, OCR, combine and extract PDFs, and send documents for e-signature and track them.

> Unofficial. Not affiliated with or endorsed by Adobe. You need your own Adobe API credentials.

## Why

Most enterprise document work is a chain of small steps: turn the Word draft into a PDF, compress it, merge in the appendix, send it for signature, chase it, file the signed copy. This server exposes each step as a tool, so an assistant can run the chain from one instruction, such as *"Combine the proposal and the pricing schedule, compress it, and send it to the client's CFO for signature."*

## Tools

| Tool | What it does |
| --- | --- |
| `pdf_create` | Word, PowerPoint, Excel, text, RTF or image to PDF |
| `pdf_export` | PDF to DOCX, DOC, PPTX, XLSX or RTF |
| `pdf_ocr` | Makes a scanned PDF searchable |
| `pdf_compress` | Reduces file size (LOW, MEDIUM, HIGH) |
| `pdf_combine` | Merges 2 to 20 PDFs in order |
| `pdf_extract` | Returns the text, counts tables and saves the full structured JSON |
| `sign_send_for_signature` | Sends a PDF to signers, sequentially or in parallel |
| `sign_get_agreement` | Status and participants of an agreement |
| `sign_list_agreements` | Recent agreements with status |
| `sign_download_signed` | Saves the signed PDF |
| `sign_cancel_agreement` | Cancels an agreement out for signature |

## Safety by design

Tools that act on real people or real files are built so a model cannot act on its own:

- **Confirmation gates.** `sign_send_for_signature` and `sign_cancel_agreement` refuse to run unless `confirmed: true` is passed, and their descriptions tell the model to show the user the document and every recipient and get an explicit yes first. Unconfirmed calls send nothing.
- **Tool annotations.** Read-only, destructive and open-world hints are set on every tool, so clients can ask for approval where it matters.
- **File sandbox.** Input files are resolved to their real path and must sit inside `ADOBE_MCP_ALLOWED_DIRS`; `..` traversal and symlinks out of the sandbox are refused before anything is uploaded.
- **No overwrites.** Results are written to `ADOBE_MCP_OUTPUT_DIR` and never replace an existing file.
- **Minimal data back to the model.** Agreement lookups return selected fields only, and extracted text is truncated to a configurable limit.

## Setup

1. Get credentials:
   - PDF Services: create free credentials in the Adobe Developer Console (client ID and client secret).
   - Acrobat Sign: an integration key or OAuth access token for your Acrobat Sign account.
2. Build:

   ```bash
   git clone https://github.com/bagga123/adobe-docs-mcp.git
   cd adobe-docs-mcp
   npm install
   npm run build
   ```

3. Add it to Claude Desktop (`claude_desktop_config.json`):

   ```json
   {
     "mcpServers": {
       "adobe-docs": {
         "command": "node",
         "args": ["/absolute/path/to/adobe-docs-mcp/dist/index.js"],
         "env": {
           "PDF_SERVICES_CLIENT_ID": "your-client-id",
           "PDF_SERVICES_CLIENT_SECRET": "your-client-secret",
           "PDF_SERVICES_REGION": "eu",
           "ACROBAT_SIGN_ACCESS_TOKEN": "your-sign-token",
           "ADOBE_MCP_ALLOWED_DIRS": "/Users/you/Documents/contracts",
           "ADOBE_MCP_OUTPUT_DIR": "/Users/you/Documents/adobe-output"
         }
       }
     }
   }
   ```

   Or with Claude Code: `claude mcp add adobe-docs -- node /absolute/path/to/dist/index.js` and set the same environment variables.

### Configuration

| Variable | Required | Default |
| --- | --- | --- |
| `PDF_SERVICES_CLIENT_ID`, `PDF_SERVICES_CLIENT_SECRET` | For `pdf_*` tools | – |
| `PDF_SERVICES_REGION` | No | `us` (`eu` uses the EU endpoint) |
| `ACROBAT_SIGN_ACCESS_TOKEN` | For `sign_*` tools | – |
| `ACROBAT_SIGN_API_ACCESS_POINT` | No | Discovered from your account |
| `ADOBE_MCP_ALLOWED_DIRS` | No | Your home folder (separate several with `:`) |
| `ADOBE_MCP_OUTPUT_DIR` | No | `~/adobe-mcp-output` |

Either service can be configured on its own.

## How it works

```mermaid
sequenceDiagram
  participant C as Claude
  participant S as adobe-docs-mcp
  participant P as PDF Services
  C->>S: pdf_compress(file, HIGH)
  S->>S: check file is inside allowed dirs
  S->>P: POST /token (cached)
  S->>P: POST /assets, PUT file
  S->>P: POST /operation/compresspdf
  loop until done or failed
    S->>P: GET job status
  end
  S->>P: GET pre-signed download URI
  S-->>C: path of the saved file
```

Acrobat Sign calls discover the account's regional API endpoint once, upload a transient document, then create the agreement with one participant set per signer.

## Development

```bash
npm test   # builds, then runs the suite against a fake Adobe API
```

The tests drive the real MCP server through an in-memory client and cover the full job lifecycle, token caching, failed jobs, the file sandbox, overwrite protection and the confirmation gates.

## Licence

MIT. Adobe, Acrobat and Acrobat Sign are trademarks of Adobe. This project is independent.
