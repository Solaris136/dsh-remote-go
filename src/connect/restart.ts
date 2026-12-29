/** The restart of the remote web on the same SSH transport: either the managed stop/start flow (launch mode), or a
 *  configured remote restart command (e.g. `dsh_web restart`) followed by re-resolving the attach target, rebuilding
 *  the tunnel and verifying — never launching a second instance next to the one the command manages. */
import {
  REMOTE_MANAGE_TIMEOUT_MS,
  REMOTE_REATTACH_ATTEMPTS,
  REMOTE_REATTACH_INTERVAL_MS,
  REMOTE_START_TIMEOUT_MS,
} from '../constants.js'
import type { ConnectCtx } from '../context.js'
import { errors, toErrorView } from '../errors.js'
import { closeTunnel, endLinkWork, isLinkWorkCurrent } from '../host-lifecycle.js'
import type { HostRuntime } from '../host-runtime.js'
import { layoutForRuntime } from '../layout.js'
import type { RemoteLayout } from '../layout.js'
import { openPortMappings } from '../port-map.js'
import { buildRunRegistryRecord, findInstanceRecord } from '../remote-web/registry.js'
import { attachModeOf } from '../settings.js'
import { commandMatchesProfile } from '../remote-web/resolve.js'
import { dispatch, scopeFactsFor } from '../runtime/dispatch.js'
import { createRuntimeEffects } from '../runtime/effects.js'
import { isPid, messageOf, nowIso, sleep } from '../util.js'
import { normalizeVersion } from '../version.js'
import { markConnected, recordRestart, resumeConnected } from './attach.js'
import { runRemoteCommand } from './attach-command.js'
import { resolveAttachWeb, verifyAttachReachable } from './attach-web.js'
import { planForRuntime } from './bootstrap.js'
import { SSH_CLOSED_DETAIL } from './failures.js'
import { LinkCancelled, linkActionState } from './guards.js'
import type { ConnectLogWriter, PhaseWriter } from './guards.js'
import { PATCHED_CARRIER_NOTE, resolveForeignConflict, type KnownProcess } from './launch.js'
import type { AcceptedResult } from './links.js'
import { OWNERSHIP_OPTIONS, proveOwnership, rememberLaunched } from './ownership.js'
import { readRegistryQuietly } from './registry.js'
import { openTunnelFor } from './transport.js'
import { verifyRemoteUi } from './verify.js'

/** Restart the managed remote web on the same SSH transport; `[ssh]`/`[probe]`/`[bootstrap]` are not re-run, so no password or host-key prompt can appear here. Also available from the `remote-unreachable` error state, which keeps the SSH transport on purpose. */
export async function restartHost(ctx: ConnectCtx, runtime: HostRuntime): Promise<AcceptedResult> {
  await ctx.init()
  const attachMode = attachModeOf(runtime.entry)
  const restartCommand = runtime.entry.attach?.restartCommand ?? null
  if (attachMode !== 'launch' && restartCommand === null) {
    throw errors.restartUnavailable(
      attachMode === 'command'
        ? {
            zh: '这台主机是命令附着模式，但没有配置 restartCommand，无法重启远端 DSH；请填写远端重启命令（例如 dsh_web restart），或改用「重连」。',
            en: 'This host uses command attach mode but has no restartCommand, so the remote DSH cannot be restarted; configure a remote restart command (for example dsh_web restart) or use Reconnect.',
          }
        : {
            zh: '这台主机是附着到已有远端 DSH 的，重启会停止别人的实例，因此已禁用；请为主机配置 restartCommand，或改用「重连」重新读取远端地址。',
            en: 'This host attaches to an existing remote DSH; restart is disabled because it would stop an instance this connection does not own. Configure restartCommand or use Reconnect to re-read the remote address.',
          },
    )
  }
  if (runtime.connectPromise || runtime.linkBusy !== null) return { accepted: false, reason: 'busy' }
  // A live link, or the `remote-unreachable` error state that deliberately keeps the SSH transport.
  if (linkActionState(runtime) === null) throw errors.restartUnavailable()
  // One transition owns `activity`/`epoch`, the `connecting` card and the action start (`run`), and adopts the token.
  const token = (Number(runtime.linkToken) || 0) + 1
  const event = { type: 'restart.requested' as const, token, pid: runtime.remote.pid, port: runtime.remote.port }
  await dispatch(createRuntimeEffects(ctx), runtime, event, scopeFactsFor(ctx, runtime, event), {
    caller: 'script',
    run: (activity, started) => {
      if (activity !== 'restart') return
      const work =
        restartCommand !== null
          ? runCommandRestart(ctx, runtime, started, restartCommand)
          : runRestart(ctx, runtime, started)
      runtime.restartPromise = work
      void work.finally(() => {
        endLinkWork(runtime, started)
        if (runtime.restartPromise === work) runtime.restartPromise = null
      })
    },
  })
  return { accepted: true }
}

