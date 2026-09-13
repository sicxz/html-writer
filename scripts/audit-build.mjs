#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const exceptionPath = path.join(
  repositoryRoot,
  "config",
  "build-audit-exceptions.json",
);
const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
const vulnerabilitySeverities = Object.freeze([
  "info",
  "low",
  "moderate",
  "high",
  "critical",
]);

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAuditReport(audit) {
  if (!isObject(audit)) {
    throw new Error("npm audit did not return a process result.");
  }
  if (audit.error) {
    throw new Error("npm audit failed to start.", { cause: audit.error });
  }
  if (audit.signal) {
    throw new Error(`npm audit exited after signal ${audit.signal}.`);
  }
  if (audit.status !== 0 && audit.status !== 1) {
    throw new Error(`npm audit exited with invalid status ${String(audit.status)}.`);
  }
  if (typeof audit.stdout !== "string" || audit.stdout.trim() === "") {
    throw new Error("npm audit returned no JSON output.");
  }

  let report;
  try {
    report = JSON.parse(audit.stdout);
  } catch {
    throw new Error("npm audit returned malformed JSON.");
  }
  if (!isObject(report)) {
    throw new Error("npm audit returned an invalid JSON document.");
  }
  if (Object.hasOwn(report, "error")) {
    throw new Error("npm audit reported an endpoint error.");
  }
  if (report.auditReportVersion !== 2) {
    throw new Error("npm audit did not return the supported report version 2.");
  }
  if (!isObject(report.vulnerabilities)) {
    throw new Error("npm audit omitted the vulnerabilities object.");
  }
  if (!isObject(report.metadata) || !isObject(report.metadata.vulnerabilities)) {
    throw new Error("npm audit omitted vulnerability metadata.");
  }

  const counts = report.metadata.vulnerabilities;
  for (const severity of [...vulnerabilitySeverities, "total"]) {
    if (!Number.isSafeInteger(counts[severity]) || counts[severity] < 0) {
      throw new Error(`npm audit returned an invalid ${severity} vulnerability count.`);
    }
  }
  const countedTotal = vulnerabilitySeverities.reduce(
    (total, severity) => total + counts[severity],
    0,
  );
  if (counts.total !== countedTotal) {
    throw new Error("npm audit vulnerability counts do not add up to the total.");
  }

  const actualCounts = Object.fromEntries(
    vulnerabilitySeverities.map((severity) => [severity, 0]),
  );
  for (const [packageName, vulnerability] of Object.entries(
    report.vulnerabilities,
  )) {
    if (!isObject(vulnerability) || !vulnerabilitySeverities.includes(vulnerability.severity)) {
      throw new Error(`npm audit returned an invalid vulnerability for ${packageName}.`);
    }
    if (!Array.isArray(vulnerability.via)) {
      throw new Error(`npm audit omitted advisory sources for ${packageName}.`);
    }
    for (const source of vulnerability.via) {
      if (typeof source === "string" && source.trim() !== "") {
        continue;
      }
      if (
        !isObject(source) ||
        !vulnerabilitySeverities.includes(source.severity) ||
        typeof source.title !== "string" ||
        source.title.trim() === "" ||
        typeof source.url !== "string" ||
        source.url.trim() === ""
      ) {
        throw new Error(`npm audit returned an invalid advisory source for ${packageName}.`);
      }
    }
    actualCounts[vulnerability.severity] += 1;
  }

  for (const severity of vulnerabilitySeverities) {
    if (counts[severity] !== actualCounts[severity]) {
      throw new Error(`npm audit ${severity} vulnerability count does not match its report.`);
    }
  }
  if (counts.total !== Object.keys(report.vulnerabilities).length) {
    throw new Error("npm audit total vulnerability count does not match its report.");
  }
  if (
    (audit.status === 0 && counts.total !== 0) ||
    (audit.status === 1 && counts.total === 0)
  ) {
    throw new Error("npm audit exit status does not match its vulnerability report.");
  }
  return report;
}

export function evaluateBuildAudit(
  audit,
  exceptionDocument,
  { today = new Date().toISOString().slice(0, 10) } = {},
) {
  const report = parseAuditReport(audit);
  if (
    !isObject(exceptionDocument) ||
    exceptionDocument.schemaVersion !== 1 ||
    !Array.isArray(exceptionDocument.exceptions)
  ) {
    throw new Error("Build-audit exceptions do not match schema version 1.");
  }

  const exceptions = new Map();
  for (const exception of exceptionDocument.exceptions) {
    const required = [
      "advisory",
      "package",
      "dependencyPath",
      "reachability",
      "compensatingControl",
      "owner",
      "upstream",
      "expiresOn",
    ];
    if (
      !isObject(exception) ||
      required.some(
        (field) =>
          typeof exception[field] !== "string" || exception[field].trim() === "",
      )
    ) {
      throw new Error("Every build-audit exception must include all required fields.");
    }
    if (exception.expiresOn < today) {
      throw new Error(
        `Build-audit exception ${exception.advisory} expired on ${exception.expiresOn}.`,
      );
    }
    exceptions.set(`${exception.package}:${exception.advisory}`, exception);
  }

  const admitted = [];
  for (const [packageName, vulnerability] of Object.entries(
    report.vulnerabilities,
  )) {
    for (const source of vulnerability.via) {
      if (
        isObject(source) &&
        (source.severity === "high" || source.severity === "critical")
      ) {
        let advisory;
        try {
          advisory = new URL(source.url).pathname.split("/").filter(Boolean).at(-1);
        } catch {
          throw new Error(`npm audit returned an invalid advisory URL for ${packageName}.`);
        }
        if (!advisory) {
          throw new Error(`npm audit returned an invalid advisory URL for ${packageName}.`);
        }
        admitted.push({
          packageName,
          advisory,
          severity: source.severity,
          title: source.title,
        });
      }
    }
  }

  const unapproved = admitted.filter(
    ({ packageName, advisory }) =>
      !exceptions.has(`${packageName}:${advisory}`),
  );
  return { admitted, exceptions, unapproved };
}

export async function runBuildAudit({
  spawnAudit = () =>
    spawnSync(npmCommand, ["audit", "--json", "--audit-level=low"], {
      cwd: repositoryRoot,
      encoding: "utf8",
    }),
  exceptionsFile = exceptionPath,
  today,
} = {}) {
  const [audit, exceptionDocument] = await Promise.all([
    Promise.resolve().then(spawnAudit),
    readFile(exceptionsFile, "utf8").then(JSON.parse),
  ]);
  return evaluateBuildAudit(audit, exceptionDocument, { today });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const { admitted, exceptions, unapproved } = await runBuildAudit();
  if (unapproved.length > 0) {
    for (const finding of unapproved) {
      console.error(
        `BLOCKED ${finding.severity} ${finding.packageName} ${finding.advisory}: ${finding.title}`,
      );
    }
    process.exitCode = 1;
  } else {
    for (const finding of admitted) {
      const exception = exceptions.get(
        `${finding.packageName}:${finding.advisory}`,
      );
      console.warn(
        `ACCEPTED ${finding.severity} ${finding.packageName} ${finding.advisory} until ${exception.expiresOn}`,
      );
    }
    console.log(
      `Build audit passed with ${admitted.length} current, bounded exception(s).`,
    );
  }
}
