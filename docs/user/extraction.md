# Fact Extraction

Thatch buffers your session's tool calls and extracts durable facts from
them into memories. This happens automatically, without any prompt from
you.

## How it works

1. **Buffering**: As the session runs, thatch records tool calls (read,
   edit, bash, grep, etc.) in an in-memory ring buffer (up to 20 per
   session), kept separately from the conversation history.

2. **Extraction**: When the session goes idle (after the agent's turn
   completes), the plugin creates a child session and prompts it to run
   the `thatch-fact-extractor` skill. The child fetches the buffered
   tool interactions via `thatch_get_extraction_payload` - no session id
   needed, the host resolves the child's link to your session
   automatically - extracts durable facts, and writes them as memories
   via `thatch_memory_remember`.

3. **Cleanup**: When the child finishes, the parent's buffer is
   drained and a toast notification shows the results (`💭 new: 2,
   updated: 1`). The child session is deleted.

## Displays of stored memories are not re-extracted

Tool outputs that display stored memory content (a `thatch show` CLI
call run through bash, the `thatch_memory_show` and
`thatch_memory_recall` tools) carry a marker line, and the extractor
never receives the displayed content. In its place the extractor sees
a short note saying the content was withheld. This is
deliberate: a display of a memory is not a new fact, and re-deriving
memories from displays polluted the store with near-duplicate echoes -
or worse, silently re-created a memory minutes after it was
deliberately deleted.

Displays that reach the pipeline through channels where thatch cannot
add the marker (quoted content in a file, piped output, old session
transcripts) are caught later instead: a deleted memory's content is
guarded by a
tombstone, and a write that matches it is held and surfaced rather than
saved (see the memory guide's "Deleted memories are guarded").

You see the toast. You do not see the nudge or the child session in your
conversation - the child may appear only in the session's subagent
surface. The extraction runs in the background and does not interrupt
your conversation. The child is linked to your session as a subagent,
so the mobile and web conversation lists never show it.

## Fallback path (Claude Code and Cursor)

On MCP hosts (Claude Code, Cursor - hosts that speak the Model Context
Protocol), there is no SDK client to create
child sessions, so extraction rides the next user message as a nudge.
The two hosts deliver it differently:

- **Claude Code (inline)**: the nudge prints the queued interactions
  directly into the conversation (or names the queue file when they are
  too large to print). The agent processes them in its own context - no
  sub-agent - then calls `thatch_extraction_done` to acknowledge.
- **Cursor (dispatched)**: the nudge tells the agent to dispatch a
  sub-agent for the fact-extractor skill, which fetches the payload with
  `thatch_get_extraction_payload`, then calls `thatch_extraction_done` to
  acknowledge.

On both hosts the nudge tells the agent to handle extraction on the turn it
arrives. The agent must not add it to its task list or report it as
remaining work.

On these MCP hosts the session id from the nudge is still passed along
with the acknowledgment: their hook processes have no way to know which
session is calling, so the id itself is the signal that drains the queue.
Everywhere else - opencode, and Claude Code installs running the plugin
regime rather than the hooks fallback - the host
resolves the calling session itself - no id is ever copied, so a
mistyped id cannot make an extraction run see an empty queue and
quietly save nothing.

## What gets extracted

The fact-extractor skill decides what is worth saving. It looks for:

- Durable project facts (architecture, conventions, design decisions)
- Non-obvious gotchas and footguns
- Data model relationships
- User preferences and corrections

It does NOT save:

- Point-in-time facts (current file locations, line numbers, function
  names)
- Commit hashes or branch-specific history
- Anything re-derivable from the codebase faster than recalling it

## Configuration

- `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true`: enables async
  extraction (child sessions run in the background).
  Without this, extraction still works but the child session runs
  synchronously (it runs during your agent's turn and can briefly block
  it). Put it in your shell rc,
  `mise.toml [env]`, or `.envrc`. OpenCode only; not needed for
  Claude Code or Cursor.

## Limitations

- The buffer caps at 20 tool interactions per session. If the session
  runs long, older interactions are dropped before the extraction fires.
- Extraction only runs when the session goes idle. If the agent is
  continuously active, the buffer grows until 20 and then stops
  recording.
- The fact-extractor is an LLM. Its quality depends on the model.
  Weak models may miss durable facts or save point-in-time noise.
- Compaction does not affect the buffer. The buffer is kept separately
  from the conversation, so compressing the conversation leaves it intact.

See [memory.md](memory.md) for the memory system the extractor
writes to.
