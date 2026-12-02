import { defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  describeWorkspaces,
  errorMessage,
  listHosts,
  RemoteHostError,
  resolveWorkspace,
  withHost,
  workspaceRow,
  type Paseo,
  type TerminalHandle,
} from "./remote";

const serverIdField = z
  .string()
  .min(1)
  .describe("Destination host serverId from remote_hosts (srv_...)");

const workspaceFields = {
  workspaceId: z
    .string()
    .min(1)
    .optional()
    .describe("Workspace on the destination host that owns the terminal"),
  cwd: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Directory on the destination host. Used to pick the workspace that contains it when workspaceId is omitted.",
    ),
};

const MAX_TEXT_CHARS = 40_000;
const MAX_LINES = 2_000;
const POLL_INTERVAL_MS = 200;
const STABLE_POLLS = 4;
const PROMPT_WAIT_MS = 4_000;
const DEFAULT_RUN_TIMEOUT_MS = 120_000;
const MAX_RUN_TIMEOUT_MS = 600_000;

function clampOutput(value: string): { output: string; truncated: boolean } {
  if (value.length <= MAX_TEXT_CHARS) return { output: value, truncated: false };
  return {
    output: `…[${value.length - MAX_TEXT_CHARS} characters omitted]\n${value.slice(-MAX_TEXT_CHARS)}`,
    truncated: true,
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new RemoteHostError("Call canceled"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new RemoteHostError("Call canceled"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function captureLines(terminal: TerminalHandle): Promise<string[]> {
  const snapshot = await terminal.capture({ stripAnsi: true });
  return snapshot.lines;
}

export const remoteHostsTool = defineAgentTool({
  name: "remote_hosts",
  title: "List connected hosts",
  description:
    "List the hosts this Paseo daemon is connected to, with the serverId the other remote_* tools take and whether each is online.",
  input: z.object({}),
  async execute(_input, { paseo }) {
    const hosts = await listHosts(paseo);
    if (hosts.length === 0) {
      return {
        text: "This daemon has no connected hosts. Add one with `paseo host add <connection>` or in Settings > Hosts.",
        structuredContent: { hosts },
      };
    }
    const lines = hosts.map((host) => {
      const id = host.serverId ?? "(identity not learned yet)";
      const reason = host.error ? ` — ${host.error}` : "";
      const disabled = host.enabled ? "" : " disabled";
      return `${id}  ${host.label ?? "unlabeled"}  ${host.status}${disabled}${reason}`;
    });
    return {
      text: ["Connected hosts:", ...lines].join("\n"),
      structuredContent: { hosts },
    };
  },
});

export const remoteWorkspacesTool = defineAgentTool({
  name: "remote_workspaces",
  title: "List workspaces on a connected host",
  description:
    "List the workspaces on a connected host. Use a workspaceId from here with remote_terminal_open or remote_terminal_run.",
  input: z.object({ serverId: serverIdField }),
  async execute({ serverId }, { paseo }) {
    return withHost(paseo, serverId, async (api) => {
      const { entries } = await api.workspaces.list();
      const rows = entries.map(workspaceRow);
      return {
        text: describeWorkspaces(entries),
        structuredContent: { serverId, workspaces: rows },
      };
    });
  },
});

export const remoteTerminalListTool = defineAgentTool({
  name: "remote_terminal_list",
  title: "List terminals on a connected host",
  description:
    "List terminals that already exist on a connected host, optionally filtered by workspace or by the workspace root directory.",
  input: z.object({
    serverId: serverIdField,
    ...workspaceFields,
  }),
  async execute({ serverId, workspaceId, cwd }, { paseo }) {
    return withHost(paseo, serverId, async (api) => {
      const { entries } = await api.terminals.list({
        ...(workspaceId ? { workspaceId } : {}),
        ...(!workspaceId && cwd ? { cwd } : {}),
      });
      if (entries.length === 0) {
        return {
          text: "No terminals match on that host.",
          structuredContent: { serverId, terminals: [] },
        };
      }
      const lines = entries.map(
        (entry) => `${entry.id}  ${entry.name}  ${entry.cwd}  (workspace ${entry.workspaceId})`,
      );
      return {
        text: ["Terminals:", ...lines].join("\n"),
        structuredContent: { serverId, terminals: entries },
      };
    });
  },
});

export const remoteTerminalOpenTool = defineAgentTool({
  name: "remote_terminal_open",
  title: "Open a terminal on a connected host",
  description:
    "Create a terminal process on a connected host, owned by one of its workspaces. Omit command and args to start the host's default shell. Returns the terminalId for remote_terminal_write, remote_terminal_capture, and remote_terminal_close.",
  input: z.object({
    serverId: serverIdField,
    ...workspaceFields,
    name: z.string().min(1).max(120).optional().describe("Terminal name"),
    command: z.string().min(1).optional().describe("Executable to start instead of the shell"),
    args: z.array(z.string()).optional().describe("Arguments for command"),
  }),
  async execute({ serverId, workspaceId, cwd, name, command, args }, { paseo }) {
    return withHost(paseo, serverId, async (api) => {
      const workspace = await resolveWorkspace(api, { workspaceId, cwd });
      const terminal = await api.terminals.create({
        workspaceId: workspace.id,
        ...(cwd ? { cwd } : {}),
        ...(name ? { name } : {}),
        ...(command ? { command } : {}),
        ...(args ? { args } : {}),
      });
      const snapshot = terminal.current();
      return {
        text: `Opened ${terminal.id} on ${serverId} in ${snapshot?.cwd ?? workspace.workspaceDirectory}.`,
        structuredContent: {
          serverId,
          terminalId: terminal.id,
          workspaceId: workspace.id,
          cwd: snapshot?.cwd ?? workspace.workspaceDirectory,
          name: snapshot?.name ?? name ?? null,
        },
      };
    });
  },
});

export const remoteTerminalRunTool = defineAgentTool({
  name: "remote_terminal_run",
  title: "Run a command in a terminal on a connected host",
  description:
    "Open a shell on a connected host, run one command line in it, wait for the output to stop changing, and close the terminal. The captured text includes the shell prompt and the echoed command. Prefer this over remote_terminal_open when a single command is enough.",
  input: z.object({
    serverId: serverIdField,
    command: z.string().min(1).describe("Command line to run in the remote shell"),
    ...workspaceFields,
    timeoutMs: z
      .number()
      .int()
      .min(1_000)
      .max(MAX_RUN_TIMEOUT_MS)
      .optional()
      .describe(`How long to wait for output to settle, in milliseconds (default ${DEFAULT_RUN_TIMEOUT_MS})`),
    keepOpen: z
      .boolean()
      .optional()
      .describe("Leave the terminal running after the command settles"),
  }),
  async execute(
    { serverId, command, workspaceId, cwd, timeoutMs, keepOpen },
    { paseo, signal },
  ) {
    const budget = timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
    return withHost(paseo, serverId, async (api) => {
      const workspace = await resolveWorkspace(api, { workspaceId, cwd });
      const terminal = await api.terminals.create({
        workspaceId: workspace.id,
        ...(cwd ? { cwd } : {}),
        name: `remote run on ${serverId}`,
      });

      let timedOut = false;
      let output = "";
      let closed = false;
      try {
        // The shell prints its prompt before it can accept input; writing earlier can be dropped.
        const promptDeadline = Date.now() + PROMPT_WAIT_MS;
        while (Date.now() < promptDeadline) {
          if (signal.aborted) throw new RemoteHostError("Call canceled");
          if ((await captureLines(terminal)).length > 0) break;
          await sleep(100, signal);
        }

        terminal.write(`${command}\n`);

        let previous = "";
        let stable = 0;
        const deadline = Date.now() + budget;
        for (;;) {
          if (signal.aborted) throw new RemoteHostError("Call canceled");
          const lines = await captureLines(terminal);
          const text = lines.join("\n");
          if (text === previous) stable += 1;
          else {
            stable = 0;
            previous = text;
          }
          if (stable >= STABLE_POLLS) {
            output = text;
            break;
          }
          if (Date.now() > deadline) {
            timedOut = true;
            output = text;
            break;
          }
          await sleep(POLL_INTERVAL_MS, signal);
        }
      } finally {
        if (!keepOpen) {
          await terminal.kill().catch(() => undefined);
          closed = true;
        }
      }

      const trimmed = output.replace(/\s+$/, "");
      const { output: bounded, truncated } = clampOutput(trimmed);
      const header = [
        `host: ${serverId}`,
        `workspace: ${workspace.id}`,
        `terminal: ${terminal.id}${closed ? " (closed)" : " (still open)"}`,
        timedOut ? `note: output was still changing after ${budget}ms` : null,
        truncated ? "note: earlier output was truncated" : null,
      ].filter((line): line is string => line !== null);

      return {
        text: [...header, "", bounded || "(no output)"].join("\n"),
        structuredContent: {
          serverId,
          terminalId: terminal.id,
          workspaceId: workspace.id,
          cwd: workspace.workspaceDirectory,
          timedOut,
          truncated,
          output: bounded,
          open: !closed,
        },
      };
    });
  },
});

export const remoteTerminalWriteTool = defineAgentTool({
  name: "remote_terminal_write",
  title: "Send input to a terminal on a connected host",
  description:
    "Send literal text, key tokens, or both to a terminal on a connected host. Key tokens are Enter, Tab, Escape, Space, BSpace, C-c, C-d, C-z, C-l, C-a, C-e. Input is not acknowledged; capture the terminal afterwards to see the result.",
  input: z.object({
    serverId: serverIdField,
    terminalId: z.string().min(1).describe("Terminal ID on that host"),
    text: z.string().optional().describe("Literal text to write"),
    keys: z
      .array(z.string().min(1))
      .optional()
      .describe("Key tokens to send after text, for example [\"Enter\"]"),
  }),
  async execute({ serverId, terminalId, text, keys }, { paseo }) {
    if (!text && (!keys || keys.length === 0)) {
      throw new RemoteHostError("Pass text, keys, or both");
    }
    return withHost(paseo, serverId, async (api) => {
      const terminal = api.terminals.ref(terminalId);
      const written = text ? terminal.write(text) : 0;
      const sent = keys && keys.length > 0 ? terminal.sendKeys(keys) : 0;
      return {
        text: `Sent ${written + sent} characters to ${terminalId} on ${serverId}.`,
        structuredContent: { serverId, terminalId, characters: written + sent },
      };
    });
  },
});

export const remoteTerminalCaptureTool = defineAgentTool({
  name: "remote_terminal_capture",
  title: "Capture output from a terminal on a connected host",
  description:
    "Read the scrollback and viewport of a terminal on a connected host. Bounds are zero-based and inclusive; negative bounds count from the end. Omit bounds to capture everything.",
  input: z.object({
    serverId: serverIdField,
    terminalId: z.string().min(1).describe("Terminal ID on that host"),
    start: z.number().int().optional().describe("First line, zero-based; negative counts from end"),
    end: z.number().int().optional().describe("Last line, zero-based; negative counts from end"),
    stripAnsi: z.boolean().optional().describe("Remove ANSI escape codes (default true)"),
    maxLines: z.number().int().min(1).max(MAX_LINES).optional().describe("Keep only the last N lines"),
  }),
  async execute({ serverId, terminalId, start, end, stripAnsi, maxLines }, { paseo }) {
    return withHost(paseo, serverId, async (api) => {
      const terminal = api.terminals.ref(terminalId);
      const result = await terminal.capture({
        ...(start === undefined ? {} : { start }),
        ...(end === undefined ? {} : { end }),
        ...(stripAnsi === undefined ? {} : { stripAnsi }),
      });
      const kept = maxLines ? result.lines.slice(-maxLines) : result.lines;
      const { output, truncated } = clampOutput(kept.join("\n"));
      return {
        text: output || "(no output)",
        structuredContent: {
          serverId,
          terminalId,
          totalLines: result.totalLines,
          returnedLines: kept.length,
          truncated,
          lines: kept,
        },
      };
    });
  },
});

export const remoteTerminalCloseTool = defineAgentTool({
  name: "remote_terminal_close",
  title: "Close a terminal on a connected host",
  description: "Kill a terminal process on a connected host and wait for it to exit.",
  input: z.object({
    serverId: serverIdField,
    terminalId: z.string().min(1).describe("Terminal ID on that host"),
  }),
  async execute({ serverId, terminalId }, { paseo }) {
    return withHost(paseo, serverId, async (api) => {
      try {
        await api.terminals.ref(terminalId).kill();
      } catch (error) {
        throw new RemoteHostError(`Could not close ${terminalId}: ${errorMessage(error)}`);
      }
      return {
        text: `Closed ${terminalId} on ${serverId}.`,
        structuredContent: { serverId, terminalId, closed: true },
      };
    });
  },
});

export const remoteTools = [
  remoteHostsTool,
  remoteWorkspacesTool,
  remoteTerminalListTool,
  remoteTerminalOpenTool,
  remoteTerminalRunTool,
  remoteTerminalWriteTool,
  remoteTerminalCaptureTool,
  remoteTerminalCloseTool,
];

export type { Paseo };
