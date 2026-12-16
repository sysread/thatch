/**
 * The top-level subcommand registry. The dispatcher resolves the first
 * CLI token against this list; listing order here is help order.
 */
import type { Subcommand } from "./types";
import { stores, list, show, forget, search, remember, tombstones } from "./commands/memory";
import { mcp, reminder, hygiene, prime, embedDaemon } from "./commands/misc";
import { setup } from "./commands/setup";
import { doctor } from "./commands/doctor";
import { bufferBatch, bufferTool, flushTools, chatNotify, flushPredictions } from "./commands/hook-commands";
import { session } from "./commands/session";
import { chat } from "./commands/chat";
import { notifications } from "./commands/notifications";
import { config } from "./commands/config-command";
import { userModel } from "./commands/user-model";

export const REGISTRY: Subcommand[] = [stores, list, show, forget, search, remember, tombstones, mcp, embedDaemon, reminder, hygiene, prime, bufferBatch, bufferTool, flushTools, chatNotify, flushPredictions, setup, doctor, notifications, config, session, chat, userModel];
