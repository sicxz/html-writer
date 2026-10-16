#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
const lockfilePath = path.join(repositoryRoot, "package-lock.json");
const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
const vulnerabilitySeverities = Object.freeze([
  "info",
  "low",
  "moderate",
  "high",
  "critical",
]);
const dependencyRelationships = Object.freeze([
  "dependency",
  "devDependency",
  "optionalDependency",
  "peerDependency",
]);
const lockfileFlagNames = Object.freeze([
  "dev",
  "optional",
  "devOptional",
  "peer",
]);

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizedRelationship(packageEntry, dependencyName) {
  if (
    isObject(packageEntry.optionalDependencies) &&
    Object.hasOwn(packageEntry.optionalDependencies, dependencyName)
  ) {
    return "optionalDependency";
  }
  if (
    isObject(packageEntry.dependencies) &&
    Object.hasOwn(packageEntry.dependencies, dependencyName)
  ) {
    return "dependency";
  }
  if (
    isObject(packageEntry.devDependencies) &&
    Object.hasOwn(packageEntry.devDependencies, dependencyName)
  ) {
    return "devDependency";
  }
  if (
    isObject(packageEntry.peerDependencies) &&
    Object.hasOwn(packageEntry.peerDependencies, dependencyName)
  ) {
    return "peerDependency";
  }
  return undefined;
}

function dependencySelector(packageEntry, dependencyName, relationship) {
  const field =
    relationship === "dependency"
      ? "dependencies"
      : `${relationship.slice(0, -"Dependency".length)}Dependencies`;
  const selector = packageEntry[field]?.[dependencyName];
  if (typeof selector !== "string" || selector.trim() === "") {
    throw new Error(
      `package-lock.json contains an invalid selector for ${dependencyName}.`,
    );
  }
  return selector;
}

function compareCodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function dependencyNames(packageEntry) {
  const names = new Set();
  for (const field of [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ]) {
    if (!isObject(packageEntry[field])) {
      continue;
    }
    for (const name of Object.keys(packageEntry[field])) {
      names.add(name);
    }
  }
  return [...names].sort(compareCodeUnits);
}

function resolveLockfileDependency(packages, parentLocation, dependencyName) {
  let directory = parentLocation;
  while (true) {
    const candidate = path.posix.join(directory, "node_modules", dependencyName);
    if (Object.hasOwn(packages, candidate)) {
      return candidate;
    }
    if (directory === "") {
      return undefined;
    }
    const parent = path.posix.dirname(directory);
    directory = parent === "." ? "" : parent;
  }
}

function lockfilePackageName(location, packageEntry) {
  if (location === "") {
    return packageEntry.name;
  }
  const marker = "/node_modules/";
  const normalized = `/${location}`;
  return normalized.slice(normalized.lastIndexOf(marker) + marker.length);
}

function parseLockfile(lockfile) {
  if (
    !isObject(lockfile) ||
    lockfile.lockfileVersion !== 3 ||
    !isObject(lockfile.packages) ||
    !isObject(lockfile.packages[""])
  ) {
    throw new Error("Build audit requires a package-lock.json at lockfile version 3.");
  }

  const packages = lockfile.packages;
  const graph = new Map();
  const visited = new Set();
  const pending = [""];
  while (pending.length > 0) {
    const location = pending.pop();
    if (visited.has(location)) {
      continue;
    }
    visited.add(location);
    const packageEntry = packages[location];
    if (!isObject(packageEntry)) {
      throw new Error(`package-lock.json contains an invalid package at ${location}.`);
    }
    const edges = [];
    for (const name of dependencyNames(packageEntry)) {
      const relationship = normalizedRelationship(packageEntry, name);
      const target = resolveLockfileDependency(packages, location, name);
      if (!target) {
        continue;
      }
      const selector = dependencySelector(packageEntry, name, relationship);
      edges.push({
        from: location,
        name,
        peerOptional:
          relationship === "peerDependency" &&
          packageEntry.peerDependenciesMeta?.[name]?.optional === true,
        relationship,
        selector,
        to: target,
      });
      pending.push(target);
    }
    graph.set(location, edges);
  }
  return { graph, packages, reachable: visited };
}

