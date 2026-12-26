import { EventEmitter } from "node:events";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runPrivateBuild as runPrivateBuildProduction } from "../../scripts/run-private-build.mjs";
import { pngBytes as generatePngBytes } from "../worker/support/rasterFixtures";

const pngBytes = Buffer.from(generatePngBytes(2, 2, { red: 20, green: 60, blue: 200 }));
const givebutterFundFixtures = { tithe: "731902", offering: "842013" } as const;
const dotenvFundFixtures = { tithe: "519753", offering: "628401" } as const;
const givebutterAboutFixture = "https://campaign.example.org/about";
const adsConversionFixture = "AW-123456789/AbCdEfGhIj_kl-mn";
const roots: string[] = [];
const runPrivateBuild = (
  options: Parameters<typeof runPrivateBuildProduction>[0]
) => runPrivateBuildProduction({
  assertProvenanceImpl: () => ({ sha: "a".repeat(40) }),
  ...options
});

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("private release builds", () => {
  it("checks release provenance before starting the build process", async () => {
    const fixture = deploymentFixture("staging");
    const { calls, spawnImpl } = recordingSpawn(0);
    const assertProvenanceImpl = vi.fn(() => {
      expect(calls).toHaveLength(0);
      return { sha: "a".repeat(40) };
    });

    await runPrivateBuild({
      target: "staging",
      env: { DIEZMOSSV_DEPLOY_CONFIG: fixture.configPath },
      repositoryRoot: fixture.repositoryRoot,
      spawnImpl,
      assertProvenanceImpl
    });

    expect(assertProvenanceImpl).toHaveBeenCalledWith(expect.objectContaining({
      target: "staging",
      repositoryRoot: fixture.repositoryRoot
    }));
    expect(calls).toHaveLength(1);
  });
  it.each(["staging", "production"] as const)(
    "builds %s while injecting only the validated public configuration into the client environment",
    async (target) => {
      const fixture = deploymentFixture(target);
      const { calls, spawnImpl } = recordingSpawn(0);
      const inheritedEnv = {
        DIEZMOSSV_DEPLOY_CONFIG: fixture.configPath,
        INHERITED_TEST_VALUE: "available-to-build",
        PATH: "/fixture/bin",
        CI: "true",
        NODE_OPTIONS: "--max-old-space-size=2048",
        npm_config_cache: "/fixture/npm-cache",
        HTTP_PROXY: "http://proxy.example.invalid",
        HTTPS_PROXY: "https://proxy.example.invalid",
        NO_PROXY: "localhost,127.0.0.1",
        NODE_EXTRA_CA_CERTS: "/fixture/extra-ca.pem",
        SSL_CERT_FILE: "/fixture/ca-bundle.pem",
        VITE_GIVEBUTTER_CAMPAIGN: "ambient-campaign-override",
        VITE_GIVEBUTTER_TITHE_FUND_ID: "ambient-tithe-override",
        VITE_GIVEBUTTER_OFFERING_FUND_ID: "ambient-offering-override",
        VITE_GIVEBUTTER_ABOUT_URL: "https://ambient.example.org/about",
        VITE_GOOGLE_ADS_DONATION_SEND_TO: "ambient-ads-override",
        VITE_PRIVATE_SENTINEL: "uppercase-private-canary",
        ViTe_MIXED_SENTINEL: "mixed-case-private-canary"
      };
      const originalEnv = { ...inheritedEnv };
      let capturedStdout = "";
      let capturedStderr = "";
      const stdoutWrite = process.stdout.write;
      const stderrWrite = process.stderr.write;
      process.stdout.write = ((chunk: string | Uint8Array) => {
        capturedStdout += String(chunk);
        return true;
      }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: string | Uint8Array) => {
        capturedStderr += String(chunk);
        return true;
      }) as typeof process.stderr.write;

      try {
        await expect(
          runPrivateBuild({
            target,
            env: inheritedEnv,
            repositoryRoot: fixture.repositoryRoot,
            spawnImpl,
            platform: "linux"
          })
        ).resolves.toBe(0);
      } finally {
        process.stdout.write = stdoutWrite;
        process.stderr.write = stderrWrite;
      }

      expect(calls).toHaveLength(1);
      const [call] = calls;
      expect(call.command).toBe("npm");
      expect(call.args).toEqual(["run", "build"]);
      expect(call.options.env.VITE_GIVEBUTTER_CAMPAIGN).toBe("campaign-fixture");
      expect(call.options.env.VITE_GIVEBUTTER_TITHE_FUND_ID).toBe(givebutterFundFixtures.tithe);
      expect(call.options.env.VITE_GIVEBUTTER_OFFERING_FUND_ID).toBe(givebutterFundFixtures.offering);
      expect(call.options.env.VITE_GIVEBUTTER_ABOUT_URL).toBe(givebutterAboutFixture);
      expect(call.options.env.VITE_GOOGLE_ADS_DONATION_SEND_TO).toBe(adsConversionFixture);
      expect(call.options.env.INHERITED_TEST_VALUE).toBe("available-to-build");
      expect(call.options.env.PATH).toBe("/fixture/bin");
      expect(call.options.env.CI).toBe("true");
      expect(call.options.env.NODE_OPTIONS).toBe("--max-old-space-size=2048");
      expect(call.options.env.npm_config_cache).toBe("/fixture/npm-cache");
      expect(call.options.env.HTTP_PROXY).toBe("http://proxy.example.invalid");
      expect(call.options.env.HTTPS_PROXY).toBe("https://proxy.example.invalid");
      expect(call.options.env.NO_PROXY).toBe("localhost,127.0.0.1");
      expect(call.options.env.NODE_EXTRA_CA_CERTS).toBe("/fixture/extra-ca.pem");
      expect(call.options.env.SSL_CERT_FILE).toBe("/fixture/ca-bundle.pem");
      expect({
        uppercase: call.options.env.VITE_PRIVATE_SENTINEL,
        mixedCase: call.options.env.ViTe_MIXED_SENTINEL
      }).toEqual({ uppercase: undefined, mixedCase: undefined });
      expect(call.options.env.DIEZMOSSV_APP_ORIGIN).toBeUndefined();
      expect(call.options.env.DIEZMOSSV_DONOR_LOGO_FILE).toBeUndefined();
      expect(call.options.env.DIEZMOSSV_OPERATOR_EMAIL).toBeUndefined();
      expect(inheritedEnv).toEqual(originalEnv);
      expect({
        stdoutContainsCampaign: capturedStdout.includes("campaign-fixture"),
        stderrContainsCampaign: capturedStderr.includes("campaign-fixture"),
        stdoutEmpty: capturedStdout.length === 0,
        stderrEmpty: capturedStderr.length === 0
      }).toEqual({
        stdoutContainsCampaign: false,
        stderrContainsCampaign: false,
        stdoutEmpty: true,
        stderrEmpty: true
      });
    }
  );

  it("shadows the optional public variables when the deploy file omits them", async () => {
    const fixture = deploymentFixture("staging");
    const configWithoutFunds = readFileSync(fixture.configPath, "utf8")
      .replace(/^VITE_GIVEBUTTER_(?:TITHE|OFFERING)_FUND_ID=.*\n/gm, "")
      .replace(/^VITE_GIVEBUTTER_ABOUT_URL=.*\n/gm, "")
      .replace(/^VITE_GOOGLE_ADS_DONATION_SEND_TO=.*\n/gm, "");
    writeFileSync(fixture.configPath, configWithoutFunds, { mode: 0o600 });
    const { calls, spawnImpl } = recordingSpawn(0);

    await expect(
      runPrivateBuild({
        target: "staging",
        env: { DIEZMOSSV_DEPLOY_CONFIG: fixture.configPath },
        repositoryRoot: fixture.repositoryRoot,
        spawnImpl,
        platform: "linux"
      })
    ).resolves.toBe(0);

    expect(calls).toHaveLength(1);
    expect(calls[0].options.env.VITE_GIVEBUTTER_TITHE_FUND_ID).toBe("");
    expect(calls[0].options.env.VITE_GIVEBUTTER_OFFERING_FUND_ID).toBe("");
    expect(calls[0].options.env.VITE_GIVEBUTTER_ABOUT_URL).toBe("");
    expect(calls[0].options.env.VITE_GOOGLE_ADS_DONATION_SEND_TO).toBe("");
  });

  it.each([
    ["staging", "missing", ""],
    ["staging", "misspelt", "VITE_GIVEBUTER_ABOUT_URL=https://campaign.example.org/about\n"],
    ["production", "missing", ""]
  ] as const)("builds %s and says the campaign link will not be shown when its key is %s", async (target, _case, setting) => {
    const fixture = deploymentFixture(target);
    const config = readFileSync(fixture.configPath, "utf8").replace(/^VITE_GIVEBUTTER_ABOUT_URL=.*\n/gm, setting);
    writeFileSync(fixture.configPath, config, { mode: 0o600 });
    const { calls, spawnImpl } = recordingSpawn(0);
    const stderrWrite = vi.spyOn(process.stderr, "write").mockReturnValue(true);

    try {
      await expect(
        runPrivateBuild({
          target,
          env: { DIEZMOSSV_DEPLOY_CONFIG: fixture.configPath },
          repositoryRoot: fixture.repositoryRoot,
          spawnImpl,
          platform: "linux"
        })
      ).resolves.toBe(0);
      expect(stderrWrite.mock.calls).toEqual([[
        `VITE_GIVEBUTTER_ABOUT_URL is not set in the private ${target} deploy config: the campaign link will not be shown.\n`
      ]]);
    } finally {
      stderrWrite.mockRestore();
    }
    expect(calls).toHaveLength(1);
  });

  it("uses an explicit Windows command interpreter with constant npm arguments", async () => {
    const fixture = deploymentFixture("staging");
    const { calls, spawnImpl } = recordingSpawn(0);
    const commandInterpreter = "C:\\Windows Tools\\System32\\cmd.exe";

    await expect(
      runPrivateBuild({
        target: "staging",
        env: {
          DIEZMOSSV_DEPLOY_CONFIG: fixture.configPath,
          ComSpec: commandInterpreter,
          VITE_GIVEBUTTER_CAMPAIGN: "ambient-campaign-override",
          ViTe_WINDOWS_PRIVATE_SENTINEL: "windows-private-canary"
        },
        repositoryRoot: fixture.repositoryRoot,
        spawnImpl,
        platform: "win32"
      })
    ).resolves.toBe(0);

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call.command).toBe(commandInterpreter);
    expect(call.args).toEqual(["/d", "/c", "npm.cmd", "run", "build"]);
    expect(call.options.shell).not.toBe(true);
    expect(call.options.env.ComSpec).toBe(commandInterpreter);
    expect(call.options.env.VITE_GIVEBUTTER_CAMPAIGN).toBe("campaign-fixture");
    expect(call.options.env.ViTe_WINDOWS_PRIVATE_SENTINEL).toBeUndefined();
    expect({
      argumentsContainCampaign: call.args.some((argument) => argument.includes("campaign-fixture")),
      argumentsContainConfigPath: call.args.some((argument) =>
        argument.includes(fixture.configPath)
      )
    }).toEqual({ argumentsContainCampaign: false, argumentsContainConfigPath: false });
  });

  it("falls back to cmd.exe when Windows ComSpec is unavailable", async () => {
    const fixture = deploymentFixture("production");
    const { calls, spawnImpl } = recordingSpawn(0);

    await expect(
      runPrivateBuild({
        target: "production",
        env: { DIEZMOSSV_DEPLOY_CONFIG: fixture.configPath },
        repositoryRoot: fixture.repositoryRoot,
        spawnImpl,
        platform: "win32"
      })
    ).resolves.toBe(0);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      command: "cmd.exe",
      args: ["/d", "/c", "npm.cmd", "run", "build"]
    });
    expect(calls[0].options.shell).not.toBe(true);
  });

  it.each(["staging", "production"] as const)(
    "keeps inherited Vite canaries out of a disposable %s bundle",
    async (target) => {
      const fixture = disposableViteFixture(target);
      const canaryName = "VITE_PRIVATE_BUNDLE_CANARY";
      const canaryValue = "private-bundle-canary-value";

      await expect(
        runPrivateBuild({
          target,
          env: {
            ...process.env,
            DIEZMOSSV_DEPLOY_CONFIG: fixture.configPath,
            VITE_GIVEBUTTER_CAMPAIGN: "ambient-campaign-override",
            VITE_GIVEBUTTER_TITHE_FUND_ID: "ambient-tithe-override",
            VITE_GIVEBUTTER_OFFERING_FUND_ID: "ambient-offering-override",
            [canaryName]: canaryValue
          },
          repositoryRoot: fixture.repositoryRoot
        })
      ).resolves.toBe(0);

      const bundle = readTextTree(join(fixture.repositoryRoot, "dist"));
      expect({
        approvedCampaignPresent: bundle.includes("campaign-fixture"),
        approvedTitheFundPresent: bundle.includes(givebutterFundFixtures.tithe),
        approvedOfferingFundPresent: bundle.includes(givebutterFundFixtures.offering),
        canaryNamePresent: bundle.includes(canaryName),
        canaryValuePresent: bundle.includes(canaryValue)
      }).toEqual({
        approvedCampaignPresent: true,
        approvedTitheFundPresent: true,
        approvedOfferingFundPresent: true,
        canaryNamePresent: false,
        canaryValuePresent: false
      });
    }
  );

  it.each(["staging", "production"] as const)(
    "keeps repository dotenv canaries out of a disposable %s bundle",
    async (target) => {
      const fixture = disposableViteFixture(target);
      const canaryName = "VITE_PRIVATE_DOTENV_CANARY";
      const canaryValue = "private-dotenv-canary-value";
      writeFileSync(
        join(fixture.repositoryRoot, ".env"),
        `${canaryName}=${canaryValue}\n`
      );

      await expect(
        runPrivateBuild({
          target,
          env: {
            ...process.env,
            DIEZMOSSV_DEPLOY_CONFIG: fixture.configPath
          },
          repositoryRoot: fixture.repositoryRoot
        })
      ).resolves.toBe(0);

      const bundle = readTextTree(join(fixture.repositoryRoot, "dist"));
      expect({
        approvedCampaignPresent: bundle.includes("campaign-fixture"),
        canaryNamePresent: bundle.includes(canaryName),
        canaryValuePresent: bundle.includes(canaryValue)
      }).toEqual({
        approvedCampaignPresent: true,
        canaryNamePresent: false,
        canaryValuePresent: false
      });
    }
  );

  it("keeps ambient and repository dotenv fund mappings out of an unconfigured staging bundle", async () => {
    const fixture = disposableViteFixture("staging");
    const configWithoutFunds = readFileSync(fixture.configPath, "utf8")
      .replace(/^VITE_GIVEBUTTER_(?:TITHE|OFFERING)_FUND_ID=.*\n/gm, "");
    writeFileSync(fixture.configPath, configWithoutFunds, { mode: 0o600 });
    writeFileSync(
      join(fixture.repositoryRoot, ".env"),
      [
        `VITE_GIVEBUTTER_TITHE_FUND_ID=${dotenvFundFixtures.tithe}`,
        `VITE_GIVEBUTTER_OFFERING_FUND_ID=${dotenvFundFixtures.offering}`,
        ""
      ].join("\n")
    );
    const ambientFunds = {
      tithe: "ambient-unvalidated-tithe",
      offering: "ambient-unvalidated-offering"
    } as const;

    await expect(
      runPrivateBuild({
        target: "staging",
        env: {
          ...process.env,
          DIEZMOSSV_DEPLOY_CONFIG: fixture.configPath,
          VITE_GIVEBUTTER_TITHE_FUND_ID: ambientFunds.tithe,
          VITE_GIVEBUTTER_OFFERING_FUND_ID: ambientFunds.offering
        },
        repositoryRoot: fixture.repositoryRoot
      })
    ).resolves.toBe(0);

    const bundle = readTextTree(join(fixture.repositoryRoot, "dist"));
    expect({
      approvedCampaignPresent: bundle.includes("campaign-fixture"),
      ambientTithePresent: bundle.includes(ambientFunds.tithe),
      ambientOfferingPresent: bundle.includes(ambientFunds.offering),
      dotenvTithePresent: bundle.includes(dotenvFundFixtures.tithe),
      dotenvOfferingPresent: bundle.includes(dotenvFundFixtures.offering)
    }).toEqual({
      approvedCampaignPresent: true,
      ambientTithePresent: false,
      ambientOfferingPresent: false,
      dotenvTithePresent: false,
      dotenvOfferingPresent: false
    });
  });

  it.each(["linux", "win32"] as const)(
    "returns a non-zero %s build exit status",
    async (platform) => {
      const fixture = deploymentFixture("staging");
      const { spawnImpl } = recordingSpawn(17);

      await expect(
        runPrivateBuild({
          target: "staging",
          env: { DIEZMOSSV_DEPLOY_CONFIG: fixture.configPath },
          repositoryRoot: fixture.repositoryRoot,
          spawnImpl,
          platform
        })
      ).resolves.toBe(17);
    }
  );

  it.each(["linux", "win32"] as const)(
    "returns the conventional exit status when the %s build is terminated by a signal",
    async (platform) => {
      const fixture = deploymentFixture("staging");
      const { spawnImpl } = recordingSpawn(null, "SIGTERM");

      await expect(
        runPrivateBuild({
          target: "staging",
          env: { DIEZMOSSV_DEPLOY_CONFIG: fixture.configPath },
          repositoryRoot: fixture.repositoryRoot,
          spawnImpl,
          platform
        })
      ).resolves.toBe(143);
    }
  );
});

