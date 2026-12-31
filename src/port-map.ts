/** Additional remote-port mappings kept on Windows loopback alongside the main UI tunnel. They reuse the same SSH transport, live only while connected, and every binding is closed with the main tunnel. */
import type { WatchdogCtx } from './context.js'
import { errors } from './errors.js'
import type { HostRuntime, PortTunnelBinding } from './host-runtime.js'
import type { PortMapping } from './settings.js'
import { isPid, messageOf } from './util.js'
import { LinkCancelled, assertStillWanted, assertTransportOpen } from './connect/guards.js'

function mappingLabel(remotePort: number, localPort: number): string {
  return `127.0.0.1:${localPort > 0 ? localPort : 'auto'} -> remote 127.0.0.1:${remotePort}`
}

async function closeBindings(bindings: PortTunnelBinding[]): Promise<void> {
  for (const binding of bindings) {
    try {
      await binding.tunnel.close()
    } catch {
      // swallow-ok: teardown continues; a dead listener needs no second error
    }
  }
}

/** Open every configured mapping in order; on any failure close the ones already opened and report a clear port-map failure. */
export async function openPortMappings(
  ctx: WatchdogCtx,
  runtime: HostRuntime,
  mappings: readonly PortMapping[],
): Promise<void> {
  if (!Array.isArray(mappings) || mappings.length === 0) return
  assertTransportOpen(runtime)
  const opened: PortTunnelBinding[] = []
  try {
    for (const mapping of mappings) {
      const remotePort = Number(mapping?.remotePort)
      const requestedLocalPort = Number(mapping?.localPort) || 0
      if (
        !Number.isInteger(remotePort) ||
        remotePort < 1 ||
        remotePort > 65535 ||
        !Number.isInteger(requestedLocalPort) ||
        requestedLocalPort < 0 ||
        requestedLocalPort > 65535
      ) {
        throw errors.invalidInput('portMappings', {
          zh: '端口映射不合法：远端端口必须在 1-65535，本地端口必须在 0-65535。',
          en: 'Invalid port mapping: remotePort must be 1-65535 and localPort must be 0-65535.',
        })
      }
      let tunnel
      try {
        tunnel = await ctx.deps.tunnelFactory({
          ssh: runtime.ssh,
          remoteHost: '127.0.0.1',
          listenHost: '127.0.0.1',
          listenPort: requestedLocalPort,
          remotePort,
          onError: (error) =>
            ctx.progress.log(
              runtime,
              'warn',
              `port map ${mappingLabel(remotePort, requestedLocalPort)} connection failed: ${messageOf(error)}`,
            ),
        })
        const localPort = Number(tunnel?.localPort)
        if (!Number.isInteger(localPort) || !isPid(localPort) || localPort > 65535) {
          try {
            await tunnel?.close?.()
          } catch {
            // swallow-ok: the listener never carried a caller; the internal error is what matters
          }
          throw new Error(`the tunnel factory returned no usable local port (${tunnel?.localPort})`)
        }
        assertStillWanted(ctx, runtime)
        assertTransportOpen(runtime)
        const binding: PortTunnelBinding = { tunnel, remotePort, requestedLocalPort, localPort }
        opened.push(binding)
        runtime.portTunnels = [...opened]
        ctx.progress.log(runtime, 'info', `port map open: 127.0.0.1:${localPort} -> remote 127.0.0.1:${remotePort}`)
      } catch (error) {
        if (error instanceof LinkCancelled) throw error
        const target = requestedLocalPort > 0 ? `127.0.0.1:${requestedLocalPort}` : 'an automatic loopback port'
        throw errors.portMapFailed(
          {
            zh: `无法把远端端口 ${remotePort} 映射到 Windows ${target}：${messageOf(error)}`,
            en: `Could not map remote port ${remotePort} to Windows ${target}: ${messageOf(error)}`,
          },
          { technical: `remotePort=${remotePort} localPort=${requestedLocalPort || 'auto'} cause=${messageOf(error)}` },
        )
      }
    }
  } catch (error) {
    await closeBindings(opened)
    runtime.portTunnels = []
    throw error
  }
  ctx.emitState()
}

/** Close every mapping listener and clear the runtime list; called from closeTunnel on every teardown. */
export async function closePortMappings(runtime: HostRuntime): Promise<void> {
  const bindings = Array.isArray(runtime.portTunnels) ? runtime.portTunnels : []
  runtime.portTunnels = []
  await closeBindings(bindings)
}