interface RestartTarget {
  port: number
  token: string
  pid: number | null
  version: string | null
}

/** Resolve the web instance after a configured restart command: attach modes re-run their attach resolution (the
 *  command mode therefore runs its attach command again for the fresh URL/token); launch mode re-reads the remote
 *  registry/log through the same resolver the auto re-attach uses. */
async function resolveRestartTarget(
  ctx: ConnectCtx,
  runtime: HostRuntime,
  layout: RemoteLayout,
  profile: string,
): Promise<RestartTarget> {
  if (attachModeOf(runtime.entry) !== 'launch') {
    const attached = await resolveAttachWeb(ctx, runtime)
    await verifyAttachReachable(ctx, runtime, attached.port)
    return { port: attached.port, token: attached.token, pid: attached.pid ?? null, version: null }
  }
  const attempts = Math.max(1, Number(ctx.timers.reattachAttempts) || REMOTE_REATTACH_ATTEMPTS)
  const intervalMs = Math.max(0, Number(ctx.timers.reattachIntervalMs ?? REMOTE_REATTACH_INTERVAL_MS) || 0)
  let resolved: Awaited<ReturnType<typeof ctx.deps.resolveRemote>> | null = null
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    resolved = await ctx.deps.resolveRemote(runtime.ssh, layout, { profile })
    if (resolved?.ok === true) break
    if (attempt < attempts && intervalMs > 0) await sleep(intervalMs)
  }
  if (resolved?.ok !== true) {
    throw errors.restartUnavailable(
      {
        zh: `重启命令已执行，但没有找到重启后的远端 DSH（${resolved?.reason ?? 'unreadable'}）。`,
        en: `The restart command ran, but no restarted remote DSH was found (${resolved?.reason ?? 'unreadable'}).`,
      },
      { technical: `reason=restart-target-missing detail=${resolved?.reason ?? 'unreadable'}` },
    )
  }
  if (typeof resolved.token !== 'string' || resolved.token === '') {
    throw errors.restartUnavailable(
      {
        zh: '重启命令已执行，但重启后的远端 DSH 没有留下可用的 launch token，无法重新附着。',
        en: 'The restart command ran, but the restarted remote DSH left no usable launch token, so it cannot be re-attached.',
      },
      { technical: `reason=no-token source=${resolved.source ?? 'unknown'} port=${resolved.port ?? 'unknown'}` },
    )
  }
  await verifyAttachReachable(ctx, runtime, resolved.port)
  const version =
    typeof resolved.version === 'string' && resolved.version !== '' ? normalizeVersion(resolved.version) : null
  return { port: resolved.port, token: resolved.token, pid: resolved.pid ?? null, version }
}