function dependencyGraphSha256(parsedLockfile, targetLocation) {
  const { graph, packages, reachable } = parsedLockfile;
  if (!reachable.has(targetLocation)) {
    throw new Error(
      `Reviewed lockfile node ${targetLocation} is not reachable from the project root.`,
    );
  }

  const ancestors = new Set([targetLocation]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [location, edges] of graph) {
      if (
        !ancestors.has(location) &&
        edges.some(({ to }) => ancestors.has(to))
      ) {
        ancestors.add(location);
        changed = true;
      }
    }
  }

  const nodes = [...ancestors]
    .filter((location) => location !== "")
    .sort(compareCodeUnits)
    .map((location) => {
      const packageEntry = packages[location];
      if (
        typeof packageEntry.version !== "string" ||
        packageEntry.version.trim() === "" ||
        typeof lockfilePackageName(location, packageEntry) !== "string"
      ) {
        throw new Error(`package-lock.json omits identity for ${location || "the root"}.`);
      }
      return {
        location,
        name: lockfilePackageName(location, packageEntry),
        version: packageEntry.version,
        resolved:
          typeof packageEntry.resolved === "string" ? packageEntry.resolved : null,
        integrity:
          typeof packageEntry.integrity === "string"
            ? packageEntry.integrity
            : null,
        flags: Object.fromEntries(
          lockfileFlagNames.map((flag) => [flag, packageEntry[flag] === true]),
        ),
      };
    });
  const edges = [...graph.values()]
    .flat()
    .filter(({ from, to }) => ancestors.has(from) && ancestors.has(to))
    .sort((left, right) =>
      compareCodeUnits(
        `${left.from}\0${left.relationship}\0${left.name}\0${left.selector}\0${left.to}`,
        `${right.from}\0${right.relationship}\0${right.name}\0${right.selector}\0${right.to}`,
      ),
    );

  return createHash("sha256")
    .update(JSON.stringify({ nodes, edges }))
    .digest("hex");
}

function validateDependencyBinding(parsedLockfile, exception) {
  const label = `${exception.package}:${exception.advisory}`;
  let location = "";
  const visited = new Set([location]);
  for (const step of exception.dependencyPath) {
    const parentEntry = parsedLockfile.packages[location];
    const actualRelationship = normalizedRelationship(parentEntry, step.name);
    const target = resolveLockfileDependency(
      parsedLockfile.packages,
      location,
      step.name,
    );
    if (actualRelationship !== step.relationship || !target) {
      throw new Error(
        `Build-audit exception ${label} dependency path no longer matches package-lock.json.`,
      );
    }
    const targetEntry = parsedLockfile.packages[target];
    const actualSelector = dependencySelector(
      parentEntry,
      step.name,
      actualRelationship,
    );
    if (
      targetEntry.version !== step.version ||
      actualSelector !== step.selector ||
      visited.has(target)
    ) {
      throw new Error(
        `Build-audit exception ${label} dependency path no longer matches package-lock.json.`,
      );
    }
    visited.add(target);
    location = target;
  }
  if (
    location !== exception.lockfileNode ||
    lockfilePackageName(location, parsedLockfile.packages[location]) !==
      exception.package
  ) {
    throw new Error(
      `Build-audit exception ${label} dependency path does not end at its reviewed lockfile node.`,
    );
  }

  const targetEntry = parsedLockfile.packages[location];
  if (
    lockfileFlagNames.some(
      (flag) => (targetEntry[flag] === true) !== exception.lockfileFlags[flag],
    )
  ) {
    throw new Error(
      `Build-audit exception ${label} lockfile flags no longer match its reviewed reachability.`,
    );
  }

  const actualGraphSha256 = dependencyGraphSha256(parsedLockfile, location);
  if (actualGraphSha256 !== exception.lockfileGraphSha256) {
    throw new Error(
      `Build-audit exception ${label} dependency graph fingerprint changed ` +
        `(expected ${exception.lockfileGraphSha256}, found ${actualGraphSha256}).`,
    );
  }
}

function validateExceptionDocument(exceptionDocument, lockfile, today) {
  if (
    !isObject(exceptionDocument) ||
    exceptionDocument.schemaVersion !== 2 ||
    !Array.isArray(exceptionDocument.exceptions)
  ) {
    throw new Error("Build-audit exceptions do not match schema version 2.");
  }

  const parsedLockfile = parseLockfile(lockfile);
  const exceptions = new Map();
  for (const exception of exceptionDocument.exceptions) {
    const stringFields = [
      "advisory",
      "package",
      "lockfileNode",
      "lockfileGraphSha256",
      "reachability",
      "compensatingControl",
      "owner",
      "upstream",
      "expiresOn",
    ];
    if (
      !isObject(exception) ||
      stringFields.some(
        (field) =>
          typeof exception[field] !== "string" || exception[field].trim() === "",
      ) ||
      !Array.isArray(exception.dependencyPath) ||
      exception.dependencyPath.length === 0 ||
      exception.dependencyPath.some(
        (step) =>
          !isObject(step) ||
          typeof step.name !== "string" ||
          step.name.trim() === "" ||
          typeof step.version !== "string" ||
          step.version.trim() === "" ||
          typeof step.selector !== "string" ||
          step.selector.trim() === "" ||
          !dependencyRelationships.includes(step.relationship),
      ) ||
      !isObject(exception.lockfileFlags) ||
      lockfileFlagNames.some(
        (flag) => typeof exception.lockfileFlags[flag] !== "boolean",
      ) ||
      !/^[a-f0-9]{64}$/.test(exception.lockfileGraphSha256)
    ) {
      throw new Error("Every build-audit exception must include a complete graph binding.");
    }
    if (exception.expiresOn < today) {
      throw new Error(
        `Build-audit exception ${exception.advisory} expired on ${exception.expiresOn}.`,
      );
    }
    const key = `${exception.package}:${exception.advisory}`;
    if (exceptions.has(key)) {
      throw new Error(`Build-audit exception ${key} is duplicated.`);
    }
    validateDependencyBinding(parsedLockfile, exception);
    exceptions.set(key, exception);
  }
  return exceptions;
}

