# Locutus engine plan

Date: 2026-12-02. Status: consensus (round 4), re-audited through round 9 after the
post-consensus revisions (Jeff's rulings, the locutus rename, the
config CLI scope, the third fire site, the log dedup).
Type: shared-lib change (published npm package with external consumers; API
hygiene governs).

## Synopsis

Add a locutus engine: a third thin wrapper over the shared ScoringEngine
that stores the user's drafting-voice rules (register and style per
drafting surface) and surfaces them as an auto-fired nudge at drafting
moments. The
engine is the prediction-engine shape with four new tables pinned to the
global store, a config toggle, and a config-held style profile (the
locutus.profile field) rendered as a capped preamble. The host agent remains
the style engine: thatch only captures rules, scores them, and injects them
at the right moment. No corpus capture, no exemplar bank, no distillation
pass in v1.

The changeset also adds a general `thatch config` CLI subcommand: a
validated key-value surface over the whole config file. Every section,
every known key, acceptable types and values checked at the command
boundary. Users who never touch an agent can read and set any option -
including turning locutus off - without hand-editing JSON.

Terminology used throughout this plan, pinned to one name each:

- **locutus rules** - rows in locutus_rules (never "style statements").
- **drafting surface** - the venue a matcher describes (Slack post, review
  comment, explanation to the user; never "venue").
- **locutus.profile** - the config field holding universal style facts.
- **on-disk profile.md** - the corpus profile the user maintains outside
  thatch (out of scope for the engine; a manual exemplar source).
- **locutus** is the feature name (named for Locutus, the Landru naming
  line - both Star Trek; Latin for having spoken, which is what the
  feature models). The domain concept stays drafting voice in prose.
  Thatch's notifications already use the word voice for spoken TTS
  (notifications.voice, DEFAULT_VOICE in src/notify.ts); the locutus
  name avoids that collision entirely.

## Problem and goal

The user's messages carry their speech patterns and personal voice. Two uses:

1. Writing prose on their behalf (review comments, PR and ticket
   descriptions, Slack posts, emails) should match their voice, not generic
   assistant prose.
2. Phrasing interactions so the user finds them clearer.

Existing machinery covers part of this: hand-minted style memories, the
clear-writing rules, and the prediction engine's decision model. None of it
auto-surfaces at the drafting moment, and none of it is dedicated to voice
register per drafting surface. The locutus engine closes that gap with
machinery that already exists: the ScoringEngine base, the nudge pipeline,
and the config system.

Design decisions already made with the user (2026-12-02 session):

- Separate table family, not a discriminator column in the existing
  prediction tables. Rationale: every prediction consumer (auto-fire,
  prediction_query, prediction dedup machinery) assumes predictions are
  predictions; a shared table forces a filter into each consumer, and the
  prediction dedup pass (findPredictionDuplicates scans all predictions at
  0.70-plus cosine) would treat locutus rules as merge candidates. The
  behavior engine set the precedent: same shape, separate tables
  (src/db.ts:360-415, src/behavior.ts:34-40). A locutus rule and a preference
  prediction can also be true at once ("review this PR and draft the
  summary"), so a merged nudge cannot render both framings.
- Same strategy and shape, not the same data or tools. A parallel wrapper
  over ScoringEngine (src/scoring-engine.ts:67-74 EngineConfig, :86-93
  class).
- The user's own choice of components: rules (the engine), universal style
  facts (the locutus.profile block), register selection (matchers). Exemplar
  retrieval was considered and deferred: rules and facts get the register
  right; a corpus bank can be added later without touching the engine. The
  on-disk corpus and profile.md stay the manual exemplar source.
- A configuration toggle, because some users type sentence fragments as
  orders and may not want their voice modeled at all.
- Nothing in this feature was attempted before in this repo: git history,
  deleted plans, and issue tracker have no prior voice or style work
  (verified by the archaeology lens, 2026-12-02).

## Why an engine and not memories - and why not profile text alone

Memories would need zero new software, but they surface on semantic match to
the current message, not at the drafting moment, and they have no per-rule
confidence from corrections. The engine gets: matcher-gated auto-fire (the
same mechanism as predictions, src/runtime.ts:2564-2591), Bayesian
confidence per rule from corrections (src/scoring-engine.ts:343-366), and
provenance.

The profile-text-only alternative (a config string plus prompt instructions,
no engine) loses on two things that matter for consumers we cannot see.
First, delivery: the engine's nudge is host-owned (the fire path computes
the message embedding and injects rules when a drafting-surface matcher
clears); profile text depends on the agent remembering to fetch it at the
drafting moment, a model-follows-prompt handshake whose failure mode is
silent generic prose. Second, correctability: config_set replaces the whole
profile field, so revising one fact means reproducing every other one
verbatim; per-rule locutus_update and locutus_delete with per-rule confidence
downweight rules the user keeps rejecting, which a text blob cannot do. The
engine is the plan; the profile field covers exactly the universal half
that needs no matcher.

## Architecture

Four new tables in thatch.db, same column shape as the prediction family:

- locutus_matchers: drafting-surface contexts (mirrors prediction_matchers,
  src/db.ts:294-303). Examples: "drafting a Slack post for the user",
  "explaining a concept to the user".
- locutus_rules: locutus rules, base-form statements (mirrors predictions,
  src/db.ts:305-319). Examples: "short declarative sentences", "dry humor,
  never cute", "lead with the answer". Renderers prefix the evidence verb.
- locutus_edges: weighted matcher-to-rule links (mirrors prediction_edges,
  src/db.ts:321-331).
- locutus_provenance: audit trail with signal and detail (mirrors
  prediction_provenance, src/db.ts:333-342).