interface Fixture {
  repositoryRoot: string;
  configPath: string;
}

function deploymentFixture(target: "staging" | "production"): Fixture {
  const repositoryRoot = temporaryRoot("diezmos-private-build-repository-");
  const privateRoot = temporaryRoot("diezmos-private-build-config-");
  mkdirSync(join(repositoryRoot, "scripts"));
  const logoPath = join(privateRoot, "logo.png");
  writeFileSync(logoPath, pngBytes, { mode: 0o600 });
  chmodSync(logoPath, 0o600);
  const configPath = join(privateRoot, `${target}.env`);
  writeFileSync(
    configPath,
    [
      `DIEZMOSSV_DEPLOY_TARGET=${target}`,
      `DIEZMOSSV_WORKER_NAME=diezmos-sv-${target}`,
      "DIEZMOSSV_GITHUB_REPOSITORY=jomplox/DiezmosSV",
      "DIEZMOSSV_CLOUDFLARE_ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      `DIEZMOSSV_APP_ENV=${target}`,
      `DIEZMOSSV_D1_DATABASE_NAME=diezmos-sv-${target}-db`,
      `DIEZMOSSV_D1_DATABASE_ID=${target === "staging" ? "11111111-1111-1111-1111-111111111111" : "22222222-2222-2222-2222-222222222222"}`,
      `DIEZMOSSV_R2_BUCKET_NAME=diezmos-sv-${target}-archive`,
      `DIEZMOSSV_QUEUE_NAME=diezmos-sv-${target}-issuance`,
      `DIEZMOSSV_QUEUE_DLQ_NAME=diezmos-sv-${target}-issuance-dlq`,
      "DIEZMOSSV_WORKERS_DEV=true",
      "VITE_GIVEBUTTER_CAMPAIGN=campaign-fixture",
      `VITE_GIVEBUTTER_TITHE_FUND_ID=${givebutterFundFixtures.tithe}`,
      `VITE_GIVEBUTTER_OFFERING_FUND_ID=${givebutterFundFixtures.offering}`,
      `VITE_GIVEBUTTER_ABOUT_URL=${givebutterAboutFixture}`,
      `VITE_GOOGLE_ADS_DONATION_SEND_TO=${adsConversionFixture}`,
      `DIEZMOSSV_APP_ORIGIN=https://${target}.example.invalid`,
      `DIEZMOSSV_DONOR_LOGO_FILE=${logoPath}`,
      ""
    ].join("\n"),
    { mode: 0o600 }
  );
  chmodSync(configPath, 0o600);
  return { repositoryRoot, configPath };
}

