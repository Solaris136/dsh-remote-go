Open a remote DSH inside your local DSH over one SSH connection: a sidebar host bar switches between Local and each host, the remote UI takes over the whole window, and switching back does not reload it. The remote needs neither Node nor this plugin preinstalled — the plugin installs Node under `~/.dsh/remote-go/node` and runs the same DSH version as this machine through `npx`, leaving its data in the remote `~/.dsh`.

## Three steps

1. Click the sidebar host bar → **Add host**, enter an SSH address or a `~/.ssh/config` alias, and pick a key or a password (saved by default). Jump hosts and the fingerprint policy live under **Advanced**.
2. Click **Connect**. The first connection asks you to confirm the host fingerprint; the window prints staged progress — SSH, probe, runtime, launch, tunnel, verify.
3. The remote UI takes over the window as soon as it is up. Pick **Local** in the host bar to go back, pick the host to return: it stays warm.

**Manage** edits a host, runs the diagnosis report, reconnects, restarts or stops the remote DSH, cleans up orphan instances, and deletes a host. Restart, stop and clean-up reuse the live SSH session and also report/count live plugin instances of the same profile and `DSH_HOME`; the active instance, instances kept alongside and reused pids are never touched.

## What to know

- The remote must be Linux (glibc ≥ 2.28) with about 400 MB free, and reach the npm registry plus nodejs.org or npmmirror.com on the first connection.
- The remote UI binds `127.0.0.1` only and is reached through the SSH tunnel; the local API and proxy are admitted by DSH's route-level `auth` (Host/Origin source checks plus browser session). SSH passwords and launch tokens go to DSH's credential store, never plugin files.
- Remote UI preferences (panel widths, workspace sort/group mode, last opened session) are saved per host in the Host's state store and restored after reconnects or a local DSH restart; each host's UI tunnel local port is remembered after the first connect (or set explicitly as `localPort` under Advanced).
- The two read-only model tools `remote_hosts_list` and `remote_host_report` stay hidden until the session calls `remote_tools`; the unlocked tools are callable on the next step. For a local session that only needs remote tool execution, enable DSH 0.4's official execution-host bundle (`@deepseek-ai/dsh-client-ui-exec-host`) instead.

The full guide, remote requirements and developer documentation live in the repository README and `docs/`.
