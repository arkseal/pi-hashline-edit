import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface AstEditParams {
  pattern: string;
  rewrite: string;
  path?: string;
  language?: string;
}

export interface AstEditResult {
  success: boolean;
  output: string;
  details: {
    pattern: string;
    rewrite: string;
  };
}

export async function executeAstEdit(
  params: AstEditParams,
  directory: string,
  signal?: AbortSignal
): Promise<AstEditResult> {
  if (!params.pattern) throw new Error("pattern is required");
  if (!params.rewrite) throw new Error("rewrite is required");

  if (signal?.aborted) {
    return {
      success: false,
      output: "ast_edit cancelled",
      details: { pattern: params.pattern, rewrite: params.rewrite },
    };
  }

  const targetPath = params.path
    ? path.isAbsolute(params.path)
      ? params.path
      : path.resolve(directory, params.path)
    : directory;

  const args = [
    "run",
    "--pattern",
    params.pattern,
    "--rewrite",
    params.rewrite,
    "--update-all",
  ];

  if (params.language) {
    args.push("--lang", params.language);
  }

  args.push(targetPath);

  const execOptions = {
    cwd: directory,
    maxBuffer: 10 * 1024 * 1024,
    timeout: 30000,
    signal,
  };

  try {
    const { stdout, stderr } = await execFileAsync("ast-grep", args, execOptions);
    const out = [stdout, stderr].filter(Boolean).join("\n").trim();
    return {
      success: true,
      output:
        out ||
        `ast_edit completed: transformed pattern '${params.pattern}' -> '${params.rewrite}' in ${
          path.relative(directory, targetPath) || "."
        }`,
      details: {
        pattern: params.pattern,
        rewrite: params.rewrite,
      },
    };
  } catch (err: any) {
    if (signal?.aborted) {
      return {
        success: false,
        output: "ast_edit cancelled by signal",
        details: { pattern: params.pattern, rewrite: params.rewrite },
      };
    }

    // Try locally installed ast-grep via npx without network downloads (--no-install)
    try {
      const { stdout, stderr } = await execFileAsync("npx", ["--no-install", "ast-grep", ...args], execOptions);
      const out = [stdout, stderr].filter(Boolean).join("\n").trim();
      return {
        success: true,
        output:
          out ||
          `ast_edit completed: transformed pattern '${params.pattern}' -> '${params.rewrite}' in ${
            path.relative(directory, targetPath) || "."
          }`,
        details: {
          pattern: params.pattern,
          rewrite: params.rewrite,
        },
      };
    } catch {
      // Return clear error without attempting unpinned network download
      return {
        success: false,
        output:
          "ast_edit failed: ast-grep binary not found in PATH or local dependencies. Please install ast-grep as an explicit prerequisite (e.g. 'npm install -g @ast-grep/cli' or 'cargo install ast-grep --locked').",
        details: {
          pattern: params.pattern,
          rewrite: params.rewrite,
        },
      };
    }
  }
}
