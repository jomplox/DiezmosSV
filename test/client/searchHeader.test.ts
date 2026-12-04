import { describe, expect, it } from "vitest";
import { moveSearchToHeader } from "../../src/shared/searchHeader";

describe("moveSearchToHeader", () => {
  it("takes typed search text out of the request path", () => {
    expect(moveSearchToHeader(
      "/api/donors?environment=01&name=Ana%20Mar%C3%ADa&email=ana%40example.org&documentValue=0101&limit=25"
    )).toEqual({
      path: "/api/donors?environment=01&limit=25",
      search: "name=Ana+Mar%C3%ADa&email=ana%40example.org&documentValue=0101"
    });
    expect(moveSearchToHeader("/api/donations?q=delgado")).toEqual({ path: "/api/donations", search: "q=delgado" });
  });

  it("leaves a path without search text as it is", () => {
    for (const path of ["/api/documents?status=ACCEPTED&cursor=a%3Ab&limit=50", "/api/branding"]) {
      expect(moveSearchToHeader(path)).toEqual({ path, search: null });
    }
  });
});
