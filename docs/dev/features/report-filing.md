# Feature: Report filing and the release loop

How agent sessions file bug reports and feature requests about thatch
itself, and how the user hears when a release ships one. The two skills
(`thatch-report-thatch-bug`, `thatch-request-thatch-feature`) are the
product: everything else on this page exists to serve them.

The origin is issue #35: filing was improvised per session, reports
omitted the environment facts a maintainer asks for anyway, and nothing
connected "a report I filed" to "a release that shipped it". The user
guide is [../../user/report-filing.md](../../user/report-filing.md).

## Design: three surfaces, one contract

- The skills (artifacts/skills/, registered in
  [src/skills.ts](../../../src/skills.ts)) are installed unconditionally -
  every host gets both: one for bugs, one for feature requests, never a
  type branch inside a skill (the same rule the CLI's namespace registry
  follows). Their shared spine:

1. Verify-first: environment via the `thatch_doctor` tool (CLI
   fallback), duplicate search on the tracker, and every claim marked
   verified-live or assumed.
2. The allowlist: code-enforced for the fields the doctor emits,
   instruction-only for the posted prose - backed by the pre-flight
   check and the consent gate. The enforceable-vs-instruction split is
   stated in docs/plans/issue-35-report-filing.md (the "Flags for Jeff"
   section) and in the skills themselves.
3. Consent gate: the exact text, shown, approved, before gh runs.
   Disclosure line always appended:
   `Authored by AI using [thatch](https://github.com/sysread/thatch)`.
4. Filing: `gh issue create --repo sysread/thatch` with a temp-file
   body; when gh is missing or unauthenticated the skill stops at the
   approved draft.
5. The registry record and the watcher offer (ask first).

**The doctor surfaces** ([doctor.md](doctor.md)):
`thatch doctor report` (the namespace child) and the shared
`thatch_doctor` tool both render `collectDoctorReport` from
[src/doctor.ts](../../../src/doctor.ts) - one collector, two renderers,
same data, home paths shortened by the collector.

**The release loop** ([src/release-reports.ts](../../../src/release-reports.ts)):
a daily check in both long-running processes (the opencode plugin and
the MCP server, in either regime - wired OUTSIDE the standalone gate,
whose skew rationale does not transfer). It matches the registry
against two signals:

- Signal A: a registered issue's state flips to closed (public issue
  API). With a new release since the last check, the message joins the
  two facts; without one, it reports the bare close.
- Signal B: the release BODY references `#N`. Release bodies used to be
  bare `--generate-notes` compare links, so the match never fired. The
  publish workflow (`.github/workflows/publish.yml`) now composes each
  body in two parts: a section listing every commit subject since the
  previous tag, and the generated notes. A fix whose commit subject
  cites `#N` therefore appears in the body. Signal B activates with the
  FIRST release cut after that workflow change lands.

## The state: two tables, one cursor

- `filed_reports` - the registry: the tracker's public fields only
  (number, url, title), INSERT OR IGNORE on number. Never leaves the
  machine.
- `release_check_state` - the cursor (single row, id = 1): the daily
  cap stamp, the last release id seen, and `notified_issue_ids`.
  Deliberately NOT `runtime_state` (the plugin's rehydration sweep
  deletes unknown-kind rows from dead pids - src/runtime.ts:1142) and
  NOT the tmp cache (reapers, divergent TMPDIR - the regime-marker
  comment's rule).

## The notification path

The loop sends through the `notify_user` tool path, not by calling bare
`sendNotification` directly: `notifications.mode: none` skips (journaled
as suppressed), otherwise the user's channel/voice/sound prefs apply,
and every attempt lands in the notify journal (read back by `thatch
notifications`). The loop claims each issue's notification before
sending (claim-then-notify): inside `claimReleaseNotifications`' BEGIN
IMMEDIATE transaction it marks the issue notified BEFORE dispatching, so
two racing processes notify at most once; the dispatch itself runs
outside the lock. An issue is notified about exactly once, permanently,
whichever signal fires first - a body match suppresses the later close
notification. The check's fetches are injected (`fetchImpl`), 5s-capped,
and a failed fetch is not a checked day: the next start retries. The
first run with no cursor seeds it silently and notifies nothing - an
ancient closed issue must not fire against an old release.

## Testing

Unit: [tests/doctor-report.test.ts](../../../tests/doctor-report.test.ts)
(collector shape, shortening, allowlist projection, namespace dispatch)
and
[tests/release-reports.test.ts](../../../tests/release-reports.test.ts)
(signals, cap, seeding, race, restart persistence). QA:
[UC-171](../../../tests/qa/auto/uc-171-doctor-report.ts) (the report
end-to-end via the CLI, plus the bare-doctor-unchanged pin),
UC-059 (tool prefixing), UC-145 (bare doctor), and the skill-count
literals in UC-005/014/060/112/124.

## Boundaries

- These skills are for reports ABOUT thatch only - the descriptions
  carry the negative trigger, and `thatch-bug-intake` remains the
  INBOUND triage desk for a maintainer's project.
- A full `thatch report`/`issue` subcommand workflow stays out of
  scope (the issue's own scope note).
- Keyword release matching is a v2 candidate; v1 matches issue
  references and issue state only. A missed notification is a shrug; a
  wrong one trains the user to ignore them.