All rows carry store = "global". The drafting voice is a property of the person, not the
repo. The fire path scans ["global"] alone, unlike predictions and
behaviors which scan [repo, "global"] (src/runtime.ts:2567, :2596).
Delivery follows the prediction engine on every host: the chat.message
hook on opencode, the plugin stage's tier on the Claude Code plugin
regime (the default on new Claude Code), and the flush-tools sideband
arm on the hooks regime (older Claude Code, Cursor). No
recorded decision binds engines to the two-store scan; the one recorded
invariant is that the write-time dedup scan must equal the fire scan
(dedupScanStores, src/tool-defs.ts:70-74: "the target store plus global,
matching the stores the auto-fire nudge scans"), and locutus honors it by
deduping against ["global"] only. Consequence the docs must state plainly:
a rule minted in one project fires in every project on this machine. The
global store row is created unconditionally at DB open (src/db.ts:464) and
INSERT OR IGNORE'd on engine creates (src/scoring-engine.ts:255, :304), so
no first-write FK failure is possible.

The universal half - stats and style facts like "median sentence length
about 12 words", "plain ASCII, no em dashes" - lives in locutus.profile, a
free-text config field. It renders as a capped preamble whenever the locutus
nudge fires. Facts are universal, so they have no matcher; the preamble
avoids a catch-all matcher abusing the edge model. The field is
hand-editable in the config file and agent-editable through the existing
config_set tool. The render-time cap is 2000 characters, truncated with a
disclosure line pointing at config_get for the full text - without it, the
profile would be the only unbounded component of an otherwise bounded
nudge pipeline (item lists cap at 5, src/scoring-engine.ts:204-216).

Formation and feedback are agent-driven, like predictions: when the user
corrects a draft, states a style preference, or a pattern in the user's
phrasing becomes clear across turns, the agent calls locutus_update.
Signals: confirm means the user accepted a draft as written; disconfirm
means the user rewrote or rejected; soft is a weak disconfirm (a partial
disagreement, matching the engine's semantics at src/scoring-engine.ts:
343-349); create means a first observation minting a new rule. No automated
signal: drafts posted outside the agent's view cannot be observed.

## Deltas from the template

The plan clones the behavior/prediction twin. Every divergence, verified
against source:

| Aspect | Template behavior | Locutus engine |
|---|---|---|
| Tables | prediction_* (src/db.ts:294-342), behavior_* (:360-415) | locutus_* four tables, same columns |
| Wrapper | src/behavior.ts:34-54 | src/locutus.ts, itemForeignKey "locutus_rule_id" |
| Fire-path stores | [repo, "global"] (src/runtime.ts:2567, :2596) | ["global"] only |
| Store param on tools | optional, defaults project (src/tool-defs.ts:1254-1256) | none; pinned to global |
| Write dedup scan | store + global (dedupScanStores, src/tool-defs.ts:70-74) | ["global"] only - invariant kept |
| Write transaction | deferred ctx.db.transaction (src/tool-defs.ts:1287) | same deferred transaction; BEGIN IMMEDIATE hardening considered and rejected (composition hazard; see Implementation step 4) |
| Config toggle | none | locutus.enabled, unset means on (chatEnabled pattern, src/config.ts:222-224) |
| Profile preamble | none | locutus.profile, capped render |
| Dedup pair machinery | prediction_dedup_pairs + tools (src/prediction.ts:145-216) | out of scope v1 |
| Feedback vocabulary | predictions: confirm/disconfirm/soft; behaviors: ham/spam | predictions' set |
| Threshold knob | THATCH_PREDICTION/BEHAVIOR_THRESHOLD (src/env-knobs.ts:76-84) | THATCH_LOCUTUS_THRESHOLD, 0.60 |
| Nudge verb | predictionVerb (src/prompts.ts:35-37) | new locutusVerb helper (see Implementation) |
| Disabled refusal | none (chat tools' pattern: chatDisabledReply, src/tool-defs.ts:2751-2756) | locutusDisabledReply, same shape |

## API surface diff

Added (nothing removed, nothing changed in existing exports; the wrapper is
pure delegation per the behavior template, the class at
src/behavior.ts:49-120):

- New tools, registered in TOOL_DEFS (src/tool-defs.ts; both hosts register
  from the same array, src/mcp.ts:77 and src/opencode/v2.ts:207):
  - locutus_update({ matcher, rule, signal, rationale }): all four required;
    signal is the enum "confirm" | "disconfirm" | "soft" | "create". Same
    arg-shape contract as prediction_update (src/tool-defs.ts:1219-1257),
    with a LOCUTUS_SIGNAL_VALUES set for the signal-value guard that refuses
    a rule or matcher text that is exactly a signal enum value
    (src/tool-defs.ts:1265-1278; set precedent :55-56). Write-time
    self-dedup against existing rules at the 0.85 cosine the prediction
    path uses (src/tool-defs.ts:44-45), inside the twin's single
    deferred ctx.db.transaction (src/tool-defs.ts:1287; see
    Implementation step 4 for why not BEGIN IMMEDIATE). Cross-store
    dedup is not needed: one store.
  - locutus_list(): lists global rules with confidence, evidence, matchers,
    and ids. Ids shown because the v0.4.2 tool-guard work (commit 8e16963,
    in tag v0.4.2) found id display is the cure for the fabricated-id
    class - "validation is the backstop, not the cure" (commit message).
  - locutus_delete({ id, rule }): id-exact delete with a statement floor
    (mirrors the prediction_delete guards, src/tool-defs.ts:1377-1434;
    the three-word floor rationale is in docs/dev/features/
    prediction-engine.md), and withDidYouMean against the live id list on
    a miss (the pattern at src/tool-defs.ts:1492-1494).
  - locutus_query({ context }): mechanical matcher match plus scored rules.
    The context parameter carries the accept-then-teach guard from day one
    (the prediction_query pattern, src/tool-defs.ts:1168-1188): the key
    stays schema-optional because optionality is the only signal that
    crosses the v2 host boundary (host validates the compiled JSON
    Schema), and the execute guard names the key - the misname class cost
    35 failed calls before that guard existed (docs/dev/gotchas.md:329).
- New config section, locutus: { enabled?: boolean, profile?: string }.
  Strict zod, field-level merge, null unsets (src/config.ts:7-13, :42-47,
  :148-155). Unset enabled means on (chatEnabled pattern, :222-224).
- New env knob: THATCH_LOCUTUS_THRESHOLD, default 0.60, registered in
  ENV_KNOBS (src/env-knobs.ts:30; same-commit registry rule, :9-11). The
  knob is also the locutus_query matcher floor so the two always agree (the
  THATCH_PREDICTION_THRESHOLD precedent, :76-79). Note for the docs: three
  process populations read it (opencode plugin, one-shot hook processes,
  MCP servers); a var exported in one shell does not reach a
  Claude-spawned MCP server, same latent skew as the prediction knob.
- New sideband method: "locutus" (method union src/sideband.ts:28, dispatch
  :132-152). The client helper routes through unwrapNudge with its key
  union widened ("predictions" | "behaviors" | "locutus",
  src/sideband.ts:199-214) - that function is the single home of the
  version-skew fallback, so an older long-lived sideband server's
  ok:false unknown-method answer resolves to null and the nudge is
  skipped, never a crash.
- New CLI subcommand, `thatch config`: a validated key-value surface
  over the whole config file, covering every section (the
  CONFIG_SECTIONS list in src/config.ts). Forms: `thatch config` lists
  all sections (reusing the config_get section renderers, which move
  from module-private in src/tool-defs.ts:1783-1820 to src/config.ts so
  both the tool and the CLI consume them; no behavior change);
  `thatch config <section.field>` prints one value; `thatch config
  <section.field> <value>` sets one field with field-level merge
  semantics and echoes the resulting section (the config_set contract:
  field-level merge, null-unset, echo-back); `--unset` deletes the field
  (the null semantic). Key paths use dots and traverse nested objects
  (alerts.pause.mode). The key space and value validation derive
  programmatically from CONFIG_SECTIONS and the section zod shapes -
  not a hand-maintained list, avoiding the drift the config_get args
  enum suffers (src/tool-defs.ts:1837 has no drift test). Errors teach:
  an unknown key gets did-you-mean against the real key list; a bad
  enum value lists the acceptable values.
- New prompt surfaces: a locutusNudge renderer in src/prompts.ts (beside
  predictionNudge :1358-1379 and behaviorNudge :1389-1405, sharing
  disclosureLine - kind union widened, :1346 - and snapshotFooter), a
  locutusVerb helper, formation instructions, and Argument shapes entries in
  both prompt variants.

## Semver impact, deprecation path, caller migration

Minor bump. Additive only: new
tools, new optional config section, new sideband method, new tables. No breaking
changes to existing exports; PredictionEngine, BehaviorEngine, and
ScoringEngine are untouched. The additive type surface is the
disclosureLine kind-union widening and the exported section renderers
in src/config.ts.

No deprecations. No caller migration.

Downgrade note (pre-existing designed behavior, worth documenting with its
version boundary): a config file that fails the running version's schema
parse is ignored entirely, with a warning (src/config.ts:109-118). A user
who sets the locutus section and downgrades thatch loses all config settings
until the locutus section is removed. Since commit 7d0a2d8 (2026-10-16),
config_set refuses to write when the file failed to parse, so a downgraded
current-version binary will not rewrite-and-drop; versions older than that
guard can. The user docs name the boundary. The same class covers
mixed-version installs, which are more likely than downgrades: every
thatch process on the machine shares the one config file, and an older
process whose schema lacks locutus (npm global and opencode-plugin
versions drift independently) ignores the whole file - including chat
and notifications - once any newer process writes a locutus section.
The user docs state this too.

On MCP hosts, the locutus tools appear only after the host's thatch MCP
server process restarts; a running Claude Code session's tool list is
fixed. Not a defect - a lifecycle fact the docs state.

## Toggle state and transition matrix

States:

| State | Meaning |
|---|---|
| ON-empty | enabled unset or true, no rules minted. Tools work. No nudge ever fires (no matchers), so zero injection tokens. The formation section in the system prompt still ships while enabled - a fixed, capped prompt cost (decision 2 fixes this posture). Default state. |
| ON-active | enabled on, rules exist. Nudge fires when a matcher cosine-clears the user's message; profile preamble rides the fire. |
| OFF | enabled false. Locutus tools refuse with a [disabled] reply naming the re-enable path. Nudge never fires. Formation prompt section omitted. |

Transitions:

| Event | Immediate effect | After restart |
|---|---|---|
| config_set locutus {enabled: false} | Tools refuse (per-call config read); nudge stops firing next message (per-message read at every fire site: the chat.message gate on opencode, the plugin-stage tier on the Claude Code plugin regime, the flush-tools arm on the hooks regime) | Formation section gone |
| config_set locutus {enabled: true} | Identical to unset: tools and nudge resume | Formation section returns |
| config_set locutus {enabled: null} | Field deleted; unset means on; tools and nudge resume | Formation section returns |
| config_set locutus {profile: "..."} | Next nudge render includes the capped preamble | same |
| config_set locutus {profile: null} | Preamble gone from the next render; rules unaffected | same |

Precedence: OFF beats everything (no fire, no tools). Within ON, the nudge
fires only when a matcher clears the threshold; the preamble rides the
fire, so ON with a profile but no matchers stays silent. The timing split
(tools per-call, nudge per-message, prompt at init) copies the documented
chat-toggle design (commit 8fcd27f, 2026-09-12: "the tools re-read the
config per call... the poller gate is read once at init") and has a tested
per-message precedent (autoRegister, plugin-chat-registration.test.ts:465).
The transition rows apply to both write paths - the config_set tool and
the `thatch config` CLI subcommand (decision 5).

## Implementation steps

Each step cites the verified template location. Line-number citations
were verified against main at 59e70b0 (2026-12-02); desk landings can
shift them (e49c0bc already moved the prompts.ts ranges below its
inserts). At implementation start, re-verify every anchor against
current main, and prefer re-anchoring to stable symbols (function and
type names) over raw line numbers.

1. src/locutus.ts: LocutusEngine class, config object
   {matchersTable: "locutus_matchers", itemsTable: "locutus_rules", edgesTable:
   "locutus_edges", provenanceTable: "locutus_provenance", itemForeignKey:
   "locutus_rule_id"}, delegating to ScoringEngine. Template: src/behavior.ts
   :34-54, :117-119.
2. src/db.ts: four CREATE TABLE statements after behavior_provenance
   (src/db.ts:406-415; the next table starts at :427), columns copied from
   the prediction family (src/db.ts:294-342). A #locutusStore field plus a
   lazy accessor mirroring #behaviors (src/db.ts:199-202), rebuilt in #open
   (:232-234). Delegation methods on ThatchDB mirroring the behavior
   delegation set. Keep delegation-only: nothing holds a facade reference
   across a v2 reload, and in-flight calls are covered by the same
   mechanisms that protect the siblings (the closed-db retry in
   src/opencode/v2.ts:228-238, per-block try/catch in the fire path).
3. src/config.ts: locutusPrefsSchema {enabled?, profile?}; add "locutus" to
   configSchema (:42-47) and CONFIG_SECTIONS (:77); mergeLocutusPrefs via
   mergeSection (:148-155); locutusEnabled(config) following chatEnabled
   (:222-224).
4. src/tool-defs.ts: the four ToolDefs (patterns in the API surface diff);
   a locutusDisabledReply following chatDisabledReply (:2751-2756), checked
   per call via locutusEnabled(loadConfig()) (the per-call pattern at
   :2772, :2888). The config wiring is hand-maintained in nine places,
   all named so none is missed: the config_get section renderer; the
   config_get section args enum (:1837, hard-coded, no drift test); the
   config_set args schema entry for the locutus patch (beside the section
   wrappers at :1946-1961 - without it, config_set cannot receive a
   locutus patch at all); the sectionFieldChecks row (:1983-1988 - without
   it, a typo'd locutus field skips the did-you-mean teaching path and
   dies at the strict zod parse instead); the config_set branch (patch
   destructure plus stripUndefined at :2035-2042); the merge-application
   block (the per-section pattern at :2057-2076:
   config.locutus = locutusPrefsSchema.parse(mergeLocutusPrefs(...)) -
   skipping it yields a silent no-op [saved]); the null-section
   guard (:2019); the nothing-to-update check (:2043-2048); the echo
   chain (:2080-2083).
   The locutus_update write path uses the twin's single deferred
   ctx.db.transaction (src/tool-defs.ts:1287). A BEGIN IMMEDIATE
   upgrade was considered and rejected: the repo's hardened pattern
   (src/db.ts:885-896, failure arm :941-953) composes only because
   every call inside its block is raw SQL, but locutus_update's cloned
   shape calls createEdge, which is itself wrapped in
   this.#db.transaction (src/scoring-engine.ts:330) - and a manual
   exec("BEGIN IMMEDIATE") block bypasses the transaction depth counter,
   so the nested call emits a nested BEGIN and throws "cannot start a
   transaction within a transaction" (the documented latent mixing
   hazard, src/sqlite-compat.ts:76-81: "No such path exists today; keep
   it that way"). The deferred form's read-snapshot race - two thatch
   processes racing a dedup read into the write lock, busy_timeout 5000
   at src/db.ts:220 - is therefore shared with prediction_update: same
   class, pre-existing, accepted for v1. The right fix is a depth-aware
   beginImmediate() in the sqlite layer, which would also let
   remember()/forgetEntry use the counter; named as future work in
   out-of-scope.
5. src/prompts.ts: locutusNudge(items, tool, truncation, profile) - header
   "[thatch] Drafting voice", capped profile preamble when set, rule lines
   with the evidence verb, disclosureLine (kind union widened at :1346,
   with the value "locutus rules" so the rendered disclosure reads "Top 3
   of 7 matching locutus rules shown"),
   snapshot footer pointing at locutus_query. A locutusVerb helper beside
   predictionVerb (:35-37): predictionVerb's "you may prefer / you tend
   to" does not fit imperative, base-form locutus rules, so locutusVerb renders
   something like "try / apply" phrasing. Argument shapes entries for
   locutus_update and locutus_query in both variants (the blocks at
   src/prompts.ts:194 and :662). The tool-name inventories in both
   variants - the opencode comma list (:174-192) and the MCP array (:660)
   - gain the four names; these lists are hand-maintained and asserted by
   tests (tool-defs-catalog-session.test.ts:87-114), so missing them
   fails the build, but they must be edited deliberately. A formation
   instruction section joins the per-engine prose sections ("User
   Decision Model" :368-373, behavior prose :421-437 and :831-847): when
   the user corrects a draft, states a style preference, or a pattern in
   the user's phrasing becomes clear across turns, mint or reinforce via
   locutus_update; and before drafting on the user's behalf,
   call locutus_query with the drafting surface as the context - the
   auto-fire matches the user's message, so an agent-initiated draft
   mid-task never triggers it on its own. Matchers describe the drafting
   surface;
   rules are base-form statements. This is posture (a), confirmed by
   decision 2; the section ships for all enabled users from the start. Keep the section lean (capped at a handful of
   lines); both variants carry identical prose (the shared-prose sync
   rule, prompts.ts:102, :127). The MCP builder takes a regime
   parameter ("hooks" | "plugin", src/prompts.ts:591); the formation
   section lands in the shared body, so both regimes get it. The only prompt byte
   budget in the suite bounds the Clear-writing slice
   (tests/setup-prompts.test.ts:213-223) and cannot break.
6. src/runtime.ts: LOCUTUS_THRESHOLD constant beside the siblings
   (src/runtime.ts:98, :103) reading THATCH_LOCUTUS_THRESHOLD, default
   0.60. A locutus fire block after the behavior fire (:2593-2620):
   gated on locutusEnabled(loadConfig()) read per message; scan ["global"];
   on items, push a synthetic part and the toast, in its own try/catch so
   a locutus failure never costs the earlier nudges. The third scan reuses
   the message embedding already computed for the sibling fires - one
   more cosine pass over locutus_matchers, not another embedding (the
   documented pattern at src/runtime.ts:2593-2594).
7. src/flush.ts: a locutus tier in computePluginStage. The tier block
   (:154-190) fires recall, prediction, and behavior on one shared
   embedding, each in its own try/catch; a fourth tier slots after the
   behavior tier with the same shape: gated on
   locutusEnabled(loadConfig()), scanning ["global"] (the sibling tiers
   scan [deps.repo, "global"] - do not copy their stores), threshold
   THATCH_LOCUTUS_THRESHOLD read from process.env inline (the form the
   sibling tiers use at :174 and :181, not step 6's runtime constant),
   rendering via locutusNudge, failure logged
   to stderr and never swallowed (the house hook rule the sibling tiers
   follow). This is the fire site for the DEFAULT Claude Code setup:
   `thatch setup --claude` defaults to the plugin regime on new Claude
   Code (src/cli/commands/setup.ts:146-157, "the front door"), and that
   regime deactivates the standalone hooks path step 8 wires - without
   this tier, locutus auto-fire silently never reaches plugin-regime
   sessions. Test home: tests/flush.test.ts, with the same honest
   disclosure step 8 carries: no test invokes computePluginStage today
   (src/mcp.ts:329 is its only production caller; tests/mod.test.ts:351
   mocks the seam), and flush.test.ts covers the extraction tier, not
   the nudge tiers. The locutus tier tests are net-new stage-tier
   coverage; until they exist, an edit that breaks the sibling tiers
   fails no test - so the tier tests land with, or before, the change.
8. src/sideband.ts and src/cli/commands/hook-commands.ts: the "locutus"
   method and its flush-tools call. The helper routes through the widened
   unwrapNudge (src/sideband.ts:199-214) for the version-skew fallback.
   The MatchResponse type gains a locutus field (the interface at
   src/sideband.ts:35-48), and a LocutusNudgeItem type mirrors
   PredictionNudgeItem/BehaviorNudgeItem for the db.ts and prompts.ts
   imports.
   The locutus arm joins the existing Promise.all (hook-commands.ts:
   215-219), preserving the parallel shape rather than serializing a
   fourth socket round-trip. The locutus arm passes ["global"] as its
   stores argument - the sibling
   arms pass [repo, "global"] (src/cli/commands/hook-commands.ts:
   216-218), so following them blindly would violate the pinned-global
   architecture and the dedup-scan invariant. The arm is gated on
   locutusEnabled(loadConfig()) the same way step 6 gates the opencode
   path: on MCP hosts the per-message toggle read happens here, and an
   ungated arm would keep firing locutus nudges in Claude Code/Cursor for
   a user who disabled the feature. This arm serves the hooks regime;
   the plugin regime is served by step 7's stage tier. (If the locutus arm wants an isolated
   CLI test surface later, the flush-predictions subcommand at
   hook-commands.ts:356 is the precedent.)
   The flush-tools wiring site has no automated coverage today (no test
   imports hook-commands.ts; uc-009 exercises only the write, extraction,
   json, and skew tiers) - so this step carries a test-first dependency:
   extend uc-009's run() with a live sideband-server tier step (or
   extract the tier-2 block into a testable function beside the src/
   flush.ts helpers) BEFORE adding the locutus arm. Until then, an edit
   that breaks the existing three sideband calls fails no test.
11. The writing skills reference the engine (Jeff, 2026-12-02, scope
    addition): thatch-clear-writing gains a "The user's drafting voice"
    section after its dedicated-skills precedence paragraph, and
    thatch-pr-description and thatch-ticket-description gain the same
    section before their Prose style sections - consistent wording
    across all three: if thatch_locutus_query is available and enabled,
    query it with the drafting surface as context before drafting and
    apply surfaced rules over the skill's generic sentence style
    (structure still governs; empty or [disabled] means the skill
    governs as written). The prompt Clear-writing floor is deliberately
    NOT touched: the locutus formation section is the floor-level
    carrier, the skills carry the loaded-skill case, and the floor
    already points at the skill. Skill bodies are pinned only by
    toContain phrases (no counts), so no test changes; the employer
    sweep covers the shipped bodies.
9. src/env-knobs.ts: THATCH_LOCUTUS_THRESHOLD entry (same commit as step
   6's constant). The registry description states the dual use - also
   the locutus_query matcher floor - mirroring the prediction knob's entry
   text (src/env-knobs.ts:76-79).
10. src/cli/commands/config-command.ts: the `thatch config` subcommand as
   a typed Subcommand registered in REGISTRY (src/cli/registry.ts, the
   single ordered array whose listing order is the help order; help
   pages generate from it, so no hand-maintained usage text). The
   testable logic lives in src/ (bin/thatch is outside the test surface;
   the src/flush.ts and src/memory-write.ts precedent): a module holding
   key-path resolution, value parsing against the target field's zod
   type (boolean, number, string, enum), and validation errors that
   teach. The command reuses loadConfig/saveConfig and the section merge
   functions from src/config.ts - it must not reimplement config_set
   logic (the remember-subcommand split: parsing in src/, no tool-logic
   duplication), and it inherits config_set's data-loss guard: a set is
   refused when loadConfig returned a parse warning, because saveConfig
   replaces the whole file and would silently discard whatever the user
   hand-wrote (the refusal pattern at src/tool-defs.ts:2023-2033). The
   command's logic needs no database: configFilePath resolves beside
   thatch.db, a missing file reads as the empty config, and saveConfig
   creates the directory. The dispatcher still constructs ThatchDB for
   every subcommand (the constructor opens eagerly, src/db.ts:158), so
   thatch.db is created if absent - the same side effect every
   subcommand has; the user docs make no no-database promise. The
   read-only environment section (rendered from ENV_KNOBS, not the
   file) is listed but refused on set, with a pointer to the shell.
   Free-text values (locutus.profile) are the joined remainder of argv,
   so shell quoting carries spaces.

## Tests and QA

- tests/locutus.test.ts: DB-layer CRUD, scoring, edge weights, provenance,
  delete cascades (template: tests/behavior.test.ts). Plus one
  close-then-use locutus case: the existing facade-rebuild test only
  exercises the ChatStore path after close (tests/db.test.ts:1184-1194),
  so a wrong #open rebuild of #locutusStore would pass every existing test.
- Tool execute tests in the shared tool-defs test file
  (tests/tool-defs-memory-prediction-behavior.test.ts is the existing
  home): update guards (signal-value refusal, all-four validation),
  query accept-then-teach, delete id-exact floor with did-you-mean, list,
  disabled-tool refusal.
- Runtime tests: auto-fire injects when enabled and rules exist; silent
  when disabled; silent when enabled but empty; capped preamble renders;
  truncation disclosure fires past the cap. Template:
  tests/plugin-nudge-tiers.test.ts (the seeded-matcher auto-fire home:
  seed helpers :58-66, prediction and behavior fire tests :180-247) and
  the staleness-style seeded test in tests/opencode-v2-adapter-prompts.
  test.ts:104-112. The QUERY_PREFIX strip is real and already handled in
  the shared harness every consumer imports
  (tests/mocks/v2-harness.ts:28-42: without the strip, a passage-embedded
  seeded matcher can never be re-found by the query-embedded nudge path).
- Sideband round-trip test for the "locutus" method (template: the
  behaviors round-trip at tests/sideband.test.ts:167-192), including the
  version-skew case: an ok:false unknown-method response resolves to
  null, not a crash.
- Config tests: locutus schema strictness, mergeLocutusPrefs, null-unset,
  config_get/config_set round-trip (template: tests/config.test.ts:54,
  :257).
- Config CLI tests: the validation matrix - unknown key with
  did-you-mean, wrong type with the expected type named, enum miss with
  acceptable values listed, get/set round-trip, --unset restoring the
  default, nested alerts.pause.mode paths - driven against a temp config
  path, no database needed.
- Env-knobs drift test picks up the new knob automatically; the same
  commit carries the registry entry and the constant.
- Count and list surfaces that change with four new tools, all named:
  tests/tool-defs-catalog-session.test.ts:15 (TOOL_DEFS hard count and
  the exact name list at :17-65), tests/mcp.test.ts:124-126 (shared-tool
  count), tests/qa/auto/uc-059-tool-prefixing.ts (hand-maintained
  expected tool-name list). The adapter-caps registration test
  (tests/opencode-v2-adapter-caps.test.ts:109-112) iterates TOOL_DEFS
  dynamically and needs no change. QA uc-088's schema check is a lower
  bound and passes untouched. Counts live in these tests - never in docs
  prose.
- New QA use case tests/qa/auto/uc-154-locutus-engine.ts: toggle-off
  refusal and nudge silence; toggle-on with a seeded rule fires at a
  drafting-shaped message and renders the capped preamble. Follow the
  runner pattern in tests/qa/runner.ts.
- New QA use case tests/qa/auto/uc-156-config-cli.ts: list, get, set,
  --unset, and the teaching errors, through the real bin/thatch
  dispatcher.
- uc-088's EXPECTED_TABLES list gains the four locutus tables (the
  check is a lower bound either way, but the house rule is to update
  existing QA use cases).
- UC numbering hazard (house memory, reconfirmed by the intake desk):
  parallel workers have collided on the next sequential uc number
  before. Re-check tests/qa/auto at implementation start and again
  before committing, or land empty placeholder files early to reserve
  the numbers. Allocation as of 2026-12-02 (intake desk): uc-153 is the
  desk's upgrade-nudge fix, uc-155 the coordinate command; locutus
  holds uc-154 and uc-156.

## Documentation

Two-tier, per house convention:

- docs/dev/features/locutus-engine.md: architecture, tables, fire path,
  sideband method, config section, the deltas from the prediction engine
  (template: docs/dev/features/behavior-engine.md).
- docs/user/locutus-engine.md: what it does, how to enable and disable, the
  profile field, what the tools do, limitations. Must state: rules are
  global and fire in every project on this machine; no corpus capture -
  rules are agent-minted from corrections; the THATCH_LOCUTUS_THRESHOLD
  process-population caveat; the downgrade boundary and the
  mixed-version shared-config caveat (an older thatch process on the
  same machine ignores the whole config once a newer one writes a
  locutus section); the MCP restart caveat; and the profile-only trap - a profile set with no rules minted
  never renders, silently, because the preamble rides the fire and no
  matcher exists to fire it (template:
  docs/user/prediction-engine.md).
- Touch: docs/user/README.md index and tool table,
  docs/dev/features/sideband.md,
  nudge-pipeline.md, and multi-host.md (a fourth fire, delivered through
  three sites: opencode runtime, plugin stage, hooks sideband),
  docs/dev/features/database.md (new tables), docs/user/cli.md and
  docs/dev/features/cli.md (the config subcommand), and the root
  README's engine list (README.md:88-89 enumerates the prediction and
  behavior engines; locutus joins them).
  After the change, grep the docs for stale counts and lists.

## Out of scope (v1)

- Exemplar bank and corpus capture (deferred; the on-disk corpus and
  profile.md remain the manual source).
- Automated harvesting or distillation from host transcripts.
- Locutus dedup pair machinery (the prediction_dedup_pairs analog) and
  hygiene lines.
- Per-project locutus scoping.
- Migration of the user's existing hand-written style memories or
  profile.md into the engine; seeding happens conversationally through
  locutus_update. If default locutus rules are ever wanted, the precedent is
  src/seed-behaviors.ts (key-stamped rationale, called by both plugin and
  MCP at startup) - do not reinvent it.
- Fixing prediction_update's own deferred-transaction race (pre-existing,
  same class; noted above).
- A depth-aware beginImmediate() in the sqlite layer.
  src/sqlite-compat.ts:76-81 documents the mixing hazard; the fix lets
  manual write-lock-first blocks compose with transaction()-wrapped
  calls, and lets remember()/forgetEntry drop their manual depth
  bypass. Until it exists, prediction_update and locutus_update share the
  deferred transaction's latent read-snapshot race.
- Memoizing the sideband server's per-connection embedding (after this
  change a Claude Code prompt is embedded four times per UserPromptSubmit,
  once per method's connection; a text-to-embedding cache would fix all
  four at once - future work, noted for the record).

## Decisions (Jeff, 2026-12-02)

1. Toggle default: ON. Inert until rules exist (zero injection tokens);
   the formation section's fixed few prompt lines are the accepted cost
   of the default.
2. Formation posture (a): the section ships for all enabled users from
   the start. Rationale: make the right thing the easiest thing - when
   the LLM notices a pattern in the user's phrasing, updating the model
   is one tool call the prompt already taught. The broadcast consequence
   stands and is documented: rules minted from a confidential work
   correction fire in personal projects too.
3. MCP parity: confirmed. Delivery follows the prediction engine per
   host regime: in-process per-prompt tiers in the plugin stage on the
   Claude Code plugin regime (the default on new Claude Code), and the
   sideband flush-tools arm on the hooks regime. The tools arrive after
   the host's thatch process restarts.
4. Naming: locutus replaces voice everywhere (engine, tables, tools,
   config section, knob, sideband method, docs). Nothing was built under
   the old name, so the rename is free; the notifications-voice
   collision disappears with it.
5. New scope: the `thatch config` CLI subcommand (see API surface diff)
   covers every config option with schema validation, not just the
   locutus toggle.

## Accepted risks

- The default posture's prompt cost (decision 2): every
  enabled user pays the formation section whether or not anyone drafts on
  their behalf. Mitigation: the section is capped at a handful of lines;
  toggle-off removes it.
- The deferred-transaction read-snapshot race, shared by
  prediction_update and locutus_update (same class, pre-existing). The
  BEGIN IMMEDIATE alternative does not compose (Implementation step 4);
  the depth-aware beginImmediate() fix is recorded as future work so a
  future change does not mistake the shared race for
  locutus-introduced.

## Refinement log

- Round 1 (deep mode, seven lenses in parallel): consistency audit FAILED
  on a blocking contradiction (the ON-empty "zero prompt tokens" claim
  vs formation-instructions-by-default); rerooted at the state matrix row
  and re-derived the default-posture story - the matrix now states the
  prompt cost, and the posture itself became open question 2 rather than
  being silently resolved. Evidence audit FAILED on one BROKEN citation
  (tests/opencode-v2.test.ts, which does not exist); repointed to the two
  real test files, verified in source. Folded: hidden-problems findings
  (BEGIN IMMEDIATE write path, render-time profile cap, unwrapNudge
  version-skew routing, flush-tools test-first dependency, global
  broadcast disclosure, MCP restart caveat, threshold process
  populations, downgrade version boundary); pattern/reuse findings
  (six-site config wiring enumeration, prompt tool-name inventories,
  locutusVerb helper, disclosureLine union widening, withDidYouMean,
  count-pinning surfaces, seed-behaviors precedent named); alternatives
  verdict (engine shape wins; "why not profile text alone" section added;
  third-scan cost stated); archaeology verdict (no recorded intent
  violated; no prior voice feature; store-param rationale unknown and
  not load-bearing); safe-to-modify verdict (hook-commands.ts
  refactor-first with test-first dependency; close-then-use locutus test
  added). Rejected: none outright - one hidden-problems suggestion
  (gate the formation section on rules existing) became an open question
  instead of a change, because the chicken-and-egg argument cuts against
  it and the decision is the user's.
- Round 2 (quick mode, fresh reviewer): both audits PASS, no blockers.
  Two should-fixes folded: step 4's config wiring enumeration grew from
  six to eight sites (the config_set args schema entry at
  src/tool-defs.ts:1946-1961 and the sectionFieldChecks row at
  :1983-1988, both verified in source), and step 7's flush-tools arm
  gained the locutusEnabled(loadConfig()) gate and the ["global"] stores
  argument (the sibling arms pass [repo, "global"] at
  hook-commands.ts:216-218; following them blindly would break the
  pinned-global architecture, and an ungated arm would keep nudging on
  MCP hosts for a user who disabled the feature). Nice-to-haves folded:
  an explicit enabled:true transition row (identical to unset), the
  disclosureLine kind value "locutus rules" for readable disclosure text,
  and flush-predictions noted as the isolated-CLI-test precedent.
  Rejected: none.
- Round 3 (quick mode, fresh reviewer): evidence audit FAILED on one
  MISQUOTE with a genuine reroot - the BEGIN IMMEDIATE write path
  mandated in round 1 does not compose. The repo's hardened pattern
  (remember/forgetEntry) works only because every call inside its
  manual block is raw SQL; locutus_update's cloned shape calls createEdge,
  which is wrapped in db.transaction, and a manual BEGIN IMMEDIATE block
  bypasses the depth counter so the nested call throws
  ("cannot start a transaction within a transaction", the documented
  hazard at src/sqlite-compat.ts:76-81). Re-derived from the reroot:
  locutus_update uses the twin's deferred transaction, the shared race is
  recorded as an accepted risk, and a depth-aware beginImmediate() in
  the sqlite layer is named as the future fix that would harden both
  engines. Consistency audit PASSED. Should-fixes folded: the
  profile-only trap added to the user-docs must-state list (a profile
  with no rules minted renders nothing, silently); the formation
  section now teaches locutus_query before drafting (the auto-fire
  matches the user's message, so agent-initiated drafts never trigger
  it alone). Nice-to-haves folded: profile:null transition row; the
  env-knob registry description pinned to state the dual use.
  Rejected: none.
- Round 4 (quick mode, fresh reviewer): CONSENSUS. No blockers, no
  should-fixes, evidence audit PASS (zero findings across roughly 90
  citations), consistency audit PASS (zero contradictions, zero term
  drift), all premises verified - including an independent confirmation
  of the round-3 transaction reroot against the depth-counter mechanics
  in src/sqlite-compat.ts:229-260. Two nice-to-haves folded after the
  audits as a disclosed post-audit editorial touch: the sideband step
  now names the MatchResponse locutus field (src/sideband.ts:35-48) and
  the LocutusNudgeItem type, and the wrapper line-count estimate was
  dropped for the source reference (counts drift; the class is the
  truth). The user accepts this revision unaudited. Plan status:
  consensus, ready for the open questions and implementation.
- Round 5 (post-consensus revision, Jeff's rulings 2026-12-02): all four
  open questions answered and folded as the Decisions section - default
  ON, formation posture (a) with the right-thing-is-easiest-thing
  rationale, MCP parity confirmed, and a full rename from voice to
  locutus (nothing was built under the old name, so the rename was free;
  the notifications-voice collision disappears, and the accepted-risk
  entry for it was removed). Formation expanded per Jeff's instruction:
  the model updates when it notices a pattern in the user's phrasing,
  not only on explicit corrections. New scope folded: the general
  `thatch config` CLI subcommand (REGISTRY-registered, schema-derived
  key validation, teaching errors, field-level merge, --unset), with
  tests, QA uc-154, and cli.md docs. Dropped the version number from
  the semver section per the no-versions-in-plans preference. This is a
  post-consensus revision; the next round re-audits the whole plan in
  full, new surfaces included.
- Round 6 (quick mode, fresh reviewer, post-rulings re-audit): evidence
  audit PASS, consistency audit PASS (one term-drift), but one BLOCKER
  found and folded: the plan wired two fire sites (opencode runtime,
  hooks-regime sideband) and missed the third - computePluginStage in
  src/flush.ts, the per-prompt tier block that is how nudges deliver on
  the DEFAULT Claude Code plugin regime (thatch setup --claude defaults
  to it on new Claude Code, and the regime deactivates the hooks path).
  Without a locutus tier there, auto-fire silently never reached
  plugin-regime sessions, and decision 3's "delivery through the
  sideband" premise was false on that regime. Folded: new step 7 (the
  stage tier, same gate, ["global"] stores, own try/catch, stderr
  failure lines, tests/flush.test.ts home), decision 3 reworded to
  per-regime delivery, the architecture and matrix now name all three
  sites. Should-fixes folded: the thatch config set path inherits
  config_set's failed-parse refusal (the data-loss guard at
  src/tool-defs.ts:2023-2033); the config_get section renderers move
  from module-private tool-defs to src/config.ts for CLI reuse; the
  plan file itself renamed docs/plans/voice-engine.md to
  docs/plans/locutus-engine.md; "base-form style statements" term drift
  fixed; the semver claim softened to "no breaking changes" with the
  additive type surface named; the CLI step no longer implies no
  database is created (the dispatcher opens ThatchDB for every
  subcommand). One reviewer claim rejected after source check:
  "plugin_stage tool at src/mcp.ts:329" - no plugin_stage reference
  exists in src/mcp.ts; the stage's verified entry points are the flush
  tier block and the setup default. Nice-to-haves all folded. Another
  post-consensus revision; the next round re-audits.