/** Restart via the configured remote command, then re-resolve the target and rebuild the tunnel/access URL. */
async function runCommandRestart(
  ctx: ConnectCtx,
  runtime: HostRuntime,
  token: number,
  restartCommand: string,
): Promise<void> {
  const log: ConnectLogWriter = (level, ...args) => ctx.progress.log(runtime, level, ...args)
  const phase: PhaseWriter = (name, code, params) => ctx.progress.phase(runtime, name, code, params)
  const layout = layoutForRuntime(runtime)
  const profile = runtime.remote.profile ?? ctx.settings().bootstrap.profile
  const previousPort = runtime.remote.port
  const attachMode = attachModeOf(runtime.entry)
  let tunnelCreated = false
  let commandDone = false
  try {
    log('info', `restart requested via remote command (remote port=${previousPort ?? 'unknown'})`)
    if (!runtime.ssh || runtime.ssh.connected !== true) {
      throw errors.network(SSH_CLOSED_DETAIL, { technical: 'reason=ssh-closed during restart command' })
    }
    const ran = await runRemoteCommand(runtime.ssh, restartCommand, { timeoutMs: REMOTE_MANAGE_TIMEOUT_MS })
    if (!isLinkWorkCurrent(runtime, token)) return
    if (!ran.ok) {
      const why = ran.timedOut
        ? `timed out after ${REMOTE_MANAGE_TIMEOUT_MS / 1000}s`
        : `exit code ${ran.code ?? 'unknown'}${ran.detail ? `: ${ran.detail}` : ''}`
      throw errors.restartUnavailable(
        {
          zh: `远端重启命令失败（${why}）；远端实例可能仍在运行，请检查后重试。`,
          en: `The remote restart command failed (${why}); the remote instance may still be running. Check it and retry.`,
        },
        { technical: `reason=command-failed command=restart ${why}` },
      )
    }
    commandDone = true
    log('info', 'restart: remote restart command succeeded; resolving the remote DSH again')
    const target = await resolveRestartTarget(ctx, runtime, layout, profile)
    if (!isLinkWorkCurrent(runtime, token)) return
    phase('tunnel', 'tunneling')
    await closeTunnel(runtime)
    runtime.token = target.token
    runtime.remote = {
      ...runtime.remote,
      version: target.version ?? runtime.remote.version,
      uiReady: false,
      localPort: null,
      port: target.port,
      pid: target.pid,
      dshHome: layout.dshHome,
      profile,
      startedAt: nowIso(),
      viewRev: Number(runtime.remote.viewRev) || 0,
    }
    const tunnel = await openTunnelFor(ctx, runtime, target.port)
    tunnelCreated = true
    if (!isLinkWorkCurrent(runtime, token)) return
    await openPortMappings(ctx, runtime, runtime.entry.portMappings)
    if (!isLinkWorkCurrent(runtime, token)) return
    phase('verifying', 'verifying')
    await verifyRemoteUi(ctx, runtime, target.port, target.token, tunnel.localPort)
    if (!isLinkWorkCurrent(runtime, token)) return
    if (attachMode === 'launch' && ctx.settings().saveTokens) {
      await ctx.secrets?.setToken?.(runtime.id, target.token)
      if (!isLinkWorkCurrent(runtime, token)) return
    }
    recordRestart(runtime, {
      kind: 'command-restart',
      fromPort: previousPort,
      toPort: target.port,
      pid: target.pid,
      source: attachMode,
    })
    await markConnected(ctx, runtime)
    log(
      'info',
      `restart: connected again on 127.0.0.1:${runtime.tunnel?.localPort ?? tunnel.localPort} (remote port ${previousPort} -> ${target.port})`,
    )
  } catch (error) {
    if (!isLinkWorkCurrent(runtime, token)) {
      log('debug', 'restart aborted: the link was replaced by a disconnect or reconnect')
      return
    }
    log(
      'warn',
      `restart command failed: ${messageOf(error)}${
        commandDone ? '' : '; the previous remote instance was left untouched'
      }`,
    )
    const view =
      error instanceof LinkCancelled
        ? toErrorView(errors.network(SSH_CLOSED_DETAIL, { technical: 'reason=ssh-closed during restart' }))
        : toErrorView(error)
    const failure = { type: 'restart.failed' as const, view, phase: runtime.phase }
    await dispatch(createRuntimeEffects(ctx), runtime, failure, scopeFactsFor(ctx, runtime, failure), {
      caller: 'script',
      emit: false,
      // A configured restart command owns the remote process; a failed command never stops or starts anything here.
      teardown: { stopRemote: false },
    })
    ctx.emitState()
  } finally {
    if (tunnelCreated && !isLinkWorkCurrent(runtime, token)) await closeTunnel(runtime)
    endLinkWork(runtime, token)
  }
}

