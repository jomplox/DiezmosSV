// Text an operator types into an admin search or filter box (a donor's name, e-mail or
// document number) travels in this request header so it never becomes part of a URL, where
// request logs, browser history and Content-Security-Policy reports would record it.
export const SEARCH_HEADER = "X-Search";

// Query parameters that carry typed search text. The worker refuses them in a URL.
export const SEARCH_FIELDS = ["q", "name", "email", "documentValue"] as const;

// Splits a request path into the path without its search fields and the header value that
// carries them, form-encoded so accents stay header-safe. `search` is null when there is none.
export function moveSearchToHeader(path: string): { path: string; search: string | null } {
  const queryStart = path.indexOf("?");
  if (queryStart === -1) return { path, search: null };
  const params = new URLSearchParams(path.slice(queryStart + 1));
  const search = new URLSearchParams();
  for (const field of SEARCH_FIELDS) {
    for (const value of params.getAll(field)) search.append(field, value);
    params.delete(field);
  }
  const header = search.toString();
  if (!header) return { path, search: null };
  const rest = params.toString();
  return { path: `${path.slice(0, queryStart)}${rest ? `?${rest}` : ""}`, search: header };
}
