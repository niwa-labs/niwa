import { execFileSync } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import {
  DEFAULT_MAX_ATTACHMENT_BYTES,
  InputNotSent,
  Unavailable,
  Unsupported,
  harnessId,
  readBoundedImageFile,
  readSafeAttachmentFile,
  sniffImageMime,
} from "../src/index.ts";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF_BYTES = Buffer.from("GIF89a\x01\x00\x01\x00", "binary");
const WEBP_BYTES = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x10, 0, 0, 0]), Buffer.from("WEBP"), Buffer.from("VP8 ")]);

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "niwa-attach-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("sniffImageMime and readSafeAttachmentFile", () => {
  test("sniffs PNG, JPEG, GIF, and WebP strictly from magic bytes and never defaults unknown content", () => {
    expect(sniffImageMime(PNG_BYTES)).toBe("image/png");
    expect(sniffImageMime(JPEG_BYTES)).toBe("image/jpeg");
    expect(sniffImageMime(GIF_BYTES)).toBe("image/gif");
    expect(sniffImageMime(WEBP_BYTES)).toBe("image/webp");
    expect(sniffImageMime(Buffer.from("root:x:0:0:root:/root:/bin/sh"))).toBeUndefined();
    expect(sniffImageMime(Buffer.from("RIFF\x00\x00\x00\x00WAVE"))).toBeUndefined();
    expect(sniffImageMime(Buffer.alloc(0))).toBeUndefined();
  });

  test("reads valid images regardless of extension and rejects disguised non-image files and symlinks", async () => {
    const dir = await makeTempDir();
    const pngNoExt = join(dir, "image-without-ext");
    const jpegTxtExt = join(dir, "photo.txt");
    const gifFile = join(dir, "anim.bin");
    const webpFile = join(dir, "pic.dat");
    const fakePng = join(dir, "fake.png");
    const secret = join(dir, "secret.txt");
    const symlinkLeak = join(dir, "leak.png");

    await writeFile(pngNoExt, PNG_BYTES);
    await writeFile(jpegTxtExt, JPEG_BYTES);
    await writeFile(gifFile, GIF_BYTES);
    await writeFile(webpFile, WEBP_BYTES);
    await writeFile(fakePng, "not actually a png");
    await writeFile(secret, "top-secret-token");
    await symlink(secret, symlinkLeak);

    const png = await readSafeAttachmentFile(pngNoExt, { expectImage: true });
    expect(png.mime).toBe("image/png");
    expect(png.base64).toBe(PNG_BYTES.toString("base64"));
    expect(png.size).toBe(PNG_BYTES.byteLength);

    expect((await readSafeAttachmentFile(jpegTxtExt, { expectImage: true })).mime).toBe("image/jpeg");
    expect((await readSafeAttachmentFile(gifFile, { expectImage: true })).mime).toBe("image/gif");
    expect((await readSafeAttachmentFile(webpFile, { expectImage: true })).mime).toBe("image/webp");

    // Non-image content disguised with .png extension (directly or via symlink) is rejected.
    await expect(readSafeAttachmentFile(fakePng, { expectImage: true })).rejects.toThrow(/not a recognized image/);
    await expect(readSafeAttachmentFile(symlinkLeak, { expectImage: true })).rejects.toThrow(/not a recognized image/);

    // Without expectImage, non-image content returns mime: undefined (never defaults to image/png).
    const plain = await readSafeAttachmentFile(secret);
    expect(plain.mime).toBeUndefined();
    expect(plain.data.toString("utf8")).toBe("top-secret-token");
  });

  test("enforces strict byte cap before reading into memory", async () => {
    expect(DEFAULT_MAX_ATTACHMENT_BYTES).toBe(20 * 1024 * 1024);
    const dir = await makeTempDir();
    const exact = join(dir, "exact.png");
    const over = join(dir, "over.png");
    await writeFile(exact, Buffer.concat([PNG_BYTES, Buffer.alloc(6)])); // 16 bytes
    await writeFile(over, Buffer.concat([PNG_BYTES, Buffer.alloc(7)])); // 17 bytes

    const ok = await readSafeAttachmentFile(exact, { maxBytes: 16, expectImage: true });
    expect(ok.size).toBe(16);
    await expect(readSafeAttachmentFile(over, { maxBytes: 16, expectImage: true })).rejects.toThrow(/exceeding the 16 byte limit/);
  });

  test("rejects non-regular files: directories, /dev/zero, FIFOs, and Unix sockets without hanging", async () => {
    const dir = await makeTempDir();

    // Directory
    await expect(readSafeAttachmentFile(dir)).rejects.toThrow(/not a regular file/);

    // Character device (/dev/zero)
    if (process.platform !== "win32") {
      await expect(readSafeAttachmentFile("/dev/zero", { maxBytes: 1024 })).rejects.toThrow(/not a regular file/);

      // FIFO (must not block!)
      const fifo = join(dir, "pipe.png");
      execFileSync("mkfifo", [fifo]);
      await expect(readSafeAttachmentFile(fifo, { expectImage: true })).rejects.toThrow(/not a regular file/);

      // Unix domain socket
      const sock = join(dir, "sock.png");
      const server = createServer();
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(sock, () => resolve());
      });
      try {
        await expect(readSafeAttachmentFile(sock, { expectImage: true })).rejects.toThrow(/not a regular file/);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });
});

describe("readBoundedImageFile", () => {
  test("reads valid images and maps policy vs I/O errors with displayPath", async () => {
    const dir = await makeTempDir();
    const h = harnessId("test-harness");
    const pngPath = join(dir, "ok.png");
    const txtPath = join(dir, "bad.png");
    const missingPath = join(dir, "missing.png");
    await writeFile(pngPath, PNG_BYTES);
    await writeFile(txtPath, "not-an-image");

    const loaded = await readBoundedImageFile(h, "start", pngPath);
    expect(loaded.mime).toBe("image/png");
    expect(loaded.base64).toBe(PNG_BYTES.toString("base64"));

    await expect(
      readBoundedImageFile(h, "start", txtPath, { displayPath: "rel/bad.png" }),
    ).rejects.toMatchObject({
      name: "Unsupported",
      message: expect.stringContaining('image attachment "rel/bad.png" is not a recognized image'),
    });

    await expect(readBoundedImageFile(h, "start", dir)).rejects.toBeInstanceOf(Unsupported);
    await expect(readBoundedImageFile(h, "start", pngPath, { maxBytes: 4 })).rejects.toBeInstanceOf(Unsupported);

    await expect(
      readBoundedImageFile(h, "start", missingPath, { displayPath: "rel/missing.png" }),
    ).rejects.toBeInstanceOf(Unavailable);
    await expect(
      readBoundedImageFile(h, "start", missingPath, { displayPath: "rel/missing.png" }),
    ).rejects.toThrow(/rel\/missing\.png/);

    await expect(
      readBoundedImageFile(h, "send", missingPath, { displayPath: "rel/missing.png" }),
    ).rejects.toBeInstanceOf(InputNotSent);
    await expect(
      readBoundedImageFile(h, "send", missingPath, { displayPath: "rel/missing.png" }),
    ).rejects.toThrow(/rel\/missing\.png/);
  });
});
