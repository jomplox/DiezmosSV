import { moveSearchToHeader, SEARCH_HEADER } from "../shared/searchHeader";
import { userFacingErrorMessage } from "./displayText";

export interface JsonRequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

// Every exchange with the Worker as one account. Each verb rejects with an error isApiError
// recognises when the Worker refuses, and isSessionExpired tells the refusal that ends the session.
export interface AdminRequest {
  json<T>(path: string, options?: JsonRequestOptions): Promise<T>;
  // Saves the answer as a file, under the Worker's file name when it gives one.
  download(path: string, fallbackFilename: string): Promise<void>;
  upload<T>(path: string, file: File): Promise<T>;
}

// An empty token makes unauthenticated requests. `asAccount` runs each exchange and rejects when
// the account changed meanwhile, so no verb hands over, or saves, another account's answer.
export function createAdminRequest(
  token: string,
  asAccount: <T>(operation: () => Promise<T>) => Promise<T> = (operation) => operation()
): AdminRequest {
  async function send(path: string, init: { method: string; headers?: Record<string, string>; body?: BodyInit }): Promise<Response> {
    // Search text the operator typed rides a header, never the URL.
    const request = moveSearchToHeader(path);
    const response = await fetch(request.path, {
      ...init,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(request.search ? { [SEARCH_HEADER]: request.search } : {}),
        ...init.headers
      }
    });
    if (!response.ok) {
      const details = recordValue(await readJson(response));
      throw new ApiError(
        response.status,
        userFacingErrorMessage(String(details.message ?? details.error ?? `HTTP ${response.status}`)),
        details
      );
    }
    return response;
  }

  return {
    json: <T>(path: string, options: JsonRequestOptions = {}) =>
      asAccount(async () => {
        const response = await send(path, {
          method: options.method ?? "GET",
          headers: {
            ...(options.body ? { "Content-Type": "application/json" } : {}),
            ...options.headers
          },
          body: options.body ? JSON.stringify(options.body) : undefined
        });
        return (await readAnswer(response)) as T;
      }),

    async download(path, fallbackFilename) {
      const { blob, filename } = await asAccount(async () => {
        const response = await send(path, { method: "GET" });
        return {
          blob: await response.blob(),
          filename: filenameFromDisposition(response.headers.get("Content-Disposition"), fallbackFilename)
        };
      });
      saveFile(blob, filename);
    },

    upload: <T>(path: string, file: File) =>
      asAccount(async () => {
        const response = await send(path, { method: "PUT", headers: { "Content-Type": file.type }, body: file });
        return (await readAnswer(response)) as T;
      })
  };
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

export function isSessionExpired(error: unknown): boolean {
  return isApiError(error) && error.status === 401;
}

class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details: Record<string, unknown>
  ) {
    super(message);
    this.name = "ApiError";
  }
}

// The Worker did not refuse, so an answer cut short says nothing of what it did.
function readAnswer(response: Response): Promise<unknown> {
  if (response.status === 204) return Promise.resolve({});
  return response.json().catch(() => {
    throw new Error("La respuesta del servidor llegó incompleta. Actualice y revise antes de repetir la acción.");
  });
}

// A refusal without a readable JSON body is known by its status alone.
function readJson(response: Response): Promise<unknown> {
  return response.json().catch(() => ({}));
}

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function filenameFromDisposition(disposition: string | null, fallback: string): string {
  return disposition?.match(/filename="([^"]+)"/)?.[1] ?? fallback;
}

function saveFile(blob: Blob, filename: string): void {
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(href);
}
