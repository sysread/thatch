# Locutus Engine (User Drafting Voice)

A statistical model of the user's writing voice: how they phrase things,
which register fits which drafting surface. Captures "when drafting on
surface X, write like Y." Mirrors the [prediction
engine](prediction-engine.md) architecture but serves a different purpose:
predictions model what the *user* wants decided; behaviors model what the
*LLM* should do; locutus models *how the user writes*, so prose drafted on
their behalf matches their voice instead of generic assistant prose.

Named for Locutus (the Landru naming line - both Star Trek; Latin for
"having spoken"). Unrelated to the notifications config's spoken `voice`.

## What it does

- Four tools: `locutus_update`, `locutus_list`, `locutus_delete`,
  `locutus_query`. All defined in `src/tool-defs.ts`.
- Auto-fires at every user message on all three nudge delivery sites:
  the opencode `chat.message` hook, the Claude Code plugin stage's tier
  in `src/flush.ts`, and the hooks-regime sideband arm. Embeds the
  prompt, cosine-matches against locutus matchers, injects scored rules
  as a synthetic nudge part under a `[thatch] Drafting voice` header.
- Confirm/disconfirm/soft feedback adjusts Bayesian confidence: confirm
  means the user accepted a draft as written, disconfirm means they
  rewrote or rejected it, soft is a weak disconfirm.
- A config-held style profile (`locutus.profile`) carries universal
  stats and rules (median sentence length, punctuation habits) as a
  capped preamble on every fired nudge - universal facts have no
  matcher, so they ride the fire instead of abusing the edge model with
  a catch-all.
- A config kill switch (`locutus.enabled`, default on) turns the feature
  entirely dark: every tool refuses with a `[disabled]` reply naming the
  re-enable path, the nudge never fires on any host, and the prompt's
  formation section is omitted at the next startup. Inert until rules
  are minted - no matchers means no nudge, whatever the toggle says.

## How it works

### Data model: matchers, rules, edges, provenance

Four tables in SQLite - same shape as the prediction and behavior
engines:

- **Locutus matchers** - drafting-surface descriptions (when the rule
  applies: "drafting a Slack post for the user", "explaining a concept
  to the user"). Embedded, cosine-matched at every fire site. Capture
  "when."
- **Locutus rules** - drafting-voice statements (how to write: "short
  declarative sentences", "dry humor, never cute"). Base-form
  statements; renderers prefix the evidence verb ("try" / "apply").
- **Edges** - weighted matcher-to-rule links. Many-to-many.
- **Provenance** - audit trail of every signal with detail and
  timestamp.

### Global store pinning

Every row carries `store = "global"`. The drafting voice belongs to the
person, not the repo, so:

- No tool takes a store parameter; writes are pinned to `global`.
- Every fire site scans `["global"]` alone (predictions and behaviors
  scan `[repo, "global"]`).
- The write-time dedup scan is also `["global"]` - the same set the
  fire sites scan, honoring the dedup-scan-equals-fire-scan invariant
  (`dedupScanStores` in `src/tool-defs.ts`).

Consequence: a rule minted from a correction in one project fires in
every project on the machine. This is deliberate and documented in the
user guide.

### Confidence model (Bayesian posterior)

Same formula and constants as the prediction engine (`src/scoring-engine.ts`):
`confidence = (confirm_count + K * P0) / (confirm_count + disconfirm_count + K)`
with K = 5, P0 = 0.5. Same shrinkage and relevance-gated properties: a
single confirm is plausible, not reliable; untested rules stay at P0.

### Update (`locutus_update` tool)

Parameters: `matcher` (drafting surface), `rule` (the style statement),
`signal` (confirm / disconfirm / soft / create), `rationale` (why).

Runs in a single deferred DB transaction (the `prediction_update`
pattern):

1. **Signal-value guard** - a matcher or rule that is exactly a signal
   enum value is refused before any write (the cross-wired-argument
   slip class).
2. **Rule dedup** - nearest existing rule in `global` above cosine
   0.85; else create.
3. **Matcher dedup** - nearest existing matcher above cosine 0.85;
   else create.
4. Edge (weight 1.0, `ON CONFLICT DO NOTHING`), then confidence
   adjustment for non-create signals (applied immediately so the first
   signal is not lost) and provenance.

The repo's manual `BEGIN IMMEDIATE` hardening (`remember()`/`forgetEntry`)
does not compose here: `createLocutusEdge` wraps itself in
`db.transaction`, and a manual `BEGIN IMMEDIATE` block bypasses the
sqlite layer's depth counter (the documented mixing hazard in
`src/sqlite-compat.ts`). The deferred transaction's latent read-snapshot
race is therefore shared with `prediction_update` - pre-existing class,
not locutus-introduced.

### Query and delete

- `locutus_query({ context })` - mechanical matcher match plus scored
  rules against `["global"]`. The context parameter carries the
  accept-then-teach guard (schema-optional plus an execute guard naming
  the key). Threshold reads the same env knob as every fire site, so
  the query and the auto-fire agree at any setting.
- `locutus_delete({ id, rule })` - id-exact delete (preferred), or a
  semantic match at cosine >= 0.85 that refuses rules under three
  words. Id misses get did-you-mean against the live id list.

### Auto-fire: three delivery sites

The prediction engine's delivery map, followed site for site:

1. **opencode** (`src/runtime.ts`): a fourth fire block after the
   behavior fire, reusing the message embedding (one embed, four
   lookups), gated on `locutusEnabled(loadConfig().config)` read per
   message, own try/catch, toast on surfacing.
2. **Claude Code plugin regime** (`src/flush.ts`): a fourth tier in
   `computePluginStage` after the behavior tier - this is the DEFAULT
   Claude Code setup (`thatch setup --claude` resolves to the plugin
   regime on new Claude Code, which deactivates the hooks path).
   Threshold read from `process.env` inline like its siblings.
3. **Hooks regime** (`src/cli/commands/hook-commands.ts`): a fourth arm
   in the flush-tools sideband `Promise.all`, passing `["global"]`
   (not the siblings' `[repo, "global"]`), gated per call. The sideband
   client routes through `unwrapNudge`, so an older sideband server's
   unknown-method answer degrades to a skipped nudge, never a crash.

Threshold: 0.60 (env: `THATCH_LOCUTUS_THRESHOLD`, also the
`locutus_query` floor). Renders via `locutusNudge` with the capped
profile preamble (2000 characters, truncated with a disclosure pointing
at `config_get`), the top 5 rules, a "Top 5 of N" disclosure line when
the cap bit, a handle-now line, and a snapshot footer naming
`locutus_query`.

### Formation instructions

The system prompt (both variants, all regimes) carries a short formation
section: mint or reinforce via `locutus_update` when the user corrects
a draft, states a style preference, or a pattern in their phrasing
becomes clear across turns; and call `locutus_query` before drafting on
the user's behalf (the auto-fire matches the *user's message*, so an
agent-initiated draft mid-task never triggers it). Ship posture: the
section is present for all enabled users - an agent never told the tools
exist will not mint the first rule - and is capped at a handful of
lines. `locutus.enabled: false` removes it at the next startup.

The three writing skills (thatch-clear-writing, thatch-pr-description,
thatch-ticket-description) each carry a "The user's drafting voice"
section instructing the agent to query locutus for the drafting surface
before drafting on the user's behalf - the loaded-skill counterpart to
the formation section, covering agent-initiated drafts the auto-fire
never sees.

## Interactions with other features

- **Nudge pipeline** ([nudge-pipeline.md](nudge-pipeline.md)): locutus
  auto-fire is the fourth fire. Shares the prompt embedding with recall,
  prediction, and behavior.
- **Prediction engine** ([prediction-engine.md](prediction-engine.md))
  and **behavior engine** ([behavior-engine.md](behavior-engine.md)):
  same four-table data model, same Bayesian confidence, same scoring
  engine base; separate tables and separate tools because the semantics
  differ. A prediction dedup scan never sees locutus rules and vice
  versa.
- **Scoring engine**: `src/scoring-engine.ts` provides the generic
  four-table scoring base. `LocutusEngine` (`src/locutus.ts`) is a thin
  wrapper with locutus table names.
- **Config** (`src/config.ts`): the `locutus` section (`enabled`,
  `profile`), `locutusEnabled()`, and `renderLocutusSection()` (the
  section renderers are homed in config.ts so the config tools and the
  `thatch config` CLI share them).
- **Sideband IPC** ([sideband.md](sideband.md)): hooks-regime hosts
  query rules via the sideband socket's `locutus` method.
- **CLI** ([cli.md](cli.md)): `thatch config locutus.enabled false` and
  friends - the validated key-value surface over the whole config file.

## Source files

| File | Role |
|------|------|
| `src/locutus.ts` | Thin wrapper around `ScoringEngine` with locutus table names |
| `src/scoring-engine.ts` | Generic four-table scoring engine with Bayesian confidence (shared base for all three engines) |
| `src/db.ts` | Locutus tables, lazy `#locutus` facade, delegation |
| `src/tool-defs.ts` | Four locutus tools with the full prediction guard set |
| `src/prompts.ts` | `locutusNudge` formatting, `locutusVerb` ("try" / "apply"), formation section, Argument shapes entries |
| `src/runtime.ts` | opencode fire block (site 1) |
| `src/flush.ts` | Plugin-stage tier (site 2) |
| `src/cli/commands/hook-commands.ts` | Hooks-regime sideband arm (site 3) |
| `src/sideband.ts` | `locutus` method for the hooks-regime path |
| `src/env-knobs.ts` | `THATCH_LOCUTUS_THRESHOLD` registry entry |

## Database tables

```sql
locutus_matchers(
    id          TEXT PRIMARY KEY,
    store       TEXT NOT NULL REFERENCES stores(name),
    description TEXT NOT NULL,
    embedding   BLOB,
    model       TEXT,
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
)

locutus_rules(
    id               TEXT PRIMARY KEY,
    store            TEXT NOT NULL REFERENCES stores(name),
    statement        TEXT NOT NULL,
    rationale        TEXT,
    embedding        BLOB,
    model            TEXT,
    confidence       REAL NOT NULL DEFAULT 0.5,
    confirm_count    REAL NOT NULL DEFAULT 0,
    disconfirm_count REAL NOT NULL DEFAULT 0,
    created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
)

locutus_edges(
    matcher_id      TEXT NOT NULL,
    locutus_rule_id TEXT NOT NULL,
    weight          REAL NOT NULL DEFAULT 1.0,
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    PRIMARY KEY (matcher_id, locutus_rule_id),
    FOREIGN KEY (matcher_id)      REFERENCES locutus_matchers(id) ON DELETE CASCADE,
    FOREIGN KEY (locutus_rule_id) REFERENCES locutus_rules(id)    ON DELETE CASCADE
)

locutus_provenance(
    id            TEXT PRIMARY KEY,
    locutus_rule_id TEXT NOT NULL,
    signal        TEXT NOT NULL,
    detail        TEXT,
    created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    FOREIGN KEY (locutus_rule_id) REFERENCES locutus_rules(id) ON DELETE CASCADE
)
```

Timestamp semantics match the sibling engines (see
[behavior-engine.md](behavior-engine.md)).

## Key invariants

1. **Global-only rows.** Every locutus row lives in `global`; every
   fire site and the write-dedup scan use `["global"]` alone. The
   dedup-scan-equals-fire-scan invariant holds with zero special cases.

2. **Deferred transaction, deliberately.** The manual `BEGIN IMMEDIATE`
   pattern does not compose with `createLocutusEdge`'s nested
   transaction wrapper (the `src/sqlite-compat.ts` mixing hazard); the
   shared read-snapshot race is accepted and recorded, with a
   depth-aware `beginImmediate()` in the sqlite layer named as the
   future fix for both engines.

3. **The same threshold everywhere.** `THATCH_LOCUTUS_THRESHOLD`
   (default 0.60) governs all three fire sites and the `locutus_query`
   floor, so the query's promises match what the nudges would surface.

4. **The profile is capped at render time** (2000 characters with a
   disclosure). It is the only unbounded component of an otherwise
   bounded nudge pipeline.

5. **The firewall principle applies** (as with predictions): the user's
   rewrites are the ground truth signal, never the agent's own
   judgment of its drafts.

6. **No automated capture.** Formation is agent-driven from
   corrections and observed phrasing patterns; thatch never reads the
   user's message corpus on its own. Corpus harvesting and an exemplar
   bank are explicitly out of scope for v1.
