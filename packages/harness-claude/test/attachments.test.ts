import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Unsupported, harnessId } from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import { resolveClaudeImages } from "../src/attachments.ts";

let dir = "";

afterEach(async () => {
  if (dir !== "") await rm(dir, { recursive: true, force: true });
  dir = "";
});

describe("resolveClaudeImages hardening (P0-1)", () => {
  test("rejects symlink to non-image, non-regular files, and >20 MiB files, while sniffing valid image magic bytes", async () => {
    dir = await tempDir("claude-attachments");
    const h = harnessId("claude");

    // 1. Symlink leak.png -> secret.txt (non-image target) must be rejected despite .png extension.
    const secretPath = join(dir, "secret.txt");
    const leakSymlink = join(dir, "leak.png");
    await writeFile(secretPath, "root:x:0:0:root:/root:/bin/sh\n");
    await symlink(secretPath, leakSymlink);
    await expect(
      resolveClaudeImages(h, "start", [{ kind: "image", source: { path: leakSymlink } }]),
    ).rejects.toBeInstanceOf(Unsupported);

    // 2. Plain non-image file with .jpg extension must be rejected.
    const fakeJpg = join(dir, "fake.jpg");
    await writeFile(fakeJpg, "not a jpeg at all");
    await expect(
      resolveClaudeImages(h, "send", [{ kind: "image", source: { path: fakeJpg } }]),
    ).rejects.toBeInstanceOf(Unsupported);

    // 3. Non-regular files (directory and /dev/zero) must be rejected without hanging.
    const subDir = join(dir, "dir.png");
    await mkdir(subDir);
    await expect(
      resolveClaudeImages(h, "start", [{ kind: "image", source: { path: subDir } }]),
    ).rejects.toBeInstanceOf(Unsupported);
    await expect(
      resolveClaudeImages(h, "start", [{ kind: "image", source: { path: "/dev/zero" } }]),
    ).rejects.toBeInstanceOf(Unsupported);

    // 4. Oversized file (> 20 MiB) must be rejected before reading into memory.
    const hugePng = join(dir, "huge.png");
    await writeFile(hugePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    await truncate(hugePng, 20 * 1024 * 1024 + 1);
    await expect(
      resolveClaudeImages(h, "start", [{ kind: "image", source: { path: hugePng } }]),
    ).rejects.toBeInstanceOf(Unsupported);

    // 5. Real PNG, JPEG, GIF, and WebP magic bytes are accepted and sniffed accurately.
    const pngFile = join(dir, "no-ext-png");
    const gifFile = join(dir, "anim.bin");
    const webpFile = join(dir, "pic.dat");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const gifBytes = Buffer.from("GIF89a\x01\x00");
    const webpBytes = Buffer.from("RIFF\x04\x00\x00\x00WEBP");
    await writeFile(pngFile, pngBytes);
    await writeFile(gifFile, gifBytes);
    await writeFile(webpFile, webpBytes);

    const resolved = await resolveClaudeImages(h, "start", [
      { kind: "image", source: { path: pngFile } },
      { kind: "image", source: { path: gifFile } },
      { kind: "image", source: { path: webpFile } },
    ]);
    expect(resolved).toEqual([
      { mime: "image/png", base64: pngBytes.toString("base64") },
      { mime: "image/gif", base64: gifBytes.toString("base64") },
      { mime: "image/webp", base64: webpBytes.toString("base64") },
    ]);
  });
});
