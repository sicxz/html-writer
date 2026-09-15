import { readFile } from "node:fs/promises";
import path from "node:path";

import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";

// The audit gate is ordinary Node ESM so tests exercise the same parser and
// policy evaluator used by release workflows.
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as auditBuildModule from "../scripts/audit-build.mjs";

const { evaluateBuildAudit } = auditBuildModule;
const severities = ["info", "low", "moderate", "high", "critical"] as const;
type Severity = (typeof severities)[number];

interface VulnerabilityFixture {
  severity: Severity;
  via: Array<string | Record<string, unknown>>;
  nodes: string[];
}

function vulnerability(
  severity: Severity,
  advisory = "GHSA-jmr9-qjv8-65gv",
  nodes = ["node_modules/extract-zip"],
): VulnerabilityFixture {
  return {
    severity,
    via: [
      {
        source: 1234,
        name: "fixture-package",
        dependency: "fixture-package",
        title: "Fixture advisory",
        url: `https://github.com/advisories/${advisory}`,
        severity,
      },
    ],
    nodes,
  };
}

function indirectVulnerability(
  severity: Severity,
  via: string[],
  node: string,
): VulnerabilityFixture {
  return { severity, via, nodes: [node] };
}

function auditReport(
  vulnerabilities: Record<string, VulnerabilityFixture> = {},
) {
  const counts: Record<Severity | "total", number> = {
    info: 0,
    low: 0,
    moderate: 0,
    high: 0,
    critical: 0,
    total: 0,
  };
  for (const entry of Object.values(vulnerabilities)) {
    counts[entry.severity] += 1;
    counts.total += 1;
  }
  return {
    auditReportVersion: 2,
    vulnerabilities,
    metadata: {
      vulnerabilities: counts,
      dependencies: {
        prod: 0,
        dev: 1,
        optional: 0,
        peer: 0,
        peerOptional: 0,
        total: 1,
      },
    },
  };
}

function auditExecution(
  report: unknown,
  status: number | null,
  overrides: Record<string, unknown> = {},
) {
  return {
    status,
    signal: null,
    stdout: JSON.stringify(report),
    stderr: "",
    ...overrides,
  };
}

function exceptionDocument(
  entries: Array<Record<string, unknown>> = [],
) {
  return { schemaVersion: 2, exceptions: entries };
}

const fixtureGraphSha256 =
  "2d85fc0e5c47c7db1a46ebf850914a087df4222add1fd98a76cc2a2110b690ab";

function lockfileFor(
  packageName = "extract-zip",
  {
    targetFlags = { dev: true },
    extraPackages = {},
    rootDependencies = {},
    rootDevDependencies = { "fixture-builder": "1.0.0" },
  }: {
    targetFlags?: Record<string, boolean>;
    extraPackages?: Record<string, unknown>;
    rootDependencies?: Record<string, string>;
    rootDevDependencies?: Record<string, string>;
  } = {},
) {
  return {
    name: "fixture-project",
    version: "1.0.0",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": {
        name: "fixture-project",
        version: "1.0.0",
        dependencies: rootDependencies,
        devDependencies: rootDevDependencies,
      },
      "node_modules/fixture-builder": {
        version: "1.0.0",
        resolved: "https://registry.example/fixture-builder-1.0.0.tgz",
        integrity: "sha512-fixture-builder",
        dependencies: { [packageName]: "2.0.1" },
        dev: true,
      },
      [`node_modules/${packageName}`]: {
        version: "2.0.1",
        resolved: `https://registry.example/${packageName}-2.0.1.tgz`,
        integrity: `sha512-${packageName}`,
        ...targetFlags,
      },
      ...extraPackages,
    },
  };
}