function validateVulnerabilityGraph(vulnerabilities) {
  const resolved = new Map();
  const resolving = [];
  const resolvingSet = new Set();
  const highRank = vulnerabilitySeverities.indexOf("high");

  function resolve(packageName) {
    if (resolved.has(packageName)) {
      return resolved.get(packageName);
    }
    if (!Object.hasOwn(vulnerabilities, packageName)) {
      const parent = resolving.at(-1);
      throw new Error(
        `npm audit vulnerability ${parent} has a missing vulnerability reference ${packageName}.`,
      );
    }
    if (resolvingSet.has(packageName)) {
      const cycleStart = resolving.indexOf(packageName);
      const cycle = [...resolving.slice(cycleStart), packageName].join(" -> ");
      throw new Error(`npm audit vulnerability references contain a cycle: ${cycle}.`);
    }

    resolving.push(packageName);
    resolvingSet.add(packageName);
    const vulnerability = vulnerabilities[packageName];
    let maximumSeverityRank = -1;
    let hasHighAdvisory = false;
    for (const source of vulnerability.via) {
      if (typeof source === "string") {
        const dependency = resolve(source);
        maximumSeverityRank = Math.max(
          maximumSeverityRank,
          dependency.severityRank,
        );
        hasHighAdvisory ||= dependency.hasHighAdvisory;
      } else {
        const severityRank = vulnerabilitySeverities.indexOf(source.severity);
        maximumSeverityRank = Math.max(maximumSeverityRank, severityRank);
        if (severityRank >= highRank) {
          hasHighAdvisory = true;
        }
      }
    }

    if (maximumSeverityRank < 0) {
      throw new Error(`npm audit omitted advisory sources for ${packageName}.`);
    }
    const severityRank = vulnerabilitySeverities.indexOf(
      vulnerability.severity,
    );
    if (severityRank !== maximumSeverityRank) {
      throw new Error(
        `npm audit vulnerability ${packageName} severity does not match its via graph.`,
      );
    }
    if (severityRank >= highRank && !hasHighAdvisory) {
      throw new Error(
        `npm audit vulnerability ${packageName} does not resolve to a high or critical advisory.`,
      );
    }

    resolving.pop();
    resolvingSet.delete(packageName);
    const result = { hasHighAdvisory, severityRank };
    resolved.set(packageName, result);
    return result;
  }

  for (const packageName of Object.keys(vulnerabilities).sort(compareCodeUnits)) {
    resolve(packageName);
  }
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
    if (
      !Array.isArray(vulnerability.nodes) ||
      vulnerability.nodes.length === 0 ||
      vulnerability.nodes.some(
        (node) => typeof node !== "string" || node.trim() === "",
      ) ||
      new Set(vulnerability.nodes).size !== vulnerability.nodes.length
    ) {
      throw new Error(`npm audit omitted affected install nodes for ${packageName}.`);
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
  validateVulnerabilityGraph(report.vulnerabilities);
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
  { today = new Date().toISOString().slice(0, 10), lockfile } = {},
) {
  const report = parseAuditReport(audit);
  const exceptions = validateExceptionDocument(exceptionDocument, lockfile, today);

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
          nodes: [...vulnerability.nodes].sort(),
        });
      }
    }
  }

  const unapproved = admitted.flatMap((finding) => {
    const exception = exceptions.get(
      `${finding.packageName}:${finding.advisory}`,
    );
    if (!exception) {
      return [{ ...finding, reason: "no current exception" }];
    }
    if (
      finding.nodes.length !== 1 ||
      finding.nodes[0] !== exception.lockfileNode
    ) {
      return [
        {
          ...finding,
          reason: "affected install node does not match the reviewed lockfile node",
        },
      ];
    }
    return [];
  });
  return { admitted, exceptions, unapproved };
}

export async function runBuildAudit({
  spawnAudit = () =>
    spawnSync(npmCommand, ["audit", "--json", "--audit-level=low"], {
      cwd: repositoryRoot,
      encoding: "utf8",
    }),
  exceptionsFile = exceptionPath,
  packageLockFile = lockfilePath,
  today,
} = {}) {
  const [audit, exceptionDocument, lockfile] = await Promise.all([
    Promise.resolve().then(spawnAudit),
    readFile(exceptionsFile, "utf8").then(JSON.parse),
    readFile(packageLockFile, "utf8").then(JSON.parse),
  ]);
  return evaluateBuildAudit(audit, exceptionDocument, { today, lockfile });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const { admitted, exceptions, unapproved } = await runBuildAudit();
  if (unapproved.length > 0) {
    for (const finding of unapproved) {
      console.error(
        `BLOCKED ${finding.severity} ${finding.packageName} ${finding.advisory}: ` +
          `${finding.title} (${finding.reason})`,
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
