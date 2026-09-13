import { readFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it } from "vitest";
import YAML from "yaml";

interface WorkflowStep {
  name?: string;
  uses?: string;
  run?: string;
}

interface WorkflowJob {
  needs?: string | string[];
  environment?: string;
  permissions?: Record<string, string>;
  strategy?: {
    matrix?: {
      include?: Array<{ target?: string; runner?: string }>;
    };
  };
  steps?: WorkflowStep[];
}

interface WorkflowDocument {
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  concurrency?: {
    group?: string;
    "cancel-in-progress"?: boolean | string;
  };
  jobs: Record<string, WorkflowJob>;
}

async function workflow(fileName: string) {
  return YAML.parse(
    await readFile(path.resolve(".github/workflows", fileName), "utf8"),
  ) as WorkflowDocument;
}

function actionReferences(document: WorkflowDocument) {
  return Object.values(document.jobs).flatMap((job) =>
    (job.steps ?? []).flatMap((step) => (step.uses ? [step.uses] : [])),
  );
}

function jobRuns(job: WorkflowJob) {
  return (job.steps ?? []).flatMap((step) => (step.run ? [step.run] : []));
}

describe("GitHub Actions policy", () => {
  it("pins every action to a full immutable commit SHA", async () => {
    const documents = await Promise.all([workflow("ci.yml"), workflow("release.yml")]);
    const references = documents.flatMap(actionReferences);
    expect(references.length).toBeGreaterThan(0);
    for (const reference of references) {
      expect(reference).toMatch(/^[^@\s]+@[a-f0-9]{40}$/);
    }
  });

  it("keeps pull-request CI secret-free, read-only, and cancellable only for PRs", async () => {
    const source = await readFile(
      path.resolve(".github/workflows/ci.yml"),
      "utf8",
    );
    const ci = YAML.parse(source) as WorkflowDocument;
    expect(ci.on).toHaveProperty("pull_request");
    expect(ci.on).not.toHaveProperty("pull_request_target");
    expect(source).not.toContain("secrets.");
    expect(ci.permissions).toEqual({ contents: "read" });
    expect(ci.concurrency?.["cancel-in-progress"]).toBe(
      "${{ github.event_name == 'pull_request' }}",
    );
    for (const job of Object.values(ci.jobs)) {
      expect(job.permissions ?? { contents: "read" }).toEqual({
        contents: "read",
      });
    }
  });

  it("uses exactly the three native runner and architecture pairs", async () => {
    const expected = [
      { target: "darwin-arm64", runner: "macos-15" },
      { target: "darwin-x64", runner: "macos-15-intel" },
      { target: "win32-x64", runner: "windows-2025" },
    ];
    for (const document of await Promise.all([
      workflow("ci.yml"),
      workflow("release.yml"),
    ])) {
      expect(document.jobs["native-package"]?.strategy?.matrix?.include).toEqual(
        expected,
      );
      expect(jobRuns(document.jobs["native-package"]!).join("\n")).toContain(
        "scripts/smoke-packaged.mjs",
      );
    }
  });

  it("grants write permission only to the environment-gated draft job", async () => {
    const release = await workflow("release.yml");
    expect(release.permissions).toEqual({ contents: "read" });
    expect(release.concurrency?.["cancel-in-progress"]).toBe(false);

    for (const [jobName, job] of Object.entries(release.jobs)) {
      const writePermissions = Object.entries(job.permissions ?? {}).filter(
        ([, access]) => access === "write",
      );
      if (jobName === "attest") {
        expect(writePermissions.map(([permission]) => permission).sort()).toEqual([
          "attestations",
          "id-token",
        ]);
      } else if (jobName === "verified-draft") {
        expect(writePermissions).toEqual([["contents", "write"]]);
        expect(job.environment).toBe("release-preview");
      } else {
        expect(writePermissions).toEqual([]);
      }
    }

    const draftNeeds = release.jobs["verified-draft"]?.needs;
    expect(draftNeeds).toEqual([
      "candidate-gate",
      "native-package",
      "aggregate",
      "attest",
    ]);
    const draftCommands = jobRuns(release.jobs["verified-draft"]!).join("\n");
    expect(draftCommands).toContain("--draft");
    expect(draftCommands).toContain("--prerelease");
    expect(draftCommands).toContain("--latest=false");
    expect(draftCommands).toContain("This is a public preview.");
    expect(draftCommands).toContain("Before installing");
    expect(draftCommands).not.toContain("before publishing this draft");
    expect(draftCommands).not.toMatch(/--draft=false|--prerelease=false/);
  });

  it("rejects release tags before dependency setup and never references credentials", async () => {
    const source = await readFile(
      path.resolve(".github/workflows/release.yml"),
      "utf8",
    );
    const release = YAML.parse(source) as WorkflowDocument;
    expect(release.on.push).toEqual({ tags: ["v*"] });
    expect(source).not.toContain("secrets.");
    const gateSteps = release.jobs["candidate-gate"]?.steps ?? [];
    const policyIndex = gateSteps.findIndex((step) =>
      step.run?.includes("verify-release-tag-policy.mjs"),
    );
    const installIndex = gateSteps.findIndex((step) => step.run === "npm ci");
    expect(policyIndex).toBeGreaterThanOrEqual(0);
    expect(policyIndex).toBeLessThan(installIndex);
  });

  it("configures weekly npm and Actions dependency updates", async () => {
    const document = YAML.parse(
      await readFile(path.resolve(".github/dependabot.yml"), "utf8"),
    ) as {
      version: number;
      updates: Array<{
        "package-ecosystem": string;
        schedule: { interval: string };
      }>;
    };
    expect(document.version).toBe(2);
    expect(
      document.updates.map((entry) => [
        entry["package-ecosystem"],
        entry.schedule.interval,
      ]),
    ).toEqual([
      ["npm", "weekly"],
      ["github-actions", "weekly"],
    ]);
  });
});
