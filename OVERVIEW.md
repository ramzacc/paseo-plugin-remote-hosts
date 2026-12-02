# Remote hosts

Gives an agent terminal access to the other machines this Paseo daemon is connected to. The agent
keeps running on its own host and drives a real terminal process on the destination, so nothing has
to be installed there and no agent has to be started there.

## How it works

The plugin runs in the daemon subprocess and calls the SDK host API
(`paseo.hosts.client(serverId)`), which opens a routed session to the destination over the saved
connected-host link. Terminal commands, input, and captured output cross that session. The
destination's own permission grants apply: a read-only connection can list terminals but cannot
create or write to one.

## Tools

The plugin adds these tools to every agent it opens:

| Tool                     | Use                                                                       |
| ------------------------ | ------------------------------------------------------------------------- |
| `remote_hosts`           | List connected hosts and their `serverId`                                 |
| `remote_workspaces`      | List workspaces on one host, for the `workspaceId` the other tools take   |
| `remote_terminal_list`   | List existing terminals on one host                                       |
| `remote_terminal_open`   | Start a shell (or a specific command) owned by a workspace on that host   |
| `remote_terminal_run`    | Run one command line, wait for the output to settle, close the terminal   |
| `remote_terminal_write`  | Send literal text and key tokens to an existing terminal                  |
| `remote_terminal_capture`| Read scrollback and viewport from an existing terminal                    |
| `remote_terminal_close`  | Kill a terminal and wait for it to exit                                   |

## Setup

Add the destination as a connected host first, with `paseo host add` or Settings > Hosts, and leave
it enabled. Terminals belong to a workspace on the destination, so a tool call passes either
`workspaceId` or a `cwd` that resolves to a workspace there.

## Limits

- Paths and workspace IDs are the destination's. The plugin does not expand `~` or resolve relative
  paths, because that would resolve on the calling machine.
- `remote_terminal_run` reports when output was still changing at its timeout instead of claiming
  the command finished. It does not report an exit status; the shell's own output carries that.
- Browser automation on a remote host is not available. Paseo routes terminal RPCs to a connected
  host, but browser tools are dispatched inside the calling daemon to browser hosts registered
  there, and the SDK exposes no routed browser API.
- Tools are attached to every agent opened while the plugin runs. Disable the plugin to remove them.
