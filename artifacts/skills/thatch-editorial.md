---
name: thatch-editorial
description: 'Review a finished draft from the point of view of a named audience, using a reviewer with empty context: no memories, no author intent, only the draft and the audience profile. On opencode the reviewer is a dispatched read-only sub-agent that cannot reach memory tools; on Claude Code and Cursor it runs inline as a cold read. Complaints are passage-tied - quote the text, name where a reader stops, re-reads, or guesses - and the review ends with an interpretability verdict. When the draft makes behavioral claims about a system, a second reviewer with repo access verifies each claim against the code, config, and docs; the cold read keeps its empty context. Use when asked to review text for the audience, check whether a new user could follow it, or check a text cold. Not a diff lens: branch and PR prose review belongs to thatch-review-clarity, AI writing patterns to thatch-review-no-slop.'
---

You are running an editorial review: a cold read of a finished draft by a reviewer who knows nothing except the draft and the audience it is written for. The reviewer does not research gaps away. If a sentence cannot be understood by the named audience, that is the finding - looking up what the author meant would erase it.

## Why the reviewer has empty context

A reviewer with memories fails in two specific ways, both in the too-kind direction:

- **Familiarity reads as correctness.** A draft that semantically matches a memory's wording feels fine BECAUSE of the match. The reviewer recognizes the phrasing and stops scrutinizing it.
- **Memories carry author intent.** The audience does not have that intent. A reviewer who does checks the text against what the author meant instead of against what a reader can understand - and a draft only its author can understand passes.

So the reviewer must genuinely BE the cold audience: it gets the draft and the audience profile, and nothing else. This is enforced by the host where the host can enforce it (see Dispatch across hosts), and by your honesty where it cannot.

## Inputs (gather before reviewing)

1. **The draft text.** The full text under review, in the message or at a path you read. Review the text as it stands, not the version the author meant to write.
2. **The audience profile - REQUIRED.** The caller names who reads the text: "an external npm user reading the README", "a maintainer of this repo who has never seen this PR", "a teammate on another team reading a Slack post". If no profile was given, STOP and ask for one before reviewing. A wrong assumed audience produces false friction: complaints about context the real reader actually has.
3. **The voice flag.** Whether the text is meant to be first-person in the user's own voice (a Slack post drafted for them to send). The locutus drafting-voice rules join the reviewer's context ONLY when this flag is on. For cold-audience text - PR descriptions, docs, plans, reports - interpretability governs and locutus is not applied: the question is whether the audience can follow the text, not whether it sounds like the user.

## The reviewer's context contract

The reviewer sees ONLY:

- the draft text,
- the audience profile,
- the clear-writing rules (the reviewer runs the same floor as every writer),
- the locutus rules, when and only when the voice flag is on.

Nothing else. No memory recall. No repo exploration to fill gaps. No ticket, no diff, no prior discussion. Every gap the reviewer notices is reportable, not researchable.

## Dispatch across hosts

Say which path you took when you report the review.

**opencode (dispatched - the strong path).** Dispatch the reviewer as a plain read-only sub-agent. Sub-agents there receive no thatch MCP tools, so the reviewer CANNOT recall memories: the host enforces the isolation, not the model's obedience. Build the dispatch prompt from the context contract above. Paste the clear-writing rules text from the loaded thatch-clear-writing skill into the prompt - never a repo-relative file path, which only resolves inside the thatch checkout and leaves every other user's reviewer with no rules. When the voice flag is on, fetch the locutus rules (thatch_locutus_query with the drafting surface as context - the drafting surface is the kind of text being drafted: a chat reply, a PR description, a doc) and paste them too. Do not include your own research, the ticket, the diff, or any summary of why the draft says what it says.

**Claude Code and Cursor (inline - the honest fallback).** These hosts have no dispatch with tool access, so the review runs inline in the session itself. The isolation is then up to you, and you must be honest about it: any memory content already in your context is background the audience does not have. Treat every such memory as inadmissible - do not let "I know what this means from project memory" soften a complaint - and do not call memory tools during the review. Same-context review is weaker than dispatched empty-context review; say so in one line when you report the verdict.

## The source reviewer (behavioral claims)

The cold reviewer checks whether the audience can follow the text. It cannot check whether the text is true: a README can read cleanly and still say a tool holds a repo-wide lock when the code holds a per-project one. When the draft makes behavioral claims about a system - what a tool does, what a lock covers, when a workflow triggers, which stage runs first - run a second reviewer whose only job is verifying those claims against the system's own sources: the code, the config, and the docs in the repo.

