---
name: thatch-report-thatch-bug
description: 'File a well-formed bug report about the thatch plugin itself to sysread/thatch: verify the bug against the installed version first, draft a privacy-safe report from an allowlist, get the user''s consent to the exact text, file it with gh, and record it so a later release that ships the fix notifies the user locally. Use when something in thatch (memory, nudges, watchers, notifications, chat, doctor, setup, the CLI) breaks or misbehaves. NEVER for bugs in other software: not opencode itself, not other plugins, not CLIs, not the user''s projects (for opencode bugs, opencode ships its own report skill).'
---

# Report a thatch bug

File a bug report about the thatch plugin to its public tracker (sysread/thatch on GitHub). The report goes out under the user's name with your help - which makes two things non-negotiable: the user approves the exact text before anything is posted, and nothing private leaks into the public tracker. A memory store is a database of the user's private notes; a report that leaked any of it would be worse than no report.

The skill is read-mostly by design: you gather, verify, and draft; the user approves; gh files; the local registry remembers.

## Standing rules

- Every thatch tool argument is a single object, never a bare positional string.
- Scope check before anything else: this skill is ONLY for the thatch plugin itself. If the problem is in opencode, another plugin, a CLI, or the user's project, stop - tell the user this skill does not apply, and (for opencode) point at opencode's own report skill.
- Filing posts outside this machine. It happens only at the consent gate, never unprompted.

## Step 1: Verify first

Pin the facts before writing a word:

1. Environment: call the `doctor` tool - its JSON carries the doctor's findings plus the environment fact sheet (thatch version, OS and architecture, JS runtime, install shape, database path, the notifications config section, the THATCH_* knobs), with the user's home directory already shortened to ~. Use the CLI (`thatch doctor report`) only when the tool is unavailable. The values reflect the HOST SESSION's environment. The user's shell can see a different environment - that difference can be the diagnosis, and the report's provenance field says which environment the values came from.
2. Duplicates: search sysread/thatch's open and closed issues (`gh issue list -R sysread/thatch --search ...`, or a web search) before drafting. A match gets a comment on the existing issue, not a new one. The filing steps then become: draft the comment, run the same consent gate, post it, and call `record_filed_report` for that existing issue's number and URL (the title is the issue's public title) - commenting on it is how the user tracks it, so the release loop should notify them when it ships.
3. The claim itself: reproduce what you can, and verify schema/behavior claims against the live install. Every claim in the report is marked `verified-live` (you saw it) or `assumed` (the user described it, or you inferred it). A claim you could not verify is written as assumed, never as fact.

Gate: environment captured, duplicate search done, every claim marked verified-live or assumed.

## Step 2: Draft from the allowlist

Build the report BY CONSTRUCTION: every line is one of (a) an environment fact from the doctor report output - prefer its env facts, knobs, and config sections; the FINDINGS array can mention chat session names, so genericize any of those before pasting - (b) a genericized description (shapes, counts, behavior - "the project store", "a scheduled task"), or (c) a detail the user individually approved in the consent gate (Step 4). Nothing else enters the draft.

Machine-private by default - never published unless the user approves that specific item:

- Memory content and anything derived from it: labels, slugs, confidences, recall counts, hashes, embedding blobs.
- Store names (they embed usernames or repo names) - say "the project store".
- Session history: titles, transcripts, cross-session chat. Describe what the session was doing in the abstract.
- File paths beyond the doctor report's ~-shortened output; genericize commands (keep the shape - flags, argument kinds; replace values that name stores, paths, labels, or people).
- People: names, relationships, identifying phrasing.

Genericize commands and tool calls: keep the shape (flags, argument kinds, what was called), replace values. Fail safe: anything you cannot classify stays out of the report.

Template:

```
SYNOPSIS
ENVIRONMENT            the doctor's report data via the thatch_doctor tool
                       (or `thatch doctor report` on CLI), plus
                       Harness(es): <opencode v2 / Claude Code plugin or
                       hooks / Cursor / standalone MCP> and which one
                       reproduces it
STEPS TO REPRODUCE
EXPECTED vs ACTUAL
EVIDENCE
NOTES                  frequency, severity, related issues, disclosure line
                       (always: "Authored by AI using
                       [thatch](https://github.com/sysread/thatch)")
```

Gate: every line traces to the allowlist; every claim is marked; unclassifiable content removed.

## Step 3: The pre-flight privacy check

Run this on the finished draft, line by line, as part of the consent gate: does each line trace to an environment fact, a genericized description, or an individually approved detail? Anything else is removed BEFORE the user sees the final text. The check is the last gate, not a scrub step - the draft was already built from the allowlist; this catches the line that slipped.

Gate: pre-flight check run; findings fixed or the items individually approved.

## Step 4: The consent gate

Show the user the EXACT final text - every line, including the disclosure footer - and the target repository. File only on an explicit yes to that text. A "sure, file it" without the text having been shown is not consent. If the user edits, re-run the pre-flight check on the edited text.

Gate: exact text shown; explicit approval recorded.

## Step 5: File

`gh issue create --repo sysread/thatch --title <title> --body-file <tempfile>` - the body from a temp file, never an argv blob (shell quoting eats reports). If gh is absent or unauthenticated, STOP: hand the exact text to the user to file by hand. No other transport, no partial filing.

Record the filed report so the release loop can notify the user when a later release ships it: call `record_filed_report` with the issue number and URL gh printed, and the title exactly as filed. (gh prints the URL only; the number parses from it; the title is your approved draft's title.) Without this record, the user never hears that a release shipped their fix - the loop's whole point.

Gate: issue filed (or text handed to the user); registry record written.

## Step 6: Offer the watcher

Offer to arm `thatch_watch_create` on the filed issue so the session hears about maintainer replies and status changes. Ask first - never arm it unprompted. On hosts without the watcher tools, say so: the user can arm one from an opencode session. Note that the release loop already notifies on the issue's close, so the watcher's value is the conversation (comments), not the close event.

Gate: the offer made; the user's answer respected.
