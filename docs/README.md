# Shadow CLI documentation

Shadow 10.0.4 uses Snowfall as its default terminal. It adds direct subscription connections,
reliable onboarding, trusted local security harness add-ons, and self-hosted model profiles while
retaining recoverable jobs, artifacts, consultation, and collaboration presets. Start with the
[terminal contract](TERMINAL_RENDERERS.md) and [collaboration guide](COLLABORATION.md).
Public signed releases and local development candidates have separate verification records.

## Using Shadow

- [User guide](USER_GUIDE.md)
- [Terminal renderer support](TERMINAL_RENDERERS.md): Snowfall commands, keys and Ink compatibility.
- [Collaboration](COLLABORATION.md): profiles, jobs, retained work, checks and recovery.
- [Local functionality](FUNCTIONALITY.md): reusable checks, context inspection, executable workflows and security evidence.
- [Automation](AUTOMATION.md): structured output, result validation and ephemeral runs.
- [Self-hosting and the local web companion](SELF_HOSTING.md)
- [Model compatibility records](COMPAT_MATRIX.md)
- [Testing](TESTING.md)

## Security

- [Threat model](security/THREAT_MODEL.md): documented mechanisms and limits; needs a v9 review.
- [September 12 security review](security/SECURITY_REVIEW_2026-09-12.md): findings against the
  8.7 baseline; current status is recorded in the assessment.

## Maintainers

- [Blackfrost hosting migration](internal/BLACKFROST_MIGRATION.md): destination, verified blockers,
  signed-release transition, and scoped Redpill retirement.
- [Current assessment and actions](RELEASE_ASSESSMENT_2026-09-27.md)
- [Repository and publication policy](internal/REPOSITORY_POLICY.md): private working history,
  public mirror boundary, and local version preparation.
- [Internal deployment procedure](internal/deployment_instructions.md): private, requires an
  update before the next release; exclude it from public syncs.
- [Historical records](archive/README.md): old plans, audits, research, and handoffs.

A recorded model test or historical gate result describes its date and build. It does not certify
the current local release build.
