import type { AgentToolContext } from "@getpaseo/plugin/server";

/**
 * Derived from the SDK the host hands to a tool, so this plugin never imports the client package:
 * a runtime import would bundle the whole SDK, and a type import drags client declarations across
 * the plugin's runtime boundary.
 */
export type Paseo = AgentToolContext["paseo"];
export type Workspace = Awaited<ReturnType<Paseo["workspaces"]["list"]>>["entries"][number];
export type TerminalHandle = Awaited<ReturnType<Paseo["terminals"]["create"]>>;

/** A host as the agent sees it: enough to pick a serverId, nothing sensitive. */
export interface RemoteHostRow {
  serverId: string | null;
  label: string | null;
  status: "error" | "connecting" | "online" | "offline" | "disabled";
  enabled: boolean;
  /** Why the host is not usable, when the daemon reports a reason. */
  error: string | null;
}

export interface HostTarget {
  serverId: string;
  label: string | null;
}

export class RemoteHostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteHostError";
  }
}

export async function listHosts(paseo: Paseo): Promise<RemoteHostRow[]> {
  const directory = await paseo.hosts.list();
  return directory.hosts.map((host) => ({
    serverId: host.serverId,
    label: host.label,
    status: host.status,
    enabled: host.enabled,
    error: host.error ? `${host.error.code}: ${host.error.message}` : null,
  }));
}

/**
 * Resolves a serverId before opening a routed client, so a mistyped or offline host fails with a
 * message the agent can act on instead of a transport error.
 */
export async function requireHost(paseo: Paseo, serverId: string): Promise<HostTarget> {
  if (!serverId.startsWith("srv_")) {
    throw new RemoteHostError(
      `"${serverId}" is not a server ID. Call remote_hosts and pass the serverId of the host.`,
    );
  }
  const directory = await paseo.hosts.list();
  const host = directory.hosts.find((entry) => entry.serverId === serverId);
  if (!host) {
    const known = directory.hosts
      .map((entry) => `${entry.serverId} (${entry.label ?? "unlabeled"})`)
      .join(", ");
    throw new RemoteHostError(
      `Host ${serverId} is not a saved connection of this daemon. Known hosts: ${known || "none"}.`,
    );
  }
  if (!host.enabled) {
    throw new RemoteHostError(`Host ${serverId} is disabled. Enable it in Settings > Hosts.`);
  }
  if (host.status !== "online") {
    const reason = host.error ? ` (${host.error.code}: ${host.error.message})` : "";
    throw new RemoteHostError(
      `Host ${serverId} is ${host.status}${reason}. Retry when it is online.`,
    );
  }
  return { serverId, label: host.label };
}

/** Opens the routed scope, runs the action, and always releases the scope. */
export async function withHost<T>(
  paseo: Paseo,
  serverId: string,
  action: (api: Paseo) => Promise<T>,
): Promise<T> {
  const target = await requireHost(paseo, serverId);
  let api: Paseo;
  try {
    api = await paseo.hosts.client(target.serverId);
  } catch (error) {
    throw new RemoteHostError(
      `Could not open a session on ${target.label ?? target.serverId}: ${errorMessage(error)}`,
    );
  }
  try {
    return await action(api);
  } finally {
    await api.dispose().catch(() => undefined);
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeDirectory(value: string): string {
  return value.length > 1 ? value.replace(/\/+$/, "") : value;
}

/**
 * Paths belong to the destination host, so they are compared verbatim. No local path expansion:
 * `~` and relative segments would resolve on the caller's machine, not the one that owns the path.
 */
export async function resolveWorkspace(
  api: Paseo,
  input: { workspaceId?: string; cwd?: string; serverLabel?: string | null },
): Promise<Workspace> {
  const { entries } = await api.workspaces.list();
  const where = input.serverLabel ?? "the host";

  if (input.workspaceId) {
    const found = entries.find((entry) => entry.id === input.workspaceId);
    if (!found) {
      throw new RemoteHostError(
        `Workspace ${input.workspaceId} does not exist on ${where}. ${describeWorkspaces(entries)}`,
      );
    }
    return found;
  }

  if (input.cwd) {
    const wanted = normalizeDirectory(input.cwd.trim());
    const exact = entries.find((entry) => normalizeDirectory(entry.workspaceDirectory) === wanted);
    if (exact) return exact;
    const nested = entries
      .filter((entry) => wanted.startsWith(`${normalizeDirectory(entry.workspaceDirectory)}/`))
      .sort((a, b) => b.workspaceDirectory.length - a.workspaceDirectory.length);
    const best = nested[0];
    if (best) return best;
    throw new RemoteHostError(
      `No workspace on ${where} contains ${wanted}. ${describeWorkspaces(entries)}`,
    );
  }

  throw new RemoteHostError(
    `Pass workspaceId or cwd. A Paseo terminal belongs to a workspace on the destination host. ${describeWorkspaces(entries)}`,
  );
}

export function describeWorkspaces(entries: Workspace[]): string {
  if (entries.length === 0) return "That host has no workspaces yet.";
  const rows = entries.slice(0, 12).map((entry) => `${entry.id} → ${entry.workspaceDirectory}`);
  const more = entries.length > rows.length ? ` (+${entries.length - rows.length} more)` : "";
  return `Available workspaces: ${rows.join("; ")}${more}.`;
}

export function workspaceRow(workspace: Workspace) {
  return {
    workspaceId: workspace.id,
    name: workspace.name,
    cwd: workspace.workspaceDirectory,
    status: workspace.status,
    projectId: workspace.projectId,
  };
}
