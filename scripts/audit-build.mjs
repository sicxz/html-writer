#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
const audit = spawnSync(npmCommand, ["audit", "--json"], {
  cwd: repositoryRoot,
  encoding: "utf8",
});

if (audit.error || !audit.stdout) {
  throw audit.error ?? new Error("npm audit returned no JSON output.");
}

let report;
try {
  report = JSON.parse(audit.stdout);
} catch {
  throw new Error("npm audit returned malformed JSON.");
}

const exceptionDocument = JSON.parse(await readFile(exceptionPath, "utf8"));
if (
  exceptionDocument.schemaVersion !== 1 ||
  !Array.isArray(exceptionDocument.exceptions)
) {
  throw new Error("Build-audit exceptions do not match schema version 1.");
}

const today = new Date().toISOString().slice(0, 10);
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
  report.vulnerabilities ?? {},
)) {
  for (const source of vulnerability.via ?? []) {
    if (
      typeof source === "object" &&
      (source.severity === "high" || source.severity === "critical")
    ) {
      const advisory = new URL(source.url).pathname.split("/").at(-1);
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
