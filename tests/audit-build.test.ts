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
}

function vulnerability(
  severity: Severity,
  advisory = "GHSA-jmr9-qjv8-65gv",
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
  };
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
  entries: Array<Record<string, string>> = [],
) {
  return { schemaVersion: 1, exceptions: entries };
}

function exceptionFor(packageName: string, advisory: string) {
  return {
    advisory,
    package: packageName,
    dependencyPath: `@electron/packager > ${packageName}`,
    reachability: "Fixture reachability",
    compensatingControl: "Fixture compensating control",
    owner: "Fixture owner",
    upstream: "https://example.com/upstream",
    expiresOn: "2026-12-31",
  };
}

describe("build audit gate", () => {
  it("accepts a structurally complete clean status-zero report", () => {
    const result = evaluateBuildAudit(
      auditExecution(auditReport(), 0),
      exceptionDocument(),
      { today: "2026-09-12" },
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
      { today: "2026-09-12" },
    );

    expect(result.admitted).toEqual([
      expect.objectContaining({ packageName, advisory, severity: "high" }),
    ]);
    expect(result.unapproved).toEqual([]);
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
      { today: "2026-09-12" },
    );

    expect(result.unapproved).toEqual([
      expect.objectContaining({
        packageName: "unapproved-package",
        advisory: "GHSA-1111-2222-3333",
        severity: "critical",
      }),
    ]);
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
        today: "2026-09-12",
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
        { today: "2026-09-12" },
      ),
    ).toThrow(/exit status does not match/i);
  });
});