function disposableViteFixture(target: "staging" | "production"): Fixture {
  const fixture = deploymentFixture(target);
  mkdirSync(join(fixture.repositoryRoot, "src"));
  symlinkSync(
    join(process.cwd(), "node_modules"),
    join(fixture.repositoryRoot, "node_modules"),
    "dir"
  );
  writeFileSync(
    join(fixture.repositoryRoot, "package.json"),
    JSON.stringify({ private: true, type: "module", scripts: { build: "vite build" } })
  );
  writeFileSync(
    join(fixture.repositoryRoot, "index.html"),
    '<div id="app"></div><script type="module" src="/src/main.js"></script>\n'
  );
  writeFileSync(
    join(fixture.repositoryRoot, "vite.config.mjs"),
    [
      'import { defineConfig } from "vite";',
      "export default defineConfig({",
      '  envDir: process.env.DIEZMOSSV_PRIVATE_BUILD === "1" ? false : undefined',
      "});",
      ""
    ].join("\n")
  );
  writeFileSync(
    join(fixture.repositoryRoot, "src", "main.js"),
    [
      "globalThis.__PRIVATE_BUILD_ENV__ = {",
      "  campaign: import.meta.env.VITE_GIVEBUTTER_CAMPAIGN,",
      "  titheFund: import.meta.env.VITE_GIVEBUTTER_TITHE_FUND_ID,",
      "  offeringFund: import.meta.env.VITE_GIVEBUTTER_OFFERING_FUND_ID,",
      "  snapshot: import.meta.env",
      "};",
      ""
    ].join("\n")
  );
  return fixture;
}

function readTextTree(root: string): string {
  return readdirSync(root, { withFileTypes: true })
    .map((entry) => {
      const path = join(root, entry.name);
      return entry.isDirectory() ? readTextTree(path) : readFileSync(path, "utf8");
    })
    .join("\n");
}

function recordingSpawn(exitCode: number | null, signal: NodeJS.Signals | null = null) {
  const calls: Array<{
    command: string;
    args: string[];
    options: {
      env: Record<string, string | undefined>;
      shell?: boolean;
    };
  }> = [];
  const spawnImpl = ((command: string, args: string[], options: {
    env: Record<string, string | undefined>;
    shell?: boolean;
  }) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("close", exitCode, signal));
    return child;
  }) as unknown as typeof import("node:child_process").spawn;
  return { calls, spawnImpl };
}

function temporaryRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}
