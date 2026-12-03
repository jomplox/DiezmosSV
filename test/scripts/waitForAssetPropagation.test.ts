import { describe, expect, it } from "vitest";
import {
  ASSET_PROPAGATION_WAIT_SECONDS,
  waitForAssetPropagation
} from "../../scripts/wait-for-asset-propagation.mjs";

describe("asset propagation wait", () => {
  it("holds the release longer than Cloudflare's 60-second edge cache", async () => {
    const slept: number[] = [];
    const lines: string[] = [];

    await waitForAssetPropagation({
      sleep: async (milliseconds) => {
        slept.push(milliseconds);
      },
      log: (line) => lines.push(line)
    });

    expect(slept).toEqual([ASSET_PROPAGATION_WAIT_SECONDS * 1000]);
    expect(ASSET_PROPAGATION_WAIT_SECONDS).toBeGreaterThan(60);
    expect(lines.join("\n")).toContain(`${ASSET_PROPAGATION_WAIT_SECONDS} s`);
  });
});
