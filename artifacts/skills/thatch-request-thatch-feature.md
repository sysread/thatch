---
name: thatch-request-thatch-feature
description: 'File a well-formed feature request about the thatch plugin itself to sysread/thatch: document the unmet need (never an implementation plan), verify the gap against the installed version, draft a privacy-safe request from an allowlist, get the user''s consent to the exact text, file it with gh, and record it so a later release that ships it notifies the user locally. Use when the user wishes thatch could do something it cannot. NEVER for feature requests in other software: not opencode itself, not other plugins, not CLIs, not the user''s projects (for opencode, opencode ships its own report skill).'
---

# Request a thatch feature

File a feature request about the thatch plugin to its public tracker (sysread/thatch on GitHub). The request documents a NEED the current feature set leaves unmet - it does not design the solution. The maintainers decide the approach and the bar; ambiguities get answered in the issue thread, not guessed at in the report. As with bugs: the user approves the exact text before anything is posted, and nothing private leaks.

The skill is read-mostly by design: you gather, verify, and draft; the user approves; gh files; the local registry remembers.

## Standing rules

- Every thatch tool argument is a single object, never a bare positional string.
- Scope check before anything else: this skill is ONLY for the thatch plugin itself. If the wish is about opencode, another plugin, a CLI, or the user's project, stop - tell the user this skill does not apply, and (for opencode) point at opencode's own report skill.
- Filing posts outside this machine. It happens only at the consent gate, never unprompted.
- NO PROPOSED APPROACH. NO ACCEPTANCE CRITERIA. Those sections are how requests dictate implementation, and implementers treat them as specs. The request explains the gap; the INTERFACE IDEAS section (below) is the only place design-ish thinking goes, and it is explicitly not a spec.

## Step 1: Verify the gap

1. Environment: call the `thatch_doctor` tool - its JSON carries the doctor's findings plus the environment fact sheet (thatch version, OS and architecture, JS runtime, install shape, database path, the notifications config section, the THATCH_* knobs), with the user's home directory already shortened to ~. Use the CLI (`thatch doctor report`) only when the tool is unavailable. Feature requests carry the requestor's environment too: the maintainers calibrate the gap against what the requestor actually runs. The values reflect the HOST SESSION's environment; the user's shell can differ, and the report's provenance field says which environment the values came from.
2. Existing capability: verify the need is ACTUALLY unmet in the installed version - check the tool list, `thatch -h`, the docs, and the config surface for a way to do it today. A "missing" feature that exists is a documentation bug, not a request.
3. Duplicates: search sysread/thatch's open and closed issues (`gh issue list -R sysread/thatch --search ...`, or a web search) before drafting. A match gets a comment on the existing issue (the user's situation strengthens it), not a new one. The filing steps then become: draft the comment, run the same consent gate, post it, and call `record_filed_report` for that existing issue's number and URL (the title is the issue's public title) - commenting on it is how the user tracks it, so the release loop should notify them when it ships.

Gate: gap verified as unmet; duplicate search done.

## Step 2: Draft from the allowlist

Build the request BY CONSTRUCTION: every line is one of (a) an environment fact from the doctor report output, (b) a genericized description (shapes, counts, behavior - "the project store", "a scheduled task"), or (c) a detail the user individually approved in the consent gate (Step 4). Nothing else enters the draft.

Machine-private by default - never published unless the user approves that specific item:

- Memory content and anything derived from it: labels, slugs, confidences, recall counts, hashes, embedding blobs.
- Store names (they embed usernames or repo names) - say "the project store".
- Session history: titles, transcripts, cross-session chat. Describe what the session was doing in the abstract.
- File paths beyond the doctor report's ~-shortened output; genericize commands (keep the shape - flags, argument kinds; replace values that name stores, paths, labels, or people).
- People: names, relationships, identifying phrasing.

Fail safe: anything you cannot classify stays out of the request.

Template:

```
SYNOPSIS
ENVIRONMENT            same header: requestor's environment and harness(es),
                       via thatch_doctor or the CLI
THE GAP                what need the current feature set leaves unmet; the
                       concrete situation, who hits it, what they do today
INTERFACE IDEAS        optional: the user-facing/LLM-facing surface the
                       requestor envisions; explicitly not a spec
NOTES                  related issues, disclosure line
                       (always: "Authored by AI using
                       [thatch](https://github.com/sysread/thatch)")
```

THE GAP is the heart: the concrete situation, who hits it, what they do today instead. "Who hits it" can be the user, their agent sessions, or both. INTERFACE IDEAS (optional) describes the surface the user envisions - what they would see, call, or configure - never how to build it.

Gate: every line traces to the allowlist; the draft contains no proposed approach and no acceptance criteria.

## Step 3: The pre-flight privacy check

Run this on the finished draft, line by line, as part of the consent gate: does each line trace to an environment fact, a genericized description, or an individually approved detail? Anything else is removed BEFORE the user sees the final text.

Gate: pre-flight check run; findings fixed or the items individually approved.

## Step 4: The consent gate

Show the user the EXACT final text - every line, including the disclosure footer - and the target repository. File only on an explicit yes to that text. If the user edits, re-run the pre-flight check on the edited text.

Gate: exact text shown; explicit approval recorded.

## Step 5: File

`gh issue create --repo sysread/thatch --title <title> --body-file <tempfile>` - the body from a temp file, never an argv blob. If gh is absent or unauthenticated, STOP: hand the exact text to the user to file by hand. No other transport, no partial filing.

Record the filed request so the release loop can notify the user when a later release ships it: call `record_filed_report` with the issue number and URL gh printed, and the title exactly as filed. (gh prints the URL only; the number parses from it; the title is your approved draft's title.)

Gate: issue filed (or text handed to the user); registry record written.

## Step 6: Offer the watcher

Offer to arm `thatch_watch_create` on the filed request so the session hears about maintainer replies and status changes. Ask first - never arm it unprompted. On hosts without the watcher tools, say so: the user can arm one from an opencode session. The release loop already notifies on the issue's close, so the watcher's value is the conversation (comments), not the close event.

Gate: the offer made; the user's answer respected.
