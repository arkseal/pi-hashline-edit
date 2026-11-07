import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { computeSnapshotTag, applyHashlinePatch, applyHashlinePatchJs } from "../src/hashline";

describe("hashline editing engine", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "hashline-test-"));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("computes 4-hex snapshot tag deterministically", () => {
    const text = "export const answer = 42;\n";
    const tag1 = computeSnapshotTag(text);
    const tag2 = computeSnapshotTag(text);
    expect(tag1).toBe(tag2);
    expect(tag1.length).toBe(4);
    expect(computeSnapshotTag("")).toBe("0000");
  });

  it("applies PUT N.=M: range replacement", async () => {
    const filePath = path.join(tempDir, "service.ts");
    const original = "line 1\nline 2\nline 3\nline 4\nline 5\n";
    await fs.writeFile(filePath, original);

    const tag = computeSnapshotTag(original);
    const patch = `*** Begin Patch\n[${filePath}#${tag}]\nPUT 2.=4:\n+replacement A\n+replacement B\n*** End Patch`;

    const result = await applyHashlinePatch(patch, tempDir);
    expect(result.success).toBe(true);
    expect(result.updatedFiles).toContain(filePath);

    const content = await fs.readFile(filePath, "utf-8");
    expect(content).toBe("line 1\nreplacement A\nreplacement B\nline 5\n");
  });

  it("applies PUT <N: and PUT >N: insertions", async () => {
    const filePath = path.join(tempDir, "items.ts");
    const original = "alpha\nbeta\ngamma\n";
    await fs.writeFile(filePath, original);

    const tag = computeSnapshotTag(original);
    const patch = `*** Begin Patch\n[${filePath}#${tag}]\nPUT <2:\n+before beta\nPUT >2:\n+after beta\n*** End Patch`;

    const result = await applyHashlinePatch(patch, tempDir);
    expect(result.success).toBe(true);

    const content = await fs.readFile(filePath, "utf-8");
    expect(content).toBe("alpha\nbefore beta\nbeta\nafter beta\ngamma\n");
  });

  it("applies CUT N.=M: deletion", async () => {
    const filePath = path.join(tempDir, "cleanup.ts");
    const original = "keep 1\ndelete 2\ndelete 3\nkeep 4\n";
    await fs.writeFile(filePath, original);

    const tag = computeSnapshotTag(original);
    const patch = `*** Begin Patch\n[${filePath}#${tag}]\nCUT 2.=3\n*** End Patch`;

    const result = await applyHashlinePatch(patch, tempDir);
    expect(result.success).toBe(true);

    const content = await fs.readFile(filePath, "utf-8");
    expect(content).toBe("keep 1\nkeep 4\n");
  });

  it("applies PUT >$: append operation", async () => {
    const filePath = path.join(tempDir, "append.txt");
    const original = "line 1\nline 2\n";
    await fs.writeFile(filePath, original);

    const tag = computeSnapshotTag(original);
    const patch = `*** Begin Patch\n[${filePath}#${tag}]\nPUT >$:\n+appended line 3\n*** End Patch`;

    const result = await applyHashlinePatch(patch, tempDir);
    expect(result.success).toBe(true);

    const content = await fs.readFile(filePath, "utf-8");
    expect(content).toBe("line 1\nline 2\nappended line 3\n");
  });

  it("creates a new empty file with tag #0000", async () => {
    const filePath = path.join(tempDir, "newfile.txt");
    const patch = `*** Begin Patch\n[${filePath}#0000]\nPUT 1:\n+first line\n+second line\n*** End Patch`;

    const result = await applyHashlinePatch(patch, tempDir);
    expect(result.success).toBe(true);

    const content = await fs.readFile(filePath, "utf-8");
    expect(content).toBe("first line\nsecond line\n");
  });

  it("preserves CRLF line endings when editing files", async () => {
    const filePath = path.join(tempDir, "windows.txt");
    const original = "alpha\r\nbeta\r\ngamma\r\n";
    await fs.writeFile(filePath, original);

    const tag = computeSnapshotTag(original);
    const patch = `*** Begin Patch\n[${filePath}#${tag}]\nPUT 2.=2:\n+beta modified\n*** End Patch`;

    const result = await applyHashlinePatch(patch, tempDir);
    expect(result.success).toBe(true);

    const content = await fs.readFile(filePath, "utf-8");
    expect(content).toBe("alpha\r\nbeta modified\r\ngamma\r\n");
  });

  it("rejects patch on tag mismatch to prevent clobbering concurrent changes", async () => {
    const filePath = path.join(tempDir, "concurrent.ts");
    await fs.writeFile(filePath, "current on disk content\n");

    const patch = `*** Begin Patch\n[${filePath}#dead]\nPUT 1.=1:\n+new\n*** End Patch`;

    const result = await applyHashlinePatch(patch, tempDir);
    expect(result.success).toBe(false);
    expect(result.error).toContain("Snapshot tag mismatch");
  });

  it("rejects overlapping ranges within a patch to avoid silent corruption", async () => {
    const filePath = path.join(tempDir, "overlap.ts");
    const original = "a\nb\nc\nd\ne\n";
    await fs.writeFile(filePath, original);

    const tag = computeSnapshotTag(original);
    const patch = `*** Begin Patch\n[${filePath}#${tag}]\nPUT 2.=4:\n+x\nCUT 3.=5\n*** End Patch`;

    const result = await applyHashlinePatch(patch, tempDir);
    expect(result.success).toBe(false);
    expect(result.output).toContain("overlap");
  });

  it("implements two-phase validation: if patch 2 fails, patch 1 is not modified on disk", async () => {
    const file1 = path.join(tempDir, "file1.txt");
    const file2 = path.join(tempDir, "file2.txt");

    const orig1 = "first original\n";
    const orig2 = "second original\n";
    await fs.writeFile(file1, orig1);
    await fs.writeFile(file2, orig2);

    const tag1 = computeSnapshotTag(orig1);
    const wrongTag2 = "ffff";

    const patch = [
      "*** Begin Patch",
      `[${file1}#${tag1}]`,
      "PUT 1.=1:",
      "+first modified",
      `[${file2}#${wrongTag2}]`,
      "PUT 1.=1:",
      "+second modified",
      "*** End Patch",
    ].join("\n");

    const result = await applyHashlinePatch(patch, tempDir);
    expect(result.success).toBe(false);

    // File 1 must NOT have been changed because file 2 had an invalid tag!
    const content1 = await fs.readFile(file1, "utf-8");
    expect(content1).toBe(orig1);
  });

  it("supports file removal via REM", async () => {
    const filePath = path.join(tempDir, "to_delete.txt");
    await fs.writeFile(filePath, "goodbye\n");

    const tag = computeSnapshotTag("goodbye\n");
    const patch = `*** Begin Patch\n[${filePath}#${tag}]\nREM\n*** End Patch`;

    const result = await applyHashlinePatch(patch, tempDir);
    expect(result.success).toBe(true);

    const exists = await fs.access(filePath).then(() => true).catch(() => false);
    expect(exists).toBe(false);
  });

  it("supports file move via MV", async () => {
    const sourcePath = path.join(tempDir, "source.txt");
    const destPath = path.join(tempDir, "dest.txt");
    await fs.writeFile(sourcePath, "move me\n");

    const tag = computeSnapshotTag("move me\n");
    const patch = `*** Begin Patch\n[${sourcePath}#${tag}]\nMV ${destPath}\nPUT 1.=1:\n+moved and updated\n*** End Patch`;

    const result = await applyHashlinePatch(patch, tempDir);
    expect(result.success).toBe(true);

    const sourceExists = await fs.access(sourcePath).then(() => true).catch(() => false);
    expect(sourceExists).toBe(false);

    const destContent = await fs.readFile(destPath, "utf-8");
    expect(destContent).toBe("moved and updated\n");
  });

  it("refuses to edit symlinks directly to prevent replacing or corrupting symlink targets", async () => {
    const realFile = path.join(tempDir, "real.txt");
    const symlinkFile = path.join(tempDir, "link.txt");
    await fs.writeFile(realFile, "target content\n");
    await fs.symlink(realFile, symlinkFile);

    const tag = computeSnapshotTag("target content\n");
    const patch = `*** Begin Patch\n[${symlinkFile}#${tag}]\nPUT 1.=1:\n+new content\n*** End Patch`;

    const result = await applyHashlinePatch(patch, tempDir);
    expect(result.success).toBe(false);
    expect(result.output).toContain("Refusing to edit symlink");

    // Real file and symlink must remain intact
    const stat = await fs.lstat(symlinkFile);
    expect(stat.isSymbolicLink()).toBe(true);
    expect(await fs.readFile(realFile, "utf-8")).toBe("target content\n");
  });

  it("preserves Unix file permissions across atomic edits", async () => {
    const scriptFile = path.join(tempDir, "script.sh");
    await fs.writeFile(scriptFile, "#!/bin/sh\necho hello\n", { mode: 0o755 });

    const tag = computeSnapshotTag("#!/bin/sh\necho hello\n");
    const patch = `*** Begin Patch\n[${scriptFile}#${tag}]\nPUT 2.=2:\n+echo world\n*** End Patch`;

    const result = await applyHashlinePatch(patch, tempDir);
    expect(result.success).toBe(true);

    const stat = await fs.stat(scriptFile);
    expect(stat.mode & 0o777).toBe(0o755);
    expect(await fs.readFile(scriptFile, "utf-8")).toBe("#!/bin/sh\necho world\n");
  });

  it("rejects multi-file alias collision targeting the same file under different paths", async () => {
    const targetFile = path.join(tempDir, "target.txt");
    await fs.writeFile(targetFile, "line 1\n");
    const tag = computeSnapshotTag("line 1\n");

    const aliasPath = path.join(tempDir, "./target.txt");
    const patch = [
      "*** Begin Patch",
      `[${targetFile}#${tag}]`,
      "PUT 1.=1:",
      "+first edit",
      `[${aliasPath}#${tag}]`,
      "PUT 1.=1:",
      "+second edit",
      "*** End Patch",
    ].join("\n");

    const result = await applyHashlinePatch(patch, tempDir);
    expect(result.success).toBe(false);
    expect(result.output).toContain("Duplicate target file");
  });

  it("handles cancellation via AbortSignal", async () => {
    const controller = new AbortController();
    controller.abort();

    const patch = `*** Begin Patch\n[test.txt]\nPUT 1.=1:\n+foo\n*** End Patch`;
    const result = await applyHashlinePatch(patch, tempDir, controller.signal);

    expect(result.success).toBe(false);
    expect(result.output).toMatch(/aborted|cancelled/i);
  });

  describe("pure TypeScript fallback parity", () => {
    it("applies PUT and CUT operations with identical semantics", async () => {
      const filePath = path.join(tempDir, "fallback.ts");
      const original = "alpha\nbeta\ngamma\ndelta\n";
      await fs.writeFile(filePath, original);

      const tag = computeSnapshotTag(original);
      const patch = `*** Begin Patch\n[${filePath}#${tag}]\nPUT 2.=2:\n+beta-prime\nCUT 4.=4\n*** End Patch`;

      const result = await applyHashlinePatchJs(patch, tempDir);
      expect(result.success).toBe(true);

      const content = await fs.readFile(filePath, "utf-8");
      expect(content).toBe("alpha\nbeta-prime\ngamma\n");
    });

    it("two-phase validation rollback in TypeScript fallback", async () => {
      const file1 = path.join(tempDir, "fb1.txt");
      const file2 = path.join(tempDir, "fb2.txt");

      const orig1 = "first\n";
      const orig2 = "second\n";
      await fs.writeFile(file1, orig1);
      await fs.writeFile(file2, orig2);

      const tag1 = computeSnapshotTag(orig1);
      const patch = [
        "*** Begin Patch",
        `[${file1}#${tag1}]`,
        "PUT 1.=1:",
        "+modified",
        `[${file2}#badtag]`,
        "PUT 1.=1:",
        "+modified",
        "*** End Patch",
      ].join("\n");

      const result = await applyHashlinePatchJs(patch, tempDir);
      expect(result.success).toBe(false);

      const content1 = await fs.readFile(file1, "utf-8");
      expect(content1).toBe(orig1);
    });
  });
});