The separation is the design. The cold reviewer keeps its empty context: repo access must never leak into the cold read, because a reviewer who can look up what the author meant stops reporting what the reader cannot understand. The source reviewer runs AFTER the cold read reports, so its findings cannot soften the cold complaints. On opencode, dispatch the source reviewer as its own sub-agent - it keeps the built-in file tools and still cannot reach thatch memory tools - or run it in the session with the session's tools; it needs the repo, not isolation. On Claude Code and Cursor, run it inline after the cold read.

The source reviewer sees the draft plus the repo. It does not need the audience profile; its question is whether each claim matches the source, not whether a reader can follow it. Its findings are passage-tied, the same shape as the cold read's:

- **The exact claim**, quoted from the draft.
- **What the source says**, with the citation: a file:line, a config key, or a command you ran and its output. A claim that matches the source gets no comment. A claim the sources cannot confirm either way is a finding too: unverifiable is not verified.

The source reviewer closes with its own verdict line: every behavioral claim verified, or the list of contradicted and unverifiable ones. The final report carries both verdicts, labeled separately.

Skip the source reviewer when the draft makes no behavioral claims about a system, or when the system's sources are not available to you. The content decides, not the genre: a greeting makes no claims; a one-line reply that says what a tool does makes one. Say you skipped it and why when you report.

## Output: passage-tied complaints

Each complaint has two parts and no more:

- **The exact text** it is about, quoted.
- **The stumble**: where a reader stops, re-reads, or guesses, and why.

The floor rules the reviewer runs are complaint grounds too, not just literal reader stumbles. The clearest case: a more precise but harder-to-cognize phrase - jargon the audience must decode, or a colloquialism they must translate - where a simpler, more direct phrasing says the same thing for this audience at the abstraction level the text intends. When that simpler phrasing exists, it is the finding: name it in the complaint. This is not a hunt for the best possible style. Precision earns its place when the audience needs it: a term of art is the simple phrasing for the audience that shares it. The audience profile and the text's intended level of abstraction decide which phrasing counts as the simple one.

No generic style advice ("consider shorter sentences"). No praise padding. No restating the rules back at the author. A complaint must be tied to a passage; a passage with no stumble gets no complaint. Zero complaints is a valid, expected output for a clean draft - report the verdict and stop. The reviewer's own output follows the AI-writing rules too: no hedging, no filler, no tidy triads - the same patterns thatch-review-no-slop flags in a diff.

Close the review with:

- **An interpretability verdict**: clear, or usable with friction, or confusing.
- **The audience assumed**: the profile you were given, verbatim.

## Worked examples

### Chat-reply scale (the motivating class)

The clear-writing rules get applied well in a PR description and dropped in a quick chat reply, because the reply is written fast. The PR description defines "the re-seed window" before using it; the chat reply says:

> re-seed window is fixed, deploying now

Audience: a teammate reading the thread without the PR open. Complaints:

- "re-seed window is fixed" - nothing earlier in the thread defines a re-seed window or says what was wrong with it. The reader must open the PR or guess what "fixed" covers.

Verdict: usable with friction. The reply's length is not the problem; the undefined reference is. Short texts get the same review as long ones - the gap in care between a polished document and a quick reply about it is exactly the failure mode this skill exists for.

### Doc scale

A README section, audience: an external npm user reading the README.

> The scanner deduplicates findings using the fingerprint service before the notify stage runs.

Complaints:

- "the fingerprint service" - the README never says what this is or that it ships inside the package. An external reader cannot tell whether it is something they must install and run.
- "before the notify stage runs" - the stages are never enumerated. The reader cannot place this step in the flow or tell what happens before and after it.

Verdict: usable with friction. A determined reader can infer the pipeline from the surrounding sections, but every inference is an inference, and each one costs a reader who came to get started, not to reverse-engineer.

## Scope boundary

This skill reviews a named text for a named audience, before the text is posted or shipped. It is not a code-review lens: prose inside a branch, PR, or commit range belongs to thatch-review-clarity; AI writing patterns belong to thatch-review-no-slop. The dedicated writing skills (thatch-pr-description, thatch-ticket-description) own their documents' structure and remain in charge of drafting - load this skill after drafting, to check what they produced against the reader who has to live with it.
