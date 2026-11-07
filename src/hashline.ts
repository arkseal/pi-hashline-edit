import * as fs from "node:fs/promises";
import * as fsSync from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";

const RUST_BINARY_PATH = path.resolve(
  import.meta.dirname ?? path.dirname(new URL(import.meta.url).pathname),
  "../crates/hashline/target/release/hashline"
);

export interface HashlineApplyResult {
  success: boolean;
  updatedFiles: string[];
  output: string;
  error?: string;
}

/**
 * Compute 4-hex snapshot tag for file content (CRC32 lower 16 bits).
 */
export function computeSnapshotTag(content: string): string {
  let crc = 0 ^ -1;
  const bytes = Buffer.from(content, "utf8");
  for (let i = 0; i < bytes.length; i++) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 0xff];
  }
  const checksum = (crc ^ -1) >>> 0;
  const tagNum = checksum & 0xffff;
  return tagNum.toString(16).padStart(4, "0");
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function runRustHashline(
  patchText: string,
  cwd: string,
  signal?: AbortSignal
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ stdout: "", stderr: "Operation cancelled", code: 1 });
      return;
    }

    const child = spawn(RUST_BINARY_PATH, ["apply"], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const onAbort = () => {
      try {
        child.kill();
      } catch {}
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });

    child.on("close", (code) => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve({ stdout, stderr, code: code ?? 1 });
    });

    child.on("error", (err) => {
      if (signal) signal.removeEventListener("abort", onAbort);
      stderr += err.message;
      resolve({ stdout, stderr, code: 1 });
    });

    child.stdin.write(patchText);
    child.stdin.end();
  });
}

/**
 * Resolve target files to canonical absolute paths and detect multi-file aliases.
 */
async function getPatchLockPaths(
  patchText: string,
  baseDirectory: string
): Promise<{ lockPaths: string[]; duplicateError?: string }> {
  const rawPaths = new Set<string>();
  let currentFile: string | undefined;

  for (const line of patchText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const inner = trimmed.slice(1, -1).trim();
      const hashIndex = inner.lastIndexOf("#");
      currentFile = hashIndex >= 0 ? inner.slice(0, hashIndex).trim() : inner.trim();
      if (currentFile) rawPaths.add(currentFile);
      continue;
    }
    if (currentFile && trimmed.startsWith("MV ")) {
      const dest = trimmed.slice(3).trim();
      if (dest) rawPaths.add(dest);
    }
  }

  const canonicalMap = new Map<string, string>();
  const lockPaths: string[] = [];

  for (const raw of rawPaths) {
    const resolved = path.isAbsolute(raw) ? raw : path.resolve(baseDirectory, raw);
    let canon = resolved;
    try {
      canon = await fs.realpath(resolved);
    } catch {
      const parent = path.dirname(resolved);
      try {
        canon = path.join(await fs.realpath(parent), path.basename(resolved));
      } catch {
        canon = path.normalize(resolved);
      }
    }

    if (canonicalMap.has(canon)) {
      return {
        lockPaths: [],
        duplicateError: `Duplicate target file in patch: '${raw}' aliases '${canonicalMap.get(canon)}'`,
      };
    }
    canonicalMap.set(canon, raw);
    lockPaths.push(canon);
  }

  // Sort paths deterministically to prevent deadlocks across concurrent tool calls
  lockPaths.sort();
  return { lockPaths };
}

export async function applyHashlinePatch(
  patchText: string,
  baseDirectory: string,
  signal?: AbortSignal
): Promise<HashlineApplyResult> {
  const { lockPaths, duplicateError } = await getPatchLockPaths(patchText, baseDirectory);
  if (duplicateError) {
    return {
      success: false,
      updatedFiles: [],
      output: duplicateError,
      error: "Duplicate target file",
    };
  }

  // Acquire locks sequentially through withFileMutationQueue to integrate with built-in edit/write
  const runWithLocks = (index: number): Promise<HashlineApplyResult> => {
    if (index >= lockPaths.length) {
      return applyHashlinePatchCore(patchText, baseDirectory, signal);
    }
    return withFileMutationQueue(lockPaths[index], () => runWithLocks(index + 1));
  };

  return runWithLocks(0);
}

