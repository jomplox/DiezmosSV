import { pathToFileURL } from "node:url";

// Cloudflare keeps static assets in an eventually consistent store. A newly uploaded file can
// take 60 seconds or more to become readable at other edge locations, and a "not found" read
// is cached there for 60 seconds. A release that goes live sooner answers requests for its
// new files with an empty 500, so the deploy scripts upload first and wait here.
export const ASSET_PROPAGATION_WAIT_SECONDS = 120;

export async function waitForAssetPropagation({
  sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  log = (line) => process.stdout.write(`${line}\n`)
} = {}) {
  log(
    `Waiting ${ASSET_PROPAGATION_WAIT_SECONDS} s for the uploaded assets to reach Cloudflare's edge before going live.`
  );
  await sleep(ASSET_PROPAGATION_WAIT_SECONDS * 1000);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await waitForAssetPropagation();
}
