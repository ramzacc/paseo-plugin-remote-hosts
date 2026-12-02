import type { PluginServerContext } from "@getpaseo/plugin/server";
import { remoteTools } from "./server/tools";

/**
 * The tools run in the plugin subprocess on the calling daemon and reach the destination through
 * `paseo.hosts.client(serverId)`, so the agent never needs a second connection or a provider change.
 */
export default function contribute(server: PluginServerContext) {
  server.addHook("agent.open.before", async ({ request }) => ({
    ...request,
    tools: [...request.tools, ...remoteTools],
  }));
  return () => {};
}
