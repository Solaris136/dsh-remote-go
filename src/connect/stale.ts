/** The one decision a connect can have to ask: a live remote web of this profile that this connection must not start a
 * second instance next to. The answer is "take it over" (retry the probe with a longer deadline), "terminate it and
 * restart", or "cancel" — never a silent second instance, and optionally remembered per host (issue #103). */
import type { PromptCtx, ServiceDeps } from '../context.js'
import { errors } from '../errors.js'
import type { ConflictAction, HostRuntime, StaleInstanceReason, StaleInstanceView } from '../host-runtime.js'
import type { RemoteLayout } from '../layout.js'
import { askConflict, CONFLICT_ACTIONS } from '../prompts.js'
import type { AdoptedRemoteWeb, AdoptRemoteWebResult, StaleRemoteWeb } from '../remote-web/resolve.js'
import { commandMatchesProfile } from '../remote-web/resolve.js'
import type { StalePolicy } from '../settings.js'
import { isPid, type BilingualText } from '../util.js'
import { versionsEqual } from '../version.js'

/** What the prompt module and these three remote commands offer; narrower than RemoteDeps on purpose, because the
 * decision needs no launch, tunnel or registry step. */
export type LeftoverDeps = Pick<ServiceDeps, 'adopt' | 'stopWeb' | 'processIdentity'>
export type LeftoverCtx = PromptCtx & { readonly deps: LeftoverDeps }

/** The live instance the pipeline found, in the terms the decision needs: what it is, and which remedies exist. */
export interface LeftoverInstance {
  pid: number
  port: number | null
  origin: 'launch' | 'reattach'
  version: string | null
  reason: StaleInstanceReason
  /** The only blocker is responsiveness and a token is known: a patient re-probe can still adopt it. */
  adoptable: boolean
}

/** What the pipeline does next: keep the instance it just adopted, or continue with a fresh launch. */
export type LeftoverOutcome =
  { action: 'adopted'; instance: AdoptedRemoteWeb } | { action: 'stop' } | { action: 'alongside' }

/** The deadlines a patient take-over spends before it gives up: a loaded DSH answers in seconds once it serves. */
export const PATIENT_ADOPT_TIMEOUTS_SEC = [8, 15] as const

/** The warning shown when the user (or a remembered choice) keeps a competing instance. */
export const ALONGSIDE_WARNING: BilingualText = {
  zh: '远端仍有一个 DSH 实例；已按你的选择保留它并另起一个。两者共享 ~/.dsh，请避免同时操作同一会话。',
  en: 'Another remote DSH instance is still running; it was kept as you chose and a new one was started. Both share ~/.dsh, so avoid editing the same session in both.',
}

/** The actions this situation can offer: taking over only when the probe could still succeed, and keeping the instance
 * alongside only when the version matches (a different version would be shown in a mismatched UI). */
export function staleActionsOf(instance: LeftoverInstance): ConflictAction[] {
  if (instance.reason === 'version-mismatch') return ['stop', 'alongside', 'cancel']
  if (instance.adoptable) return [...CONFLICT_ACTIONS.stale]
  return ['stop', 'cancel']
}

/** The remembered per-host answer, or `ask`: an entry written by an older build (or by hand) asks. */
export function stalePolicyOf(entry: { stalePolicy?: unknown }): StalePolicy {
  const value = entry.stalePolicy
  return value === 'adopt' || value === 'stop' || value === 'alongside' ? value : 'ask'
}

/** The card view of the instance. */
export function staleViewOf(instance: LeftoverInstance): StaleInstanceView {
  return {
    pid: instance.pid,
    port: instance.port,
    origin: instance.origin,
    version: instance.version,
    reason: instance.reason,
    adoptable: instance.adoptable,
  }
}

/** A probe result the pipeline could not adopt, as the decision sees it. A version that differs from this machine is
 * never "adoptable": the UI would not match, so the same decision becomes terminate/keep-alongside/cancel. */
export function leftoverFromStale(stale: StaleRemoteWeb, targetVersion: string | null): LeftoverInstance {
  const versionDiffers =
    stale.version !== null && targetVersion !== null && !versionsEqual(stale.version, targetVersion)
  return {
    pid: stale.pid,
    port: stale.port,
    origin: stale.origin,
    version: stale.version,
    reason: versionDiffers ? 'version-mismatch' : stale.reason,
    adoptable: !versionDiffers && stale.reason === 'unresponsive' && stale.port !== null && stale.token !== '',
  }
}

/** An adopted instance of another version that this connection only hosts, as the decision sees it. */
export function leftoverFromMismatch(instance: AdoptedRemoteWeb): LeftoverInstance {
  return {
    pid: instance.pid,
    port: instance.port,
    origin: instance.origin,
    version: instance.version,
    reason: 'version-mismatch',
    adoptable: false,
  }
}

/** Re-probe a loaded instance with widening deadlines: the historical 5 s probe is what mis-read a slow but healthy
 * instance as absent (issue #103), so taking it over means giving it time rather than skipping the proof. */
async function adoptPatiently(
  ctx: LeftoverCtx,
  runtime: HostRuntime,
  layout: RemoteLayout,
  profile: string,
): Promise<AdoptRemoteWebResult> {
  let result = await ctx.deps.adopt(runtime.ssh, layout, {
    profile,
    httpTimeoutSec: PATIENT_ADOPT_TIMEOUTS_SEC[0],
  })
  for (const timeoutSec of PATIENT_ADOPT_TIMEOUTS_SEC.slice(1)) {
    if (result.state !== 'stale') break
    result = await ctx.deps.adopt(runtime.ssh, layout, { profile, httpTimeoutSec: timeoutSec })
  }
  return result
}

