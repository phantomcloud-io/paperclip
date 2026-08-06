import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  ConfigurationIncompleteFailure,
  WorkspaceValidationFailure,
  ensureManagedProjectWorkspace,
} from "../services/heartbeat.js";
import { ManagedCheckoutError } from "../services/github-managed-checkout.js";
import { resolveManagedProjectWorkspaceDir } from "../home-paths.js";

const ORIGINAL_HOME = process.env.PAPERCLIP_HOME;
let home: string;

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "mc-home-"));
  process.env.PAPERCLIP_HOME = home;
});

afterAll(async () => {
  if (ORIGINAL_HOME === undefined) delete process.env.PAPERCLIP_HOME;
  else process.env.PAPERCLIP_HOME = ORIGINAL_HOME;
  await fs.rm(home, { recursive: true, force: true });
});

const COMPANY = "company-1";
const PROJECT = "project-1";
const REPO = "https://github.com/PhantomOrganization/webapp";

function targetDir() {
  return resolveManagedProjectWorkspaceDir({ companyId: COMPANY, projectId: PROJECT, repoName: "webapp" });
}

afterEach(async () => {
  await fs.rm(targetDir(), { recursive: true, force: true }).catch(() => {});
});

describe("ensureManagedProjectWorkspace fail-closed mapping", () => {
  it("maps credentials_required to a ConfigurationIncompleteFailure (blocked, routed to human)", async () => {
    const err = await ensureManagedProjectWorkspace({
      companyId: COMPANY,
      projectId: PROJECT,
      repoUrl: REPO,
      resolveToken: async () => null,
      prepareCheckout: async () => {
        throw new ManagedCheckoutError("credentials_required", "no creds connected", { repoUrl: REPO, hadToken: false });
      },
    })
      .then(() => null)
      .catch((e) => e);

    expect(err).toBeInstanceOf(ConfigurationIncompleteFailure);
    expect((err as ConfigurationIncompleteFailure).resultJson).toMatchObject({
      managedCheckout: { reason: "credentials_required", companyId: COMPANY, projectId: PROJECT },
    });
  });

  it("maps clone_failed / ref_unavailable to a WorkspaceValidationFailure", async () => {
    for (const kind of ["clone_failed", "ref_unavailable"] as const) {
      const err = await ensureManagedProjectWorkspace({
        companyId: COMPANY,
        projectId: PROJECT,
        repoUrl: REPO,
        resolveToken: async () => "ghs_token",
        prepareCheckout: async () => {
          throw new ManagedCheckoutError(kind, `${kind} happened`, { repoUrl: REPO });
        },
      })
        .then(() => null)
        .catch((e) => e);
      expect(err, kind).toBeInstanceOf(WorkspaceValidationFailure);
      expect((err as WorkspaceValidationFailure).resultJson).toMatchObject({
        managedCheckout: { reason: kind },
      });
    }
  });

  it("removes the partial checkout on failure so no stale workspace is left behind", async () => {
    await ensureManagedProjectWorkspace({
      companyId: COMPANY,
      projectId: PROJECT,
      repoUrl: REPO,
      resolveToken: async () => "ghs_token",
      prepareCheckout: async ({ cwd }) => {
        // Simulate a partial clone that left files behind before failing.
        await fs.mkdir(cwd, { recursive: true });
        await fs.writeFile(path.join(cwd, "partial"), "x");
        throw new ManagedCheckoutError("clone_failed", "boom", {});
      },
    }).catch(() => {});

    const exists = await fs
      .stat(targetDir())
      .then(() => true)
      .catch(() => false);
    expect(exists).toBe(false);
  });

  it("throws rather than returning a fallback workspace when a required clone fails", async () => {
    const result = await ensureManagedProjectWorkspace({
      companyId: COMPANY,
      projectId: PROJECT,
      repoUrl: REPO,
      resolveToken: async () => null,
      prepareCheckout: async () => {
        throw new ManagedCheckoutError("credentials_required", "no creds", {});
      },
    })
      .then((value) => ({ returned: value }))
      .catch((e) => ({ threw: e }));

    expect("threw" in result).toBe(true);
    expect("returned" in result).toBe(false);
  });

  it("only resolves a token for github https URLs", async () => {
    let tokenCalls = 0;
    await ensureManagedProjectWorkspace({
      companyId: COMPANY,
      projectId: PROJECT,
      repoUrl: "https://gitlab.com/acme/widget.git",
      resolveToken: async () => {
        tokenCalls += 1;
        return "ghs_token";
      },
      prepareCheckout: async ({ cwd, token }) => {
        expect(token).toBeNull();
        await fs.mkdir(cwd, { recursive: true });
        await fs.mkdir(path.join(cwd, ".git"), { recursive: true });
      },
    });
    expect(tokenCalls).toBe(0);
  });

  it("passes the resolved token and repoRef through for github https URLs", async () => {
    let seenToken: string | null = null;
    let seenRef: string | null | undefined;
    await ensureManagedProjectWorkspace({
      companyId: COMPANY,
      projectId: PROJECT,
      repoUrl: REPO,
      repoRef: "release/9",
      resolveToken: async () => "ghs_installation",
      prepareCheckout: async ({ cwd, token, repoRef }) => {
        seenToken = token;
        seenRef = repoRef;
        await fs.mkdir(cwd, { recursive: true });
        await fs.mkdir(path.join(cwd, ".git"), { recursive: true });
      },
    });
    expect(seenToken).toBe("ghs_installation");
    expect(seenRef).toBe("release/9");
  });
});
