export const ASSET_PROPAGATION_WAIT_SECONDS: number;

export function waitForAssetPropagation(options?: {
  sleep?: (milliseconds: number) => Promise<void>;
  log?: (line: string) => void;
}): Promise<void>;
