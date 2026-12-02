/**
 * Shared env-shaping helpers for tests that spawn child processes.
 */

/**
 * Drops undefined-valued keys from an env object before a spawn. Bun
 * STRINGIFIES undefined env values to the literal "undefined" where Node
 * drops them, so an env object built by spreading partial records hands
 * the child XDG_CONFIG_HOME="undefined" or HOME="undefined" - and the
 * child then derives relative junk paths from them (the undefined-env
 * debris class: uc-103/106/120 polluting the suite process, uc-141's
 * runtime boot writing undefined/opencode/skills). Node's drop semantics
 * are the contract here.
 */
export function dropUndefinedEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}
