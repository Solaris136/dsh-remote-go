// client/src/manage-window.ts - ManageWindow, the remote host manager dialog; after overlay-state.ts, before plugin-overlay.ts.
interface ManageWindowProps extends LocaleProps {
  open?: boolean
  view?: string
  host?: HostView | null
  state?: StateView | null
  loading?: boolean
  error?: ErrorView | null
  busyHostId?: string | null
  mode?: StreamMode
  fingerprintBusy?: boolean
  onRetryLive?: (() => void) | null
  onClose?: () => void
  onShowList?: () => void
  onAdd?: () => void
  onRefresh?: () => void
  onOpenSettings?: () => void
  onOpenHost?: (host: HostView) => void
  onViewProgress?: (host: HostView) => void
  onDisconnectHost?: (host: HostView) => void
  onReconnectHost?: (host: HostView) => void
  onRestartHost?: (host: HostView) => void
  onStopRemoteHost?: (host: HostView) => void
  onEditHost?: (host: HostView) => void
  onDeleteHost?: (host: HostView) => void
  onDiagnoseHost?: (host: HostView) => void
  onOrphansHost?: (host: HostView) => void
  onAcceptFingerprint?: (host: HostView, remember: boolean) => void
  onRejectFingerprint?: (host: HostView) => void
  onRetry?: (host: HostView) => void
  onDiagnose?: (host: HostView) => void
}
function ManageWindow(props: ManageWindowProps) {
  const t = translatorOf(props)
  const locale = localeOf(props)
  // The three link actions share one confirmation. It is rendered as a sibling of this window's Modal, not inside
  // `.drg-modal-body`: a dialog nested in another layer inherits its `inert` state and stacks a second mask (issue #98).
  const [pendingAction, setPendingAction] = useState<{ kind: HostActionKind; host: HostView } | null>(null)
  const [actionBusy, setActionBusy] = useState(false)
  const askHostAction = (kind: HostActionKind, host: HostView | null | undefined) => {
    if (!host || typeof host.id !== 'string') return
    setPendingAction({ kind, host })
  }
  const cancelHostAction = () => {
    if (!actionBusy) setPendingAction(null)
  }
  const confirmHostAction = () => {
    const pending = pendingAction
    if (!pending || actionBusy) return
    const callback =
      pending.kind === 'stop'
        ? props.onStopRemoteHost
        : pending.kind === 'restart'
          ? props.onRestartHost
          : props.onDisconnectHost
    setActionBusy(true)
    const settle = () => {
      setActionBusy(false)
      setPendingAction(null)
    }
    try {
      // The Host action owns its own error toast; this dialog only waits for it, so a fast failure still closes.
      Promise.resolve(typeof callback === 'function' ? callback(pending.host) : null).then(settle, settle)
    } catch (_error) {
      // swallow-ok: a synchronous failure is already reported by the action's toast; the dialog must not stay stuck
      settle()
    }
  }
  if (props.open !== true) return null
  const host = props.host || null
  const connecting = props.view === 'connect' && host !== null && statusOf(host.status).window === true
  return h(
    'div',
    { className: 'drg-manage-window', 'data-testid': 'manage-window' },
    h(
      Modal,
      { wide: true, onClose: props.onClose, closeLabel: t('cancel'), ariaLabel: t('hostsTitle') },
      // The host list reads a subset under its own names: the three destructive actions ask here, before they run.
      connecting
        ? h(ConnectWindow, {
            t,
            locale,
            host,
            fingerprintBusy: props.fingerprintBusy === true,
            onAcceptFingerprint: (remember: boolean) => props.onAcceptFingerprint(host, remember),
            onRejectFingerprint: () => props.onRejectFingerprint(host),
            onBack: typeof props.onShowList === 'function' ? props.onShowList : props.onClose,
            onRetry: () => props.onRetry(host),
            onDiagnose: () => props.onDiagnose(host),
          })
        : h(HostListView, {
            ...props,
            onDisconnectHost: (target: Partial<HostView>) => askHostAction('disconnect', target as HostView),
            onRestartHost: (target: Partial<HostView>) => askHostAction('restart', target as HostView),
            onStopRemote: (target: Partial<HostView>) => askHostAction('stop', target as HostView),
          }),
    ),
    pendingAction
      ? h(HostActionDialog, {
          key: pendingAction.kind + ':' + pendingAction.host.id,
          t,
          kind: pendingAction.kind,
          hostName: String(pendingAction.host.name || pendingAction.host.id),
          busy: actionBusy,
          onConfirm: confirmHostAction,
          onCancel: cancelHostAction,
        })
      : null,
  )
}
