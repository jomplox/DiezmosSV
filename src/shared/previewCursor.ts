// The statement previews page by donor key, which is the donor's e-mail when there is one.
// The cursor travels in this request header so it never becomes part of a URL, where request
// logs, browser history and Content-Security-Policy reports would record it.
export const PREVIEW_CURSOR_HEADER = "X-Preview-After";

// Percent-encoded because a header value cannot carry a donor name with accents.
export function encodePreviewCursor(cursor: string): string {
  return encodeURIComponent(cursor);
}

export function decodePreviewCursor(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}
