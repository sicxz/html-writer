# Resolved document review

- Document: `plans/2026-09-12-1101-feat-open-source-release-plan.md`
- Mode: non-interactive
- Date: 2026-09-12
- Classification: unified plan
- Origin: `product_contract_source:ce-plan-bootstrap`
- Edit authority: implementation and verification corrections that preserve the established Product Contract and session-settled decisions

## Coverage

Local reviewers completed coherence, feasibility, product, design, security, scope, and adversarial passes. The conditional external-model pass did not run because the environment rejected disclosure of the private plan to the external provider; no external-only finding was used.

## Applied fixes

1. Aligned stable-release sequencing so credentials are checked before packaging and signatures are verified only after packages exist. (coherence)
2. Distinguished ad-hoc-signed macOS previews from unsigned Windows previews everywhere. (coherence)
3. Reserved “release manifest” for global metadata and “native release receipt” for per-target proof. (coherence)
4. Defined one receipt per native target with evidence for every emitted package. (coherence)
5. Added a capability-gated, temporary-root-confined dialog adapter so packaged smoke can exercise native-selection output paths. (feasibility)
6. Protected release-tag creation and required tag-to-reviewed-main verification before any write-capable release job. (security)
7. Specified the Windows menu hierarchy, mnemonics, accelerators, and live state behavior. (design)
8. Defined the download-to-first-launch flow and recommended package per platform. (design)
9. Removed credential-activated stable publishing from the preview critical path while retaining a hard stable-tag rejection. (product)
10. Added a preview feedback path and evidence checkpoint before prioritizing signed or store follow-ups. (product)
11. Reduced the post-publication check to anonymous integrity, provenance, and trust-UX proof because digest-bound native receipts already carry full behavioral smoke. (scope)
12. Narrowed deferred store work to a concise prerequisite matrix rather than designing submissions now. (scope)
13. Added U0, an early confidentiality and asset-provenance audit, while retaining U8's final delta audit. (adversarial)

## Remaining decision

- Public visibility still requires a monitored private address for sensitive code-of-conduct reports. The plan reserves GitHub private vulnerability reporting for software-security reports and records the conduct channel as an owner-supplied decision.

## Dispositions

- The product suggestion to remove all store guidance was narrowed: the user explicitly asked whether the Apple App Store is possible, so the concise prerequisite matrix stays in scope while detailed submission design remains deferred.
- No FYI-only observations or residual risks survived evidence review.