/** The action body: proof of ownership, the conflict prompt, stop/start, the registry rewrite, the tunnel and the verify step all read the same six slices as its entry point. */
async function runRestart(ctx: ConnectCtx, runtime: HostRuntime, token: number): Promise<void> {
  const log: ConnectLogWriter = (level, ...args) => ctx.progress.log(runtime, level, ...args)
  const phase: PhaseWriter = (name, code, params) => ctx.progress.phase(runtime, name, code, params)
  const layout = layoutForRuntime(runtime)
  const profile = runtime.remote.profile ?? ctx.settings().bootstrap.profile
  const previousPort = runtime.remote.port
  const hadTunnel = runtime.tunnel !== null
  let killable = false
  let stoppedOwn = false
  let started = false
  let tunnelCreated = false
  try {
    log('info', `restart requested (pid=${runtime.remote.pid ?? 'unknown'}, remote port=${previousPort ?? 'unknown'})`)
    // Stopping needs two independent proofs: the registry names this connection's pid, and this connection launched it
    // with the same /proc id. A pid a re-attach found, or one kept alongside, is hosted, never killed.
    const registries = await readRegistryQuietly(ctx, runtime, layout)
    const managedPid = Number(runtime.remote.pid ?? 0)
    const registry = findInstanceRecord(registries, layout, profile, managedPid)
    if (registry !== null) {
      const verdict = await proveOwnership(ctx, runtime, {
        ...OWNERSHIP_OPTIONS.restart,
        pid: managedPid,
        layout,
        profile,
      })
      killable = verdict.ok === true
      if (verdict.ok !== true) {
        const why = `restart: not stopping pid ${managedPid} (${verdict.reason}); only a process this connection launched is stopped`
        log('warn', why)
      }
    } else {
      const which = isPid(managedPid) ? managedPid : 'unknown'
      log(
        'warn',
        `restart: the run registry does not name this connection's pid (${which}); leaving the running instance alone`,
      )
    }
    // A live instance this connection cannot stop and did not launch is hosted, not raced: it goes through the conflict prompt.
    let knownProcess: KnownProcess | null = null
    const launchedHere = runtime.launched instanceof Map && runtime.launched.has(managedPid)
    if (!killable && !launchedHere && isPid(managedPid) && runtime.ssh?.connected === true) {
      const identity = await ctx.deps.processIdentity(runtime.ssh, managedPid)
      if (identity.ok === true) {
        const sameHome = identity.dshHome === '' || identity.dshHome === layout.dshHome
        if (sameHome && commandMatchesProfile(identity.command, profile))
          knownProcess = { pid: managedPid, command: identity.command }
        // Alive but not provable: asking is safer than starting a second instance.
      } else if (identity.reason === 'unreadable') {
        knownProcess = { pid: managedPid, command: `dsh --profile ${profile}` }
      }
    }
    if (!isLinkWorkCurrent(runtime, token)) return
    // Ask about foreign instances BEFORE anything is stopped: cancelling the prompt must not destroy
    // the instance the user is currently connected to.
    const decision = await resolveForeignConflict(ctx, runtime, layout, profile, {
      ignoredPids: Array.isArray(runtime.alongsidePids) ? runtime.alongsidePids : [],
      knownProcess,
    })
    if (!isLinkWorkCurrent(runtime, token)) return
    if (decision === 'stop') stoppedOwn = true
    if (killable) {
      // A stop can take seconds; the link may have been dropped or replaced in the meantime.
      const stopped = await ctx.deps.stopWeb(runtime.ssh, layout, { pid: managedPid })
      if (!isLinkWorkCurrent(runtime, token)) return
      stoppedOwn = stopped?.ok === true
      if (stoppedOwn) {
        log('info', `restart: stopped the managed remote web pid=${managedPid}`)
        if (runtime.launched instanceof Map) runtime.launched.delete(managedPid)
      } else {
        // Never start a second instance next to one whose stop was not confirmed: the old tunnel still works, so the
        // host stays usable. The warning is action-scoped; `connect.succeeded` clears it once a fresh attach replaces.
        runtime.warning = {
          zh: '远端受管 DSH 没有确认停止，本次没有启动新实例；请稍后重试，或先断开再重连。',
          en: 'The managed remote DSH did not confirm its stop, so no new instance was started; retry shortly, or disconnect and reconnect.',
        }
        runtime.warningSource = 'restart-stop'
        log(
          'warn',
          `restart: the managed remote web did not confirm its stop; not launching a second instance (${String(stopped?.output ?? '').slice(0, 300) || 'no output'})`,
        )
        if (await resumeConnected(ctx, runtime, true)) return
        // The link changed under us, or there was no tunnel to keep (restart from the error state):
        // never publish a fake "connected" state; explain instead of staying stuck.
        if (isLinkWorkCurrent(runtime, token) && runtime.status === 'connecting') {
          const failure = {
            type: 'restart.failed' as const,
            phase: 'start' as const,
            view: toErrorView(
              errors.restartUnavailable({
                zh: '远端受管 DSH 没有确认停止，本次没有启动新实例；请稍后重试。',
                en: 'The managed remote DSH did not confirm its stop, so no new instance was started; retry shortly.',
              }),
            ),
          }
          await dispatch(createRuntimeEffects(ctx), runtime, failure, scopeFactsFor(ctx, runtime, failure), {
            caller: 'script',
            keepLink: true,
          })
        }
        return
      }
    }
    if (!isLinkWorkCurrent(runtime, token)) return
    const { plan, targetVersion, facts } = planForRuntime(ctx, runtime, profile)
    phase('start', 'restarting-remote', { level: plan.level })
    log('info', `restart: launching @deepseek-ai/dsh@${plan.start.targetVersion} with profile ${profile}`)
    const webInfo = await ctx.deps.startWeb(runtime.ssh, {
      plan,
      layout,
      profile,
      remotePort: runtime.entry.remotePort ?? 0,
      timeoutMs: REMOTE_START_TIMEOUT_MS,
      onLine: (line) => log('debug', `remote: ${line}`),
    })
    started = true
    if (!isLinkWorkCurrent(runtime, token)) return
    await rememberLaunched(ctx, runtime, webInfo.pid, layout, profile)
    if (webInfo.browserCarrier === 'patched') log('info', PATCHED_CARRIER_NOTE)
    log('info', `restart: remote DSH started pid ${webInfo.pid ?? '?'}, port ${webInfo.port}`)
    const record = buildRunRegistryRecord({
      pid: webInfo.pid,
      port: webInfo.port,
      token: webInfo.token,
      version: targetVersion,
      profile,
      dshHome: layout.dshHome,
      startedAt: webInfo.startedAt,
      startTime: runtime.launched instanceof Map ? runtime.launched.get(webInfo.pid)?.startTime : undefined,
    })
    const written = await ctx.deps.writeRegistry(runtime.ssh, layout, record)
    if (written.ok === true) log('info', `restart: run registry refreshed (pid ${record.pid}, port ${record.port})`)
    else log('warn', 'restart: the run registry could not be refreshed:', written.output)
    if (!isLinkWorkCurrent(runtime, token)) return
    // The remote picked a random port again, so the old tunnel points at a dead port.
    phase('tunnel', 'tunneling')
    await closeTunnel(runtime)
    runtime.token = webInfo.token
    runtime.remote = {
      ...runtime.remote,
      version: targetVersion,
      uiReady: false,
      localPort: null,
      port: webInfo.port,
      pid: webInfo.pid ?? null,
      dshHome: layout.dshHome,
      profile,
      bootstrapLevel: plan.level,
      nodeVersion: facts.nodeVersion,
      nodeSource: 'managed',
      startedAt: webInfo.startedAt ?? nowIso(),
    }
    const tunnel = await openTunnelFor(ctx, runtime, webInfo.port)
    tunnelCreated = true
    if (!isLinkWorkCurrent(runtime, token)) return
    await openPortMappings(ctx, runtime, runtime.entry.portMappings)
    if (!isLinkWorkCurrent(runtime, token)) return
    phase('verifying', 'verifying')
    await verifyRemoteUi(ctx, runtime, webInfo.port, webInfo.token, tunnel.localPort)
    if (!isLinkWorkCurrent(runtime, token)) return
    if (ctx.settings().saveTokens) await ctx.secrets?.setToken?.(runtime.id, webInfo.token)
    if (!isLinkWorkCurrent(runtime, token)) return
    recordRestart(runtime, {
      kind: 'local-restart',
      fromPort: previousPort,
      toPort: webInfo.port,
      pid: webInfo.pid ?? null,
    })
    await markConnected(ctx, runtime)
    log(
      'info',
      `restart: connected again on 127.0.0.1:${runtime.tunnel?.localPort ?? tunnel.localPort} (remote port ${previousPort} -> ${webInfo.port})`,
    )
  } catch (error) {
    if (!isLinkWorkCurrent(runtime, token)) {
      log('debug', 'restart aborted: the link was replaced by a disconnect or reconnect')
      return
    }
    // Nothing this connection owned was stopped, so the previous attachment is still valid:
    // cancelling a conflict prompt (or a failed relaunch) keeps the host usable.
    if (!stoppedOwn && !started && hadTunnel && runtime.ssh?.connected === true && runtime.tunnel !== null) {
      log('warn', `restart cancelled: ${messageOf(error)}; keeping the current remote instance`)
      await resumeConnected(ctx, runtime)
      return
    }
    const view =
      error instanceof LinkCancelled
        ? toErrorView(errors.network(SSH_CLOSED_DETAIL, { technical: 'reason=ssh-closed during restart' }))
        : toErrorView(error)
    const failure = { type: 'restart.failed' as const, view, phase: runtime.phase }
    await dispatch(createRuntimeEffects(ctx), runtime, failure, scopeFactsFor(ctx, runtime, failure), {
      caller: 'script',
      emit: false,
      // Only a remote this restart launched is stopped; a restart that failed before the launch leaves
      // the instance it never touched alone.
      teardown: { stopRemote: started && runtime.entry.keepAlive === 'stop' },
    })
    ctx.emitState()
  } finally {
    // A listener this action created must never outlive the action: a disconnect during the rebuild
    // would leave it open with a disposed SSH channel.
    if (tunnelCreated && !isLinkWorkCurrent(runtime, token)) await closeTunnel(runtime)
    endLinkWork(runtime, token)
  }
}