async function applyHashlinePatchCore(
  patchText: string,
  baseDirectory: string,
  signal?: AbortSignal
): Promise<HashlineApplyResult> {
  if (signal?.aborted) {
    return {
      success: false,
      updatedFiles: [],
      output: "Operation aborted",
      error: "Operation aborted",
    };
  }

  if (fsSync.existsSync(RUST_BINARY_PATH)) {
    const { stdout, stderr, code } = await runRustHashline(patchText, baseDirectory, signal);
    if (code === 0) {
      const updatedFiles: string[] = [];
      for (const line of stdout.split("\n")) {
        const updateMatch = line.match(/^Updated: ([^ ]+)/);
        if (updateMatch) updatedFiles.push(updateMatch[1]);
        const delMatch = line.match(/^Deleted: ([^ ]+)/);
        if (delMatch) updatedFiles.push(delMatch[1]);
      }
      return {
        success: true,
        updatedFiles,
        output: stdout.trim(),
      };
    } else {
      const err = (stderr || stdout).trim();
      return {
        success: false,
        updatedFiles: [],
        output: err,
        error: err,
      };
    }
  }

  // Pure TypeScript fallback
  return applyHashlinePatchJs(patchText, baseDirectory, signal);
}

interface ParsedOp {
  type: "range" | "before" | "after" | "append" | "cut" | "remove" | "move";
  start?: number;
  end?: number;
  target?: number;
  dest?: string;
  body?: string[];
}

interface ParsedFilePatch {
  filePath: string;
  expectedTag?: string;
  ops: ParsedOp[];
}

function parseRange(spec: string): [number, number] {
  const trimmed = spec.trim();
  if (trimmed.includes(".=")) {
    const [s, e] = trimmed.split(".=");
    const start = parseInt(s.trim(), 10);
    const end = parseInt(e.trim(), 10);
    if (isNaN(start) || isNaN(end) || start <= 0 || start > end) {
      throw new Error(`Invalid range syntax: ${spec}`);
    }
    return [start, end];
  }
  if (trimmed.includes("..")) {
    const [s, e] = trimmed.split("..");
    const start = parseInt(s.trim(), 10);
    const end = parseInt(e.trim(), 10);
    if (isNaN(start) || isNaN(end) || start <= 0 || start > end) {
      throw new Error(`Invalid range syntax: ${spec}`);
    }
    return [start, end];
  }
  const n = parseInt(trimmed, 10);
  if (isNaN(n) || n <= 0) {
    throw new Error(`Invalid line number: ${spec}`);
  }
  return [n, n];
}

function validateNoConflicts(ops: ParsedOp[]): void {
  for (let i = 0; i < ops.length; i++) {
    for (let j = i + 1; j < ops.length; j++) {
      const a = ops[i];
      const b = ops[j];

      const rangeA = (a.type === "range" || a.type === "cut") && a.start && a.end ? [a.start, a.end] : null;
      const rangeB = (b.type === "range" || b.type === "cut") && b.start && b.end ? [b.start, b.end] : null;

      if (rangeA && rangeB) {
        if (rangeA[0] <= rangeB[1] && rangeB[0] <= rangeA[1]) {
          throw new Error(`Overlapping ranges in patch: ${rangeA[0]}..${rangeA[1]} and ${rangeB[0]}..${rangeB[1]}`);
        }
      }

      const checkInsert = (r: [number, number], op: ParsedOp) => {
        if (op.type === "before" && op.target !== undefined && op.target > r[0] && op.target <= r[1]) {
          throw new Error(`PUT <${op.target} falls inside modified range ${r[0]}..${r[1]}`);
        }
        if (op.type === "after" && op.target !== undefined && op.target >= r[0] && op.target < r[1]) {
          throw new Error(`PUT >${op.target} falls inside modified range ${r[0]}..${r[1]}`);
        }
      };

      if (rangeA) checkInsert(rangeA as [number, number], b);
      if (rangeB) checkInsert(rangeB as [number, number], a);
    }
  }
}