function exceptionFor(
  packageName: string,
  advisory: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    advisory,
    package: packageName,
    dependencyPath: [
      {
        name: "fixture-builder",
        version: "1.0.0",
        selector: "1.0.0",
        relationship: "devDependency",
      },
      {
        name: packageName,
        version: "2.0.1",
        selector: "2.0.1",
        relationship: "dependency",
      },
    ],
    lockfileNode: `node_modules/${packageName}`,
    lockfileFlags: {
      dev: true,
      optional: false,
      devOptional: false,
      peer: false,
    },
    lockfileGraphSha256: fixtureGraphSha256,
    reachability: "Fixture reachability",
    compensatingControl: "Fixture compensating control",
    owner: "Fixture owner",
    upstream: "https://example.com/upstream",
    expiresOn: "2026-12-31",
    ...overrides,
  };
}

function evaluationOptions(lockfile = lockfileFor()) {
  return { today: "2026-09-12", lockfile };
}

describe("build audit gate", () => {
  it("accepts a structurally complete clean status-zero report", () => {
    const result = evaluateBuildAudit(
      auditExecution(auditReport(), 0),
      exceptionDocument(),
      evaluationOptions(),
    );

    expect(result.admitted).toEqual([]);
    expect(result.unapproved).toEqual([]);
  });

  it("accepts a high advisory only when the current exception policy admits it", () => {
    const advisory = "GHSA-jmr9-qjv8-65gv";
    const packageName = "extract-zip";
    const result = evaluateBuildAudit(
      auditExecution(
        auditReport({ [packageName]: vulnerability("high", advisory) }),
        1,
      ),
      exceptionDocument([exceptionFor(packageName, advisory)]),
      evaluationOptions(),
    );

    expect(result.admitted).toEqual([
      expect.objectContaining({ packageName, advisory, severity: "high" }),
    ]);
    expect(result.unapproved).toEqual([]);
  });

  it("keeps all four checked-in exceptions bound to the current lockfile graph", async () => {
    const [schema, exceptionPolicy, lockfile] = await Promise.all(
      [
        "../config/build-audit-exceptions.schema.json",
        "../config/build-audit-exceptions.json",
        "../package-lock.json",
      ].map(async (relativePath) =>
        JSON.parse(
          await readFile(path.resolve("tests", relativePath), "utf8"),
        ),
      ),
    );
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats(ajv);
    const validate = ajv.compile(schema);

    expect(validate(exceptionPolicy)).toBe(true);
    expect(validate.errors).toBeNull();
    expect(exceptionPolicy.exceptions).toHaveLength(4);
    for (const exception of exceptionPolicy.exceptions) {
      const result = evaluateBuildAudit(
        auditExecution(
          auditReport({
            [exception.package]: vulnerability(
              "high",
              exception.advisory,
              [exception.lockfileNode],
            ),
          }),
          1,
        ),
        exceptionPolicy,
        { today: "2026-09-13", lockfile },
      );

      expect(result.unapproved).toEqual([]);
      expect(result.admitted).toEqual([
        expect.objectContaining({
          advisory: exception.advisory,
          packageName: exception.package,
        }),
      ]);
    }
  });

  it("blocks a high advisory without a current exception", () => {
    const result = evaluateBuildAudit(
      auditExecution(
        auditReport({
          "unapproved-package": vulnerability(
            "critical",
            "GHSA-1111-2222-3333",
          ),
        }),
        1,
      ),
      exceptionDocument(),
      evaluationOptions(),
    );

    expect(result.unapproved).toEqual([
      expect.objectContaining({
        packageName: "unapproved-package",
        advisory: "GHSA-1111-2222-3333",
        severity: "critical",
      }),
    ]);
  });

  it("accepts a high wrapper only when it resolves to an approved leaf advisory", () => {
    const advisory = "GHSA-jmr9-qjv8-65gv";
    const packageName = "extract-zip";
    const result = evaluateBuildAudit(
      auditExecution(
        auditReport({
          "fixture-wrapper": indirectVulnerability(
            "high",
            [packageName],
            "node_modules/fixture-wrapper",
          ),
          [packageName]: vulnerability("high", advisory),
        }),
        1,
      ),
      exceptionDocument([exceptionFor(packageName, advisory)]),
      evaluationOptions(),
    );

    expect(result.unapproved).toEqual([]);
    expect(result.admitted).toEqual([
      expect.objectContaining({ packageName, advisory }),
    ]);
  });

  it("accepts a critical wrapper that resolves to an approved critical leaf", () => {
    const advisory = "GHSA-jmr9-qjv8-65gv";
    const packageName = "extract-zip";
    const result = evaluateBuildAudit(
      auditExecution(
        auditReport({
          "fixture-wrapper": indirectVulnerability(
            "critical",
            [packageName],
            "node_modules/fixture-wrapper",
          ),
          [packageName]: vulnerability("critical", advisory),
        }),
        1,
      ),
      exceptionDocument([exceptionFor(packageName, advisory)]),
      evaluationOptions(),
    );

    expect(result.unapproved).toEqual([]);
    expect(result.admitted).toEqual([
      expect.objectContaining({
        packageName,
        advisory,
        severity: "critical",
      }),
    ]);
  });

  it("does not let a wrapper exception stand in for its affected leaf node", () => {
    const advisory = "GHSA-jmr9-qjv8-65gv";
    const wrapper = "fixture-wrapper";
    const leaf = "extract-zip";
    const result = evaluateBuildAudit(
      auditExecution(
        auditReport({
          [wrapper]: indirectVulnerability(
            "high",
            [leaf],
            `node_modules/${wrapper}`,
          ),
          [leaf]: vulnerability("high", advisory),
        }),
        1,
      ),
      exceptionDocument([
        exceptionFor(wrapper, advisory, {
          lockfileGraphSha256:
            "d85427534fd720c689426a88c4426ac1feacea571b12478062da45108a608f94",
        }),
      ]),
      evaluationOptions(lockfileFor(wrapper)),
    );

    expect(result.unapproved).toEqual([
      expect.objectContaining({
        packageName: leaf,
        advisory,
        reason: "no current exception",
      }),
    ]);
  });

  it("accepts mixed wrapper references when its maximum leaf severity matches", () => {
    const advisory = "GHSA-jmr9-qjv8-65gv";
    const packageName = "extract-zip";
    const result = evaluateBuildAudit(
      auditExecution(
        auditReport({
          "fixture-wrapper": indirectVulnerability(
            "high",
            [packageName, "moderate-leaf"],
            "node_modules/fixture-wrapper",
          ),
          [packageName]: vulnerability("high", advisory),
          "moderate-leaf": vulnerability(
            "moderate",
            "GHSA-1111-2222-3333",
            ["node_modules/moderate-leaf"],
          ),
        }),
        1,
      ),
      exceptionDocument([exceptionFor(packageName, advisory)]),
      evaluationOptions(),
    );

    expect(result.unapproved).toEqual([]);
    expect(result.admitted).toEqual([
      expect.objectContaining({ packageName, advisory }),
    ]);
  });

  it("rejects a high wrapper whose string via reference is missing", () => {
    expect(() =>
      evaluateBuildAudit(
        auditExecution(
          auditReport({
            "fixture-wrapper": indirectVulnerability(
              "high",
              ["missing-leaf"],
              "node_modules/fixture-wrapper",
            ),
          }),
          1,
        ),
        exceptionDocument(),
        evaluationOptions(),
      ),
    ).toThrow(/missing vulnerability reference/i);
  });

  it("rejects cycles in string via references", () => {
    expect(() =>
      evaluateBuildAudit(
        auditExecution(
          auditReport({
            "fixture-a": indirectVulnerability(
              "high",
              ["fixture-b"],
              "node_modules/fixture-a",
            ),
            "fixture-b": indirectVulnerability(
              "high",
              ["fixture-a"],
              "node_modules/fixture-b",
            ),
          }),
          1,
        ),
        exceptionDocument(),
        evaluationOptions(),
      ),
    ).toThrow(/cycle/i);
  });

  it("rejects an aggregate severity higher than all reachable advisories", () => {
    expect(() =>
      evaluateBuildAudit(
        auditExecution(
          auditReport({
            "fixture-wrapper": indirectVulnerability(
              "high",
              ["moderate-leaf"],
              "node_modules/fixture-wrapper",
            ),
            "moderate-leaf": vulnerability(
              "moderate",
              "GHSA-1111-2222-3333",
              ["node_modules/moderate-leaf"],
            ),
          }),
          1,
        ),
        exceptionDocument(),
        evaluationOptions(),
      ),
    ).toThrow(/severity does not match/i);
  });

  it("rejects a critical wrapper that resolves only to a high advisory", () => {
    expect(() =>
      evaluateBuildAudit(
        auditExecution(
          auditReport({
            "fixture-wrapper": indirectVulnerability(
              "critical",
              ["high-leaf"],
              "node_modules/fixture-wrapper",
            ),
            "high-leaf": vulnerability(
              "high",
              "GHSA-1111-2222-3333",
              ["node_modules/high-leaf"],
            ),
          }),
          1,
        ),
        exceptionDocument(),
        evaluationOptions(),
      ),
    ).toThrow(/severity does not match/i);
  });

  it("rejects a high vulnerability with no advisory source", () => {
    expect(() =>
      evaluateBuildAudit(
        auditExecution(
          auditReport({
            "fixture-wrapper": indirectVulnerability(
              "high",
              [],
              "node_modules/fixture-wrapper",
            ),
          }),
          1,
        ),
        exceptionDocument(),
        evaluationOptions(),
      ),
    ).toThrow(/advisory sources/i);
  });

  it.each([
    [
      "an endpoint error",
      auditExecution({ error: { code: "EAI_AGAIN" } }, 1),
      /endpoint error/i,
    ],
    [
      "missing report fields",
      auditExecution({ auditReportVersion: 2, vulnerabilities: {} }, 0),
      /metadata/i,
    ],
    [
      "an unsupported report version",
      auditExecution({ ...auditReport(), auditReportVersion: 3 }, 0),
      /report version 2/i,
    ],
    [
      "malformed output",
      { status: 1, signal: null, stdout: "{not-json", stderr: "" },
      /malformed JSON/i,
    ],
    [
      "a spawn error",
      auditExecution(auditReport(), null, {
        error: new Error("spawn ENOENT"),
      }),
      /failed to start/i,
    ],
    [
      "a terminating signal",
      auditExecution(auditReport(), null, { signal: "SIGTERM" }),
      /signal SIGTERM/i,
    ],
    [
      "an unsupported exit status",
      auditExecution(auditReport(), 2),
      /invalid status 2/i,
    ],
  ])("fails closed for %s", (_label, execution, message) => {
    expect(() =>
      evaluateBuildAudit(execution, exceptionDocument(), {
        ...evaluationOptions(),
      }),
    ).toThrow(message);
  });

  it.each([
    [0, auditReport({ vulnerable: vulnerability("low") })],
    [1, auditReport()],
  ])("rejects status %s when it contradicts the report", (status, report) => {
    expect(() =>
      evaluateBuildAudit(
        auditExecution(report, status),
        exceptionDocument(),
        evaluationOptions(),
      ),
    ).toThrow(/exit status does not match/i);
  });

  it("rejects an exception when its exact versioned dependency path moves", () => {
    const advisory = "GHSA-jmr9-qjv8-65gv";
    const packageName = "extract-zip";
    const lockfile = lockfileFor(packageName, {
      rootDevDependencies: { "replacement-builder": "1.0.0" },
      extraPackages: {
        "node_modules/replacement-builder": {
          version: "1.0.0",
          dependencies: { [packageName]: "2.0.1" },
          dev: true,
        },
      },
    });

    expect(() =>
      evaluateBuildAudit(
        auditExecution(
          auditReport({ [packageName]: vulnerability("high", advisory) }),
          1,
        ),
        exceptionDocument([exceptionFor(packageName, advisory)]),
        evaluationOptions(lockfile),
      ),
    ).toThrow(/dependency path/i);
  });

  it("rejects added dependency routes even when the selected path stays valid", () => {
    const advisory = "GHSA-jmr9-qjv8-65gv";
    const packageName = "extract-zip";
    const lockfile = lockfileFor(packageName, {
      rootDevDependencies: {
        "fixture-builder": "1.0.0",
        "alternate-builder": "1.0.0",
      },
      extraPackages: {
        "node_modules/alternate-builder": {
          version: "1.0.0",
          dependencies: { [packageName]: "2.0.1" },
          dev: true,
        },
      },
    });

    expect(() =>
      evaluateBuildAudit(
        auditExecution(
          auditReport({ [packageName]: vulnerability("high", advisory) }),
          1,
        ),
        exceptionDocument([exceptionFor(packageName, advisory)]),
        evaluationOptions(lockfile),
      ),
    ).toThrow(/dependency graph fingerprint/i);
  });

  it("ignores lockfile changes outside the reviewed ancestor graph", () => {
    const advisory = "GHSA-jmr9-qjv8-65gv";
    const packageName = "extract-zip";
    const lockfile = lockfileFor(packageName, {
      rootDevDependencies: {
        "fixture-builder": "1.0.0",
        "unrelated-tool": "9.0.0",
      },
      extraPackages: {
        "node_modules/unrelated-tool": {
          version: "9.0.0",
          resolved: "https://registry.example/unrelated-tool-9.0.0.tgz",
          integrity: "sha512-unrelated-tool",
          dev: true,
        },
      },
    });

    const result = evaluateBuildAudit(
      auditExecution(
        auditReport({ [packageName]: vulnerability("high", advisory) }),
        1,
      ),
      exceptionDocument([exceptionFor(packageName, advisory)]),
      evaluationOptions(lockfile),
    );

    expect(result.unapproved).toEqual([]);
  });

  it("rejects a changed dependency selector at the same resolved versions", () => {
    const advisory = "GHSA-jmr9-qjv8-65gv";
    const packageName = "extract-zip";
    const lockfile = lockfileFor(packageName, {
      rootDevDependencies: { "fixture-builder": "^1.0.0" },
    });

    expect(() =>
      evaluateBuildAudit(
        auditExecution(
          auditReport({ [packageName]: vulnerability("high", advisory) }),
          1,
        ),
        exceptionDocument([exceptionFor(packageName, advisory)]),
        evaluationOptions(lockfile),
      ),
    ).toThrow(/dependency path/i);
  });

  it("rejects changed tarball integrity at the same package version", () => {
    const advisory = "GHSA-jmr9-qjv8-65gv";
    const packageName = "extract-zip";
    const lockfile = lockfileFor(packageName);
    const target = lockfile.packages[
      `node_modules/${packageName}`
    ] as { integrity: string };
    target.integrity = "sha512-different-payload";

    expect(() =>
      evaluateBuildAudit(
        auditExecution(
          auditReport({ [packageName]: vulnerability("high", advisory) }),
          1,
        ),
        exceptionDocument([exceptionFor(packageName, advisory)]),
        evaluationOptions(lockfile),
      ),
    ).toThrow(/dependency graph fingerprint/i);
  });

  it("rejects a target that becomes production-reachable", () => {
    const advisory = "GHSA-jmr9-qjv8-65gv";
    const packageName = "extract-zip";
    const lockfile = lockfileFor(packageName, { targetFlags: {} });

    expect(() =>
      evaluateBuildAudit(
        auditExecution(
          auditReport({ [packageName]: vulnerability("high", advisory) }),
          1,
        ),
        exceptionDocument([exceptionFor(packageName, advisory)]),
        evaluationOptions(lockfile),
      ),
    ).toThrow(/lockfile flags/i);
  });

  it("does not admit an advisory reported at a different installed node", () => {
    const advisory = "GHSA-jmr9-qjv8-65gv";
    const packageName = "extract-zip";
    const result = evaluateBuildAudit(
      auditExecution(
        auditReport({
          [packageName]: vulnerability("high", advisory, [
            `node_modules/other/node_modules/${packageName}`,
          ]),
        }),
        1,
      ),
      exceptionDocument([exceptionFor(packageName, advisory)]),
      evaluationOptions(),
    );

    expect(result.unapproved).toEqual([
      expect.objectContaining({
        packageName,
        advisory,
        reason: "affected install node does not match the reviewed lockfile node",
      }),
    ]);
  });
});
