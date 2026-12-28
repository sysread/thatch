# Report filing: file a thatch bug or feature request the easy way

When something in thatch breaks - or you wish it did something it
cannot - your agent session can file the report for you. Two skills
cover it: `thatch-report-thatch-bug` and
`thatch-request-thatch-feature`. Say "file a bug about thatch" or
"request thatch feature: ..." in a session where thatch's tools are
installed (any host [setup](setup.md) configures - the skills install
with everything else; if your session's agent has never heard of them,
run `thatch setup` for that host or point the session at
[skills.md](skills.md)), and the agent does the rest: verifies, drafts,
asks you, files, and remembers.

They are only for thatch itself - not opencode, other plugins, CLIs, or
your projects. (opencode ships its own report skill for opencode bugs.)

## What the agent does

1. **Verifies first.** It gathers the environment fact sheet from the
   `thatch_doctor` tool (or `thatch doctor report` on the CLI), searches
   the tracker for duplicates, and checks its claims against your actual
   install. Every claim in the report is marked verified-live or assumed.
2. **Drafts from an allowlist.** The report is built from environment
   facts and genericized descriptions - "the project store", never its
   name; a working directory, never its path (home paths arrive
   shortened to `~`). Memory content, store names, session history, and
   people stay out unless you approve the specific item: the agent asks
   about each such detail during the review, before the text is final.
   The agent runs a pre-flight check on the finished draft; anything it
   cannot classify stays out.
3. **Asks you.** You see the exact final text - including the
   disclosure line, `Authored by AI using
   [thatch](https://github.com/sysread/thatch)` - before anything is
   posted. Nothing is filed without your explicit yes. Feature requests
   document the gap and never prescribe an implementation; if you have
   an interface in mind, the agent can include it as an idea, not a
   spec. The maintainers answer questions in the issue thread.
4. **Files and remembers.** The issue goes to sysread/thatch on GitHub
   (the same repo, linked in the disclosure line). `gh` files it; if gh
   is missing or not signed in, the agent hands you the exact text to
   file yourself. Only the issue's public fields (number, URL, title)
   are kept locally as the record, and the record never leaves your
   machine - it feeds the release loop below.

## When a release ships your report

The release loop runs at most once per day, at session start, and never
blocks startup. It sends nothing to anyone: it reads public release and
issue data and matches them locally against your filed reports.

- When your filed issue is closed, you get a local notification - and,
  when a release just shipped, the notification names that release ("a
  new thatch release (vX) is out and your report #N is closed - it is
  likely in this release"). When a release's body references your issue
  by number, the notification says so directly. Release bodies used to
  be bare compare links, but the publish workflow now composes each body
  with a section listing every commit subject since the previous tag, so
  a landing message that cites `#N` appears in the body and is matched.
  A landing message is the commit subject the fix landed under. The
  first release cut after that workflow change is the first one the body
  match works on.

Notifications follow your [notification settings](notifications.md) -
`notifications.mode: none` silences the loop too, and every attempt is
readable in `thatch notifications`. You get one notification per report;
if you also armed an issue watcher (the agent offers, and asks first),
the watcher covers the conversation - comments and replies - while the
loop only tells you a release shipped it.

## The CLI half

```bash
thatch doctor report
```

prints what the skills paste: the doctor's findings plus the
environment fact sheet - version, OS and architecture, runtime, install
shape, database path, the notifications config section, the `THATCH_*`
knobs - with your home shortened to `~` throughout. See
[doctor.md](doctor.md).