- Round 7 (quick mode, fresh reviewer, post-blocker re-audit): no
  blockers; consistency audit PASS; evidence audit FAILED on one
  MISQUOTE with a reroot at step 7's test-home sentence - the round-6
  fold called tests/flush.test.ts "the stage-tier coverage" when no
  test in the repo invokes computePluginStage at all (src/mcp.ts:329 is
  its only production caller; flush.test.ts covers the extraction
  tier). Re-derived: step 7 now carries the same honest coverage
  disclosure and test-first posture as step 8, with the tier tests
  landing with or before the change. Should-fixes folded: the step 4
  enumeration grew to nine sites (the merge-application block at
  src/tool-defs.ts:2057-2076, whose omission yields a silent no-op
  [saved]); two self-inflicted rename artifacts fixed ("drafting-locutus
  rules" in the synopsis, the nudge header now the plain sibling-style
  "[thatch] Drafting voice"); the stage tier's threshold is read from
  process.env inline like its siblings, not step 6's runtime constant.
  Nice-to-haves folded: the thatch config CLI's treatment of the
  read-only environment section (listed, set refused with a shell
  pointer); the matrix transition rows apply to both write paths
  (config_set tool and thatch config CLI); the docs touch list names
  the README engine list (README.md:88-89). Intake-desk hazards pinned
  (lrrr, 2026-12-02): the uc-numbering collision check in the tests
  section, and the implementation preamble's citation-drift note
  (verify anchors against current main at implementation start, prefer
  symbol anchors - e49c0bc already shifted the prompts.ts ranges).
  Another post-consensus revision; the next round re-audits.