async function writeAtomic(destPath: string, content: string, mode?: number): Promise<void> {
  const dir = path.dirname(destPath);
  await fs.mkdir(dir, { recursive: true });
  const baseName = path.basename(destPath);
  const tempPath = path.join(
    dir,
    `.${baseName}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`
  );
  await fs.writeFile(tempPath, content, { encoding: "utf-8", mode: mode ?? 0o666 });
  try {
    await fs.rename(tempPath, destPath);
  } catch (err) {
    await fs.unlink(tempPath).catch(() => {});
    throw err;
  }
}

export async function applyHashlinePatchJs(
  patchText: string,
  baseDirectory: string,
  signal?: AbortSignal
): Promise<HashlineApplyResult> {
  if (signal?.aborted) {
    return { success: false, updatedFiles: [], output: "Operation aborted", error: "Operation aborted" };
  }

  const patches: ParsedFilePatch[] = [];
  const lines = patchText.split(/\r?\n/).map((l) => l.trimEnd());

  let currentPatch: ParsedFilePatch | null = null;
  let currentOp: ParsedOp | null = null;
  let inEnvelope = false;

  try {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line === "*** Begin Patch") {
        inEnvelope = true;
        continue;
      }
      if (line === "*** End Patch") {
        break;
      }
      if (!inEnvelope && !line.startsWith("[")) {
        continue;
      }

      if (line.startsWith("[") && line.endsWith("]")) {
        if (currentOp && currentPatch) currentPatch.ops.push(currentOp);
        currentOp = null;
        if (currentPatch) patches.push(currentPatch);

        const inner = line.slice(1, -1).trim();
        const hashIdx = inner.lastIndexOf("#");
        let filePath = inner;
        let expectedTag: string | undefined;

        if (hashIdx !== -1) {
          filePath = inner.slice(0, hashIdx).trim();
          expectedTag = inner.slice(hashIdx + 1).trim();
        }

        if (!filePath) {
          return { success: false, updatedFiles: [], output: `Invalid header: ${line}`, error: "Invalid header" };
        }

        currentPatch = { filePath, expectedTag, ops: [] };
        continue;
      }

      if (line.startsWith("PUT ") || line.startsWith("CUT ") || line === "REM" || line.startsWith("MV ")) {
        if (currentOp && currentPatch) currentPatch.ops.push(currentOp);
        currentOp = null;

        if (line === "REM") {
          currentOp = { type: "remove" };
        } else if (line.startsWith("MV ")) {
          const dest = line.slice(3).trim();
          if (!dest) {
            return { success: false, updatedFiles: [], output: `Invalid MV op: ${line}`, error: "Invalid MV op" };
          }
          currentOp = { type: "move", dest };
        } else if (line.startsWith("CUT ")) {
          const spec = line.slice(4).trim();
          const [start, end] = parseRange(spec);
          currentOp = { type: "cut", start, end };
        } else if (line.startsWith("PUT ")) {
          const spec = line.slice(4).replace(/:$/, "").trim();
          if (spec.startsWith("<")) {
            const target = parseInt(spec.slice(1).trim(), 10);
            if (isNaN(target) || target <= 0) {
              return { success: false, updatedFiles: [], output: `Invalid PUT < op: ${line}`, error: "Invalid op" };
            }
            currentOp = { type: "before", target, body: [] };
          } else if (spec.startsWith(">")) {
            const rest = spec.slice(1).trim();
            if (rest === "$") {
              currentOp = { type: "append", body: [] };
            } else {
              const target = parseInt(rest, 10);
              if (isNaN(target) || target < 0) {
                return { success: false, updatedFiles: [], output: `Invalid PUT > op: ${line}`, error: "Invalid op" };
              }
              currentOp = { type: "after", target, body: [] };
            }
          } else {
            const [start, end] = parseRange(spec);
            currentOp = { type: "range", start, end, body: [] };
          }
        }
        continue;
      }

      if (lines[i].startsWith("+")) {
        if (currentOp && currentOp.body) {
          currentOp.body.push(lines[i].slice(1));
        } else {
          return {
            success: false,
            updatedFiles: [],
            output: `Encountered '+' line without active PUT operation: ${lines[i]}`,
            error: "Invalid patch format",
          };
        }
      }
    }
  } catch (err: any) {
    return { success: false, updatedFiles: [], output: err.message, error: err.message };
  }

  if (currentOp && currentPatch) currentPatch.ops.push(currentOp);
  if (currentPatch) patches.push(currentPatch);

  if (patches.length === 0) {
    return { success: false, updatedFiles: [], output: "Empty patch", error: "Empty patch" };
  }

  // Check for duplicate target file aliases within the same patch envelope
  const aliasMap = new Map<string, string>();
  for (const patch of patches) {
    const resolvedPath = path.isAbsolute(patch.filePath)
      ? patch.filePath
      : path.resolve(baseDirectory, patch.filePath);
    let canon = resolvedPath;
    try {
      canon = await fs.realpath(resolvedPath);
    } catch {
      const parent = path.dirname(resolvedPath);
      try {
        canon = path.join(await fs.realpath(parent), path.basename(resolvedPath));
      } catch {
        canon = path.normalize(resolvedPath);
      }
    }

    if (aliasMap.has(canon)) {
      return {
        success: false,
        updatedFiles: [],
        output: `Duplicate target file in patch: '${patch.filePath}' aliases '${aliasMap.get(canon)}'`,
        error: "Duplicate target file",
      };
    }
    aliasMap.set(canon, patch.filePath);
  }

  type StagedItem =
    | { type: "delete"; absPath: string; relPath: string }
    | { type: "write"; destPath: string; content: string; sourceToRemove?: string; relPath: string; newTag: string; mode?: number };

  const staged: StagedItem[] = [];

  // Phase 1: Pre-validation of all files before modifying anything on disk
  for (const patch of patches) {
    if (signal?.aborted) {
      return { success: false, updatedFiles: [], output: "Operation aborted", error: "Operation aborted" };
    }

    const resolvedPath = path.isAbsolute(patch.filePath)
      ? patch.filePath
      : path.resolve(baseDirectory, patch.filePath);

    let content = "";
    let originalMode: number | undefined;

    try {
      const fileStat = await fs.lstat(resolvedPath);
      if (fileStat.isSymbolicLink()) {
        return {
          success: false,
          updatedFiles: [],
          output: `Refusing to edit symlink: ${patch.filePath}`,
          error: "Symlink target refused",
        };
      }
      if (!fileStat.isFile()) {
        return {
          success: false,
          updatedFiles: [],
          output: `Not a regular file: ${patch.filePath}`,
          error: "Not a regular file",
        };
      }
      originalMode = fileStat.mode & 0o777;
      content = await fs.readFile(resolvedPath, "utf-8");
    } catch (err: any) {
      if (err.code !== "ENOENT") {
        return {
          success: false,
          updatedFiles: [],
          output: `Failed to read ${patch.filePath}: ${err.message}`,
          error: err.message,
        };
      }
    }

    if (patch.expectedTag) {
      const actualTag = computeSnapshotTag(content);
      if (patch.expectedTag.toLowerCase() !== actualTag.toLowerCase()) {
        return {
          success: false,
          updatedFiles: [],
          output: `Snapshot tag mismatch on ${patch.filePath}: expected #${patch.expectedTag}, but file on disk has #${actualTag}. Please re-read file before patching.`,
          error: "Snapshot tag mismatch",
        };
      }
    }

    let shouldRemove = false;
    let moveDest: string | undefined;

    for (const op of patch.ops) {
      if (op.type === "remove") shouldRemove = true;
      if (op.type === "move" && op.dest) moveDest = op.dest;
    }

    if (shouldRemove) {
      staged.push({ type: "delete", absPath: resolvedPath, relPath: patch.filePath });
      continue;
    }

    try {
      validateNoConflicts(patch.ops);
    } catch (err: any) {
      return { success: false, updatedFiles: [], output: err.message, error: err.message };
    }

    const isCrlf = content.includes("\r\n");
    const lineSep = isCrlf ? "\r\n" : "\n";
    const hadTrailingNewline = content.endsWith("\n");
    const isInitiallyEmpty = content.length === 0;

    let fileLines: string[] = isInitiallyEmpty
      ? []
      : (content.endsWith("\n") ? content.slice(0, -1) : content).split(/\r?\n/);

    const sortedOps = [...patch.ops].sort((a, b) => {
      const keyA = opKey(a);
      const keyB = opKey(b);
      return keyB[0] - keyA[0] || keyB[1] - keyA[1];
    });

    for (const op of sortedOps) {
      if (op.type === "append" && op.body) {
        fileLines.push(...op.body);
      } else if (op.type === "after" && op.target !== undefined && op.body) {
        if (op.target > fileLines.length) {
          return {
            success: false,
            updatedFiles: [],
            output: `Line ${op.target} out of bounds (file has ${fileLines.length} lines)`,
            error: "Line out of bounds",
          };
        }
        fileLines.splice(op.target, 0, ...op.body);
      } else if (op.type === "before" && op.target !== undefined && op.body) {
        if (op.target === 0 || op.target > fileLines.length + 1) {
          return {
            success: false,
            updatedFiles: [],
            output: `Line ${op.target} out of bounds (file has ${fileLines.length} lines)`,
            error: "Line out of bounds",
          };
        }
        fileLines.splice(op.target - 1, 0, ...op.body);
      } else if (op.type === "range" && op.start !== undefined && op.end !== undefined && op.body) {
        if (fileLines.length === 0 && op.start === 1 && op.end === 1) {
          fileLines.push(...op.body);
          continue;
        }
        if (op.start === 0 || op.start > op.end || op.end > fileLines.length) {
          return {
            success: false,
            updatedFiles: [],
            output: `Invalid line range: ${op.start}..${op.end}`,
            error: "Invalid line range",
          };
        }
        fileLines.splice(op.start - 1, op.end - op.start + 1, ...op.body);
      } else if (op.type === "cut" && op.start !== undefined && op.end !== undefined) {
        if (op.start === 0 || op.start > op.end || op.end > fileLines.length) {
          return {
            success: false,
            updatedFiles: [],
            output: `Invalid line range: ${op.start}..${op.end}`,
            error: "Invalid line range",
          };
        }
        fileLines.splice(op.start - 1, op.end - op.start + 1);
      }
    }

    let nextContent = fileLines.join(lineSep);
    if (nextContent.length > 0 && (hadTrailingNewline || isInitiallyEmpty)) {
      nextContent += lineSep;
    }

    const destResolved = moveDest
      ? path.isAbsolute(moveDest)
        ? moveDest
        : path.resolve(baseDirectory, moveDest)
      : resolvedPath;

    const sourceToRemove = moveDest && destResolved !== resolvedPath ? resolvedPath : undefined;
    const newTag = computeSnapshotTag(nextContent);

    staged.push({
      type: "write",
      destPath: destResolved,
      content: nextContent,
      sourceToRemove,
      relPath: moveDest ?? patch.filePath,
      newTag,
      mode: originalMode,
    });
  }

  // Phase 2: Atomic commit
  const updatedFiles: string[] = [];
  const logLines: string[] = [];

  for (const item of staged) {
    if (item.type === "delete") {
      try {
        await fs.unlink(item.absPath);
        updatedFiles.push(item.absPath);
        logLines.push(`Deleted: ${item.relPath}`);
      } catch {}
    } else {
      await writeAtomic(item.destPath, item.content, item.mode);
      if (item.sourceToRemove) {
        await fs.unlink(item.sourceToRemove).catch(() => {});
      }
      updatedFiles.push(item.destPath);
      logLines.push(`Updated: ${item.relPath} (new tag: #${item.newTag})`);
    }
  }

  return {
    success: true,
    updatedFiles,
    output: logLines.join("\n"),
  };
}

function opKey(op: ParsedOp): [number, number] {
  switch (op.type) {
    case "append":
      return [Number.MAX_SAFE_INTEGER, 3];
    case "after":
      return [op.target ?? 0, 2];
    case "range":
    case "cut":
      return [Math.max(0, (op.start ?? 1) - 1), 1];
    case "before":
      return [Math.max(0, (op.target ?? 1) - 1), 0];
    default:
      return [0, 0];
  }
}
