import fs from "node:fs/promises";
import path from "node:path";

/**
 * Resolve a user-supplied path and refuse anything outside the allowed
 * directories, so a model cannot be talked into uploading arbitrary files.
 */
export async function resolveInputFile(input: string, allowedDirs: string[]): Promise<string> {
  const resolved = await fs.realpath(path.resolve(input)).catch(() => {
    throw new Error(`File not found: ${input}`);
  });
  const allowed = await Promise.all(allowedDirs.map((d) => fs.realpath(d).catch(() => path.resolve(d))));
  const inside = allowed.some((dir) => resolved === dir || resolved.startsWith(dir + path.sep));
  if (!inside) {
    throw new Error(
      `Refusing to read ${resolved}: it is outside ADOBE_MCP_ALLOWED_DIRS (${allowed.join(path.delimiter)}).`,
    );
  }
  const stat = await fs.stat(resolved);
  if (!stat.isFile()) throw new Error(`Not a file: ${resolved}`);
  return resolved;
}

/** Write bytes into the output directory without overwriting existing files. */
export async function writeOutput(outputDir: string, fileName: string, data: Uint8Array): Promise<string> {
  await fs.mkdir(outputDir, { recursive: true });
  const safe = path.basename(fileName).replace(/[^\w.\-() ]+/g, "_") || "output";
  const ext = path.extname(safe);
  const stem = safe.slice(0, safe.length - ext.length);
  let candidate = path.join(outputDir, safe);
  for (let i = 1; await exists(candidate); i++) {
    candidate = path.join(outputDir, `${stem} (${i})${ext}`);
  }
  await fs.writeFile(candidate, data);
  return candidate;
}

async function exists(p: string): Promise<boolean> {
  return fs.access(p).then(
    () => true,
    () => false,
  );
}

const MEDIA_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".ppt": "application/vnd.ms-powerpoint",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".rtf": "application/rtf",
  ".txt": "text/plain",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".bmp": "image/bmp",
  ".gif": "image/gif",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
};

export function mediaTypeFor(filePath: string): string {
  const type = MEDIA_TYPES[path.extname(filePath).toLowerCase()];
  if (!type) throw new Error(`Unsupported file type: ${path.extname(filePath) || "(none)"}`);
  return type;
}