- Round 8 (quick mode, fresh reviewer): both audits PASS, zero citation
  findings, all ten steps CORRECT, no blockers. Two should-fixes and
  three nice-to-haves folded. Should-fix 1 (integrity defect, my own
  process error): the refinement log had Round 6 appended twice and
  Round 7 three times, byte-identical - the fold scripts exit before
  writing on failure, but the log-append heredocs ran anyway (the
  trailing-command-reports-success failure class). Deduplicated; the
  log-append now runs only after its script exits 0. Should-fix 2: the
  downgrade note now covers mixed-version installs sharing one config
  file (an older thatch process - npm global and opencode-plugin
  versions drift independently - ignores the whole config, including
  chat and notifications, once any newer process writes a locutus
  section; more likely in practice than an actual downgrade), in both
  the semver section and the user-docs must-state list.
  Nice-to-haves folded: the docs touch list names the user-README tool
  table; uc-088's EXPECTED_TABLES gains the four locutus tables; the
  CLI's free-text set form joins the argv remainder so shell quoting
  carries spaces.
- Round 9 (quick mode, fresh reviewer): both audits PASS, zero citation
  findings, no blockers, all ten steps CORRECT, the refinement log
  verified integral (eight distinct rounds, no duplicates). Two
  should-fixes were wording-only and fold in this final editorial pass
  per the loop's editorial-batching rule: the header status line was
  stale (still said round 1; now names the consensus and the
  post-consensus re-audits), and one banned term ("imperative style
  statements") in step 5 became "imperative, base-form locutus rules".
  Two nice-to-haves folded: step 8 now says the locutus sideband call
  joins the existing Promise.all rather than serializing a fourth
  socket round-trip, and step 5 notes the MCP builder's regime
  parameter (src/prompts.ts:591) with the formation section landing in
  the shared body for both regimes. These four post-audit touches are
  wording-level and unaudited; the user accepts them with this
  disclosure. Plan status: CONSENSUS, implementation-ready.
