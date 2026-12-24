import { utf8Bytes } from "../../../src/worker/utils/encoding";
import type { Env } from "../../../src/worker/types";

// Accepts a D1Database or the emulator, whose loosely typed `prepare` is not one.
export function env(db: { prepare(sql: string): unknown }, values: Partial<Env> = {}): Env {
  return {
    DB: db as unknown as D1Database,
    ISSUANCE_QUEUE: { send: async () => undefined } as unknown as Queue,
    ASSETS: { fetch: () => Promise.resolve(new Response("asset")) } as unknown as Fetcher,
    ARCHIVE: new FakeArchiveBucket() as unknown as R2Bucket,
    APP_ENV: "local",
    // Default to mocked external services so tests that never touch email/MH stay
    // offline under the explicit-opt-in rule (isMockMode only mocks when "true").
    // Tests exercising real dispatch override this with "false".
    MOCK_EXTERNAL_SERVICES: "true",
    ...values
  };
}

// Minimal in-memory R2 fake for tests that don't exercise retention export
// directly but still need a well-typed ARCHIVE binding on Env.
export class FakeArchiveBucket {
  readonly objects = new Map<string, Uint8Array>();
  // Reported-size overrides so tests can simulate oversized R2 objects without
  // allocating them (the backup ZIP guard trusts object.size before reading).
  readonly sizeOverrides = new Map<string, number>();
  readonly contentTypes = new Map<string, string>();
  readonly putCalls: Array<{ key: string; bytes: Uint8Array }> = [];
  readonly headCalls: string[] = [];
  readonly getCalls: string[] = [];
  readonly deleteCalls: string[] = [];

  async put(key: string, value: unknown, options?: { httpMetadata?: { contentType?: string } }): Promise<R2Object> {
    const bytes = await archiveBytes(value);
    this.objects.set(key, bytes);
    if (options?.httpMetadata?.contentType) {
      this.contentTypes.set(key, options.httpMetadata.contentType);
    }
    this.putCalls.push({ key, bytes });
    return { key } as R2Object;
  }

  async createMultipartUpload(key: string): Promise<R2MultipartUpload> {
    const parts = new Map<number, Uint8Array>();
    const bucket = this;
    return {
      key,
      uploadId: `upload-${crypto.randomUUID()}`,
      async uploadPart(partNumber: number, value: unknown): Promise<R2UploadedPart> {
        parts.set(partNumber, await archiveBytes(value));
        return { partNumber, etag: `etag-${partNumber}` };
      },
      async complete(uploadedParts: R2UploadedPart[]): Promise<R2Object> {
        const chunks = uploadedParts.map((part) => {
          const chunk = parts.get(part.partNumber);
          if (!chunk) throw new Error(`missing multipart part ${part.partNumber}`);
          return chunk;
        });
        const totalBytes = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
        const bytes = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        bucket.objects.set(key, bytes);
        return { key } as R2Object;
      },
      async abort(): Promise<void> {
        parts.clear();
      }
    } as R2MultipartUpload;
  }

  async delete(key: string): Promise<void> {
    this.deleteCalls.push(key);
    this.objects.delete(key);
    this.contentTypes.delete(key);
  }

  async head(key: string): Promise<R2Object | null> {
    this.headCalls.push(key);
    return this.objects.has(key) ? ({ key } as R2Object) : null;
  }

  async get(key: string): Promise<R2ObjectBody | null> {
    this.getCalls.push(key);
    const bytes = this.objects.get(key);
    if (!bytes) {
      return null;
    }
    // The backups service consumes get() via arrayBuffer(); expose exactly that,
    // plus a body stream so a downloaded response can be streamed like production R2.
    // httpMetadata carries the stored content type back to the branding logo route.
    return {
      key,
      body: new Response(bytes).body,
      size: this.sizeOverrides.get(key) ?? bytes.byteLength,
      httpMetadata: this.contentTypes.has(key) ? { contentType: this.contentTypes.get(key) } : {},
      arrayBuffer: async () =>
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    } as unknown as R2ObjectBody;
  }

  async list(options?: { prefix?: string }): Promise<R2Objects> {
    const prefix = options?.prefix ?? "";
    const objects = [...this.objects.keys()]
      .filter((key) => key.startsWith(prefix))
      .map((key) => ({ key }) as R2Object);
    return { objects, truncated: false, delimitedPrefixes: [] } as unknown as R2Objects;
  }
}

async function archiveBytes(value: unknown): Promise<Uint8Array> {
  return value instanceof ReadableStream
    ? new Uint8Array(await new Response(value).arrayBuffer())
    : value instanceof Uint8Array
      ? value
      : utf8Bytes(String(value));
}