/** Ask (or apply the remembered answer), then perform it. Throws a coded error for "cancel" and for a take-over or a
 * stop that could not be proven, so the pipeline lands on an explained failure instead of a second instance. */
export async function resolveLeftoverInstance(
  ctx: LeftoverCtx,
  runtime: HostRuntime,
  layout: RemoteLayout,
  profile: string,
  instance: LeftoverInstance,
): Promise<LeftoverOutcome> {
  const actions = staleActionsOf(instance)
  const policy = stalePolicyOf(runtime.entry)
  let action: ConflictAction
  if (policy !== 'ask') {
    // A remembered answer this situation cannot take falls back to its safe half: a version mismatch cannot be adopted,
    // so "take it over" means "replace it"; everything else is honoured as written.
    action = policy === 'adopt' && !actions.includes('adopt') ? 'stop' : policy
    ctx.progress.log(
      runtime,
      'info',
      `stale remote instance pid=${instance.pid} (${instance.reason}): applying the remembered choice "${policy}" as "${action}"`,
    )
  } else {
    ctx.progress.log(
      runtime,
      'warn',
      `stale remote instance pid=${instance.pid} (${instance.reason}); waiting for your choice`,
    )
    const answer = await askConflict(ctx, runtime, [{ pid: instance.pid, command: `dsh --profile ${profile}` }], {
      kind: 'stale',
      stale: staleViewOf(instance),
      actions,
    })
    action = answer.action
  }
  if (action === 'cancel') {
    throw errors.remoteDshStale(
      {
        zh: '连接已按你的选择取消；远端那个实例仍在运行，没有被改动。',
        en: 'The connection was cancelled as you chose; that remote instance is still running and was not touched.',
      },
      { technical: `reason=${instance.reason} pid=${instance.pid} origin=${instance.origin}` },
    )
  }
  if (action === 'stop') {
    // Killing a pid the user confirmed requires proving it is still the process the prompt described: `/proc` may have
    // recycled the pid since the probe (the ownership module's `pid-reused` concern, reached here by explicit consent).
    const identity = await ctx.deps.processIdentity(runtime.ssh, instance.pid)
    if (identity.ok !== true) {
      ctx.progress.log(
        runtime,
        'info',
        `the stale remote web pid=${instance.pid} is already gone (${identity.reason}); starting a fresh instance`,
      )
      return { action: 'stop' }
    }
    if (
      (identity.dshHome !== '' && identity.dshHome !== layout.dshHome) ||
      !commandMatchesProfile(identity.command, profile)
    ) {
      throw errors.remoteDshStale(
        {
          zh: `远端实例（pid ${instance.pid}）的身份与记录不符，pid 可能已被复用；为避免误杀，本次没有停止它。`,
          en: `The remote instance (pid ${instance.pid}) no longer matches the recorded identity, so the pid may have been reused; it was not stopped, to avoid killing another process.`,
        },
        { technical: `reason=identity-mismatch pid=${instance.pid} dshHome=${identity.dshHome || 'unknown'}` },
      )
    }
    const stopped = await ctx.deps.stopWeb(runtime.ssh, layout, { pid: instance.pid })
    if (stopped.ok !== true) {
      throw errors.remoteDshStale(
        {
          zh: `远端实例（pid ${instance.pid}）没有确认停止；为避免两个实例并存，本次没有启动新实例。`,
          en: `The remote instance (pid ${instance.pid}) did not confirm its stop; no new instance was started, so the two cannot run side by side.`,
        },
        { technical: String(stopped.output ?? '').slice(0, 600) },
      )
    }
    runtime.alongsidePids = (Array.isArray(runtime.alongsidePids) ? runtime.alongsidePids : []).filter(
      (pid) => pid !== instance.pid,
    )
    ctx.progress.log(runtime, 'info', `stopped the stale remote web pid=${instance.pid}; starting a fresh instance`)
    return { action: 'stop' }
  }
  if (action === 'alongside') {
    const kept = Array.isArray(runtime.alongsidePids) ? [...runtime.alongsidePids] : []
    if (isPid(instance.pid) && !kept.includes(instance.pid)) kept.push(instance.pid)
    runtime.alongsidePids = kept
    runtime.warning = ALONGSIDE_WARNING
    runtime.warningSource = 'alongside'
    ctx.progress.log(
      runtime,
      'warn',
      `keeping the stale remote web pid=${instance.pid} next to a fresh instance, as chosen`,
    )
    return { action: 'alongside' }
  }
  const adopted = await adoptPatiently(ctx, runtime, layout, profile)
  if (adopted.state === 'adopted') {
    ctx.progress.log(runtime, 'info', `took over the running remote web pid=${adopted.instance.pid}`)
    return { action: 'adopted', instance: adopted.instance }
  }
  if (adopted.state === 'absent') {
    // It exited while the question was open: there is nothing left to adopt or to stop.
    ctx.progress.log(runtime, 'info', `the remote instance disappeared during the decision (${adopted.reason})`)
    return { action: 'stop' }
  }
  throw errors.remoteDshStale(
    {
      zh: '远端实例在放宽探测时限后仍然没有响应，无法接管；为避免两个实例并存，本次没有启动新实例。',
      en: 'The remote instance did not answer even with a longer deadline, so it could not be taken over; no new instance was started, so the two cannot run side by side.',
    },
    {
      technical: `reason=${adopted.instance.reason} pid=${adopted.instance.pid} deadlines=${PATIENT_ADOPT_TIMEOUTS_SEC.join('/')}s`,
    },
  )
}
