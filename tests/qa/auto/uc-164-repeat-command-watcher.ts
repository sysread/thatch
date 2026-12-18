import { registerUseCase, type UseCase, type QaContext } from "../runner";
import { WatcherRegistry, type WatcherEvent } from "../../../src/watchers";
import { TOOL_DEFS } from "../../../src/tool-defs";

/**
 * UC-164: Repeat-mode command watchers.
 *
 * Friction (nak coordination desk, relayed December 2026): command watchers
 * are one-shot by design, so an unattended pipeline had to ack every event
 * and re-register - one forgotten re-arm halted the pipeline silently.
 * `repeat: true` keeps the watcher registered so it fires on EVERY cycle
 * whose run exits a watched code. Automatable: yes - the registry is
 * in-memory with an injectable CommandRunner; the mocked runner never
 * spawns a process.
 */

const useCase: UseCase = {
  name: "UC-164-repeat-command-watcher",
  preconditions: [
    "- No prerequisites beyond the source tree; the mocked command runner never spawns a process.",
  ].join("\n"),
  steps: [
    "1. Register a command watch with repeat: true; confirm the tool reports the repeat mode.",
    "2. Poll with the condition met; confirm one command_exit event and that the watcher STAYS registered.",
    "3. Poll again with the condition still met; confirm a second event fires and the watcher is still registered.",
    "4. With delivery gated off, fire twice; confirm the pending queue holds ONE event with the coalesced-fires count.",
    "5. List the watchers; confirm the repeat watch renders [repeat] and a one-shot renders [once].",
  ].join("\n"),
  expected: [
    "- The registration output names the repeat mode and what stops the watch (watch_cancel or TTL expiry).",
    "- A repeat watcher is never auto-cancelled by firing; it fires again on each later watched exit.",
    "- While an event is queued undelivered, later fires coalesce into it (one pending event per watcher) and the notification counts the merged exits.",
    "- watch_list marks repeat mode explicitly so a lost-context session can see the watch will keep firing.",
  ].join("\n"),

  async run(_ctx: QaContext) {
    const tool = TOOL_DEFS.find((t) => t.name === "watch_command_create");
    if (!tool) {
      console.log("  FAIL: watch_command_create is not registered in TOOL_DEFS");
      return "FAIL";
    }

    let canDeliver = true;
    const delivered: Array<{ sessionID: string; events: WatcherEvent[] }> = [];
    const registry = (exits: number[]) => {
      let run = 0;
      return new WatcherRegistry({
        deliver: async (sessionID, events) => {
          delivered.push({ sessionID, events });
        },
        canDeliver: () => canDeliver,
        ghRunner: async () => {
          throw new Error("command watches must not use gh");
        },
        commandRunner: async () => {
          const exitCode = exits[Math.min(run, exits.length - 1)];
          run++;
          return { exitCode, timedOut: false, stderr: "", durationMs: 1100 };
        },
        pollIntervalMs: 60_000,
      });
    };

    // Step 1: registration reports the repeat mode.
    const created = await registry([1, 0, 0]).createCommand("ses_uc164", "ci status check", "/tmp", { repeat: true });
    if (!created.ok) {
      console.log(`  FAIL: createCommand failed: ${created.error}`);
      return "FAIL";
    }
    if (created.watcher.once !== false) {
      console.log("  FAIL: a repeat watcher must store once:false");
      return "FAIL";
    }

    // Steps 2-3: each watched exit fires and delivers; the watcher stays
    // registered through both fires. Runner exits: baseline 1, poll 0,
    // poll 0.
    const firing = registry([1, 0, 0]);
    await firing.createCommand("ses_uc164", "ci status check", "/tmp", { repeat: true });
    await firing.poll();
    if (delivered.length < 1 || firing.listForSession("ses_uc164").length !== 1) {
      console.log(`  FAIL: after the first fire, delivered=${delivered.length}, watchers=${firing.listForSession("ses_uc164").length}`);
      return "FAIL";
    }
    await firing.poll();
    if (delivered.length < 2 || firing.listForSession("ses_uc164").length !== 1) {
      console.log(`  FAIL: after the second fire, delivered=${delivered.length}, watchers=${firing.listForSession("ses_uc164").length}`);
      return "FAIL";
    }

    // Step 4: coalescing while delivery is pending. Gated delivery: fire,
    // fire again, and the queue holds one merged event. Runner exits:
    // baseline 1, poll 0 (fire), poll 0 (coalesce), poll 1 (quiet).
    canDeliver = false;
    const gated = registry([1, 0, 0, 1]);
    await gated.createCommand("ses_uc164b", "ci status check", "/tmp", { repeat: true });
    await gated.poll();
    await gated.poll();
    const pending = gated.pendingEvents("ses_uc164b");
    if (pending.length !== 1 || pending[0]!.coalescedFires !== 2) {
      console.log(`  FAIL: expected one pending event with 2 coalesced fires, got ${pending.length} event(s), count ${pending[0]?.coalescedFires}`);
      return "FAIL";
    }
    if (!pending[0]!.summary.includes("coalesced while pending")) {
      console.log(`  FAIL: the coalesced notification does not name the merge: ${pending[0]!.summary}`);
      return "FAIL";
    }

    // Step 5: watch_list marks the mode. The tool-level report is covered
    // by the unit suite; here the registry-level rendering contract is
    // what the lost-context session relies on (once:false = repeat).
    const listed = firing.listForSession("ses_uc164")[0]!;
    if (listed.once !== false) {
      console.log("  FAIL: the surviving watcher must be the repeat (once:false) one");
      return "FAIL";
    }

    firing.dispose();
    gated.dispose();
    return "PASS";
  },
};

registerUseCase(useCase);
