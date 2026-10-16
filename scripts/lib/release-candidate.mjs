const fullSha = /^[a-f0-9]{40,64}$/;
const stableTag = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Release candidate rejected: ${message}`);
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateReleaseCandidate({
  manifest,
  tag,
  tagObject,
  tagObjectType,
  commit,
  mainCommitBefore,
  mainCommitAfter,
  event,
  tagRef,
  mainRuns,
  repository,
}) {
  const expectedTag = validateReleaseTagPolicy(manifest, tag);
  assert(fullSha.test(tagObject), "tag object must be a full lowercase hexadecimal SHA.");
  assert(tagObjectType === "tag", "candidate ref must resolve to an annotated tag object.");
  assert(fullSha.test(commit), "commit must be a full lowercase hexadecimal SHA.");
  assert(fullSha.test(mainCommitBefore), "initial main commit must be a full lowercase hexadecimal SHA.");
  assert(fullSha.test(mainCommitAfter), "final main commit must be a full lowercase hexadecimal SHA.");
  assert(tagObject !== commit, "annotated tag object must differ from its peeled commit.");
  assert(/^[^/]+\/[^/]+$/.test(repository), "repository must have owner/name form.");
  assert(isObject(event), "push event payload is missing.");
  assert(event.ref === `refs/tags/${tag}`, "event ref is not the candidate tag.");
  assert(event.created === true, "event did not create a new release tag.");
  assert(event.deleted === false, "event deleted the release tag.");
  assert(event.forced === false, "event force-updated the release tag.");
  assert(/^0{40,64}$/.test(event.before), "event release tag already existed.");
  assert(event.after === tagObject, "event ref does not match the annotated tag object.");
  assert(isObject(event.head_commit), "event annotated tag commit is missing.");
  assert(event.head_commit.id === commit, "event annotated tag did not peel to the candidate commit.");
  assert(isObject(tagRef), "annotated tag ref response is missing.");
  assert(tagRef.ref === `refs/tags/${tag}`, "annotated tag ref is not the candidate tag.");
  assert(isObject(tagRef.object), "annotated tag ref object is missing.");
  assert(tagRef.object.type === "tag", "annotated tag ref object is not a tag.");
  assert(tagRef.object.sha === tagObject, "annotated tag ref object does not match the tag object.");
  assert(mainCommitBefore === commit, "peeled tag commit did not match protected main before the CI lookup.");
  assert(mainCommitAfter === commit, "protected main changed during the CI lookup.");
  assert(event.repository?.full_name === repository, "event repository does not match.");
  assert(event.repository?.fork === false, "release tags cannot originate from a fork.");
  assert(isObject(mainRuns) && Array.isArray(mainRuns.workflow_runs), "main CI run response is invalid.");
  const matchingRuns = mainRuns.workflow_runs.filter(
    (run) =>
      run?.head_sha === commit &&
      run?.head_branch === "main" &&
      run?.event === "push" &&
      run?.status === "completed" &&
      run?.conclusion === "success" &&
      run?.path === ".github/workflows/ci.yml" &&
      run?.repository?.full_name === repository,
  );
  assert(
    matchingRuns.length > 0,
    "the tagged commit has no successful completed main-branch CI run.",
  );
  const selectedRun = matchingRuns.sort(
    (left, right) => Number(right.run_attempt ?? 0) - Number(left.run_attempt ?? 0),
  )[0];
  assert(Number.isSafeInteger(selectedRun.id) && selectedRun.id > 0, "matching CI run has no valid ID.");
  assert(typeof selectedRun.html_url === "string" && selectedRun.html_url.startsWith("https://github.com/"), "matching CI run has no GitHub URL.");
  return {
    tag: expectedTag,
    commit,
    repository,
    mainCiRunId: selectedRun.id,
    mainCiRunUrl: selectedRun.html_url,
  };
}

export function validateReleaseTagPolicy(manifest, tag) {
  const expectedTag = `v${manifest.product.version}`;
  assert(
    manifest.product.version.includes("-"),
    "stable releases are disabled until the signed-stable track is implemented.",
  );
  if (stableTag.test(tag)) {
    throw new Error(
      "Release candidate rejected: stable tags are disabled until hardened-runtime signing, notarization, stapling, and Windows signing are implemented.",
    );
  }
  assert(tag === expectedTag, `tag ${tag} must be exactly ${expectedTag}.`);
  return expectedTag;
}
