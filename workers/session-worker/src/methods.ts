/**
 * Worker-side IPC method registry.
 *
 * Lives in its own module (not `index.ts`) because BOTH the dispatcher (`index.ts`)
 * and the session/plugin layer (`session.ts`) need it, and `session.ts` must not
 * import the entry point (that would be a cycle).
 *
 * Two kinds of entries live here:
 *  - `core` methods registered by `index.ts` at module load (the 14 forward methods)
 *  - plugin methods registered at session-creation time via `registerPluginMethod`
 *
 * Plugin methods are ALWAYS `<key>.<name>`, kernel methods `__core__.<name>`
 * (both enforced by the registry's prefix check). Ownership is the `source` field —
 * never parsed out of the string.
 */

import { IpcMethodRegistry, type IpcHandler } from '@pi-agent-platform/ipc-protocol';

/** The one registry every forward method (core + plugin) is dispatched through. */
export const forwardRegistry = new IpcMethodRegistry();

/** Full method name for a plugin-contributed forward method (`<key>.<name>`). */
export function pluginMethodName(key: string, name: string): string {
  return `${key}.${name}`;
}

/**
 * Register one plugin-contributed forward method.
 *
 * Returns `false` when the registry refused it (name collision or a name that does
 * not carry the plugin's own prefix). A refusal is logged by the caller — it must
 * never be silent.
 */
export function registerPluginMethod(
  key: string,
  pluginId: string,
  name: string,
  handler: (args: unknown[], ctx: string | undefined) => unknown,
): boolean {
  const entry = forwardRegistry.register(
    pluginMethodName(key, name),
    {
      direction: 'forward',
      source: `plugin:${key}`,
      kind: 'plugin',
      description: `plugin ${pluginId}: ${name}`,
    },
    (args, ctx) => handler(args, ctx as string | undefined),
  );
  return entry !== undefined;
}
