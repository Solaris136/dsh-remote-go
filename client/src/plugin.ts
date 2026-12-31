// client/src/plugin.ts - apply(ctx), the components map, the __test face and the plugin face returned to the loader; last module.
interface PluginCtx {
  effect(effect: () => unknown, id: string): unknown
  locale: PluginLocale
  slots: PluginSlots
  get(name: string): PluginWorkspace | null | undefined
  /** Cordis optional-service injection; absent in older hosts and the test apply harness. */
  inject?(deps: string[], callback: (scope: PluginCtx) => void): unknown
  /** Present inside an `inject(['shortcuts'], …)` scope. */
  shortcuts?: CarrierShortcutService
}
interface PluginLocale {
  register(namespace: string, dictionaries: Dictionaries): unknown
  bind(namespace: string): Translate
  getSnapshot?: () => { active?: unknown } | null
  getLocale?: () => { active?: unknown } | null
}
interface PluginSlots {
  inject(name: string, factory: () => unknown): unknown
  register(options: SlotOptions, component: unknown): unknown
}
interface SlotOptions {
  name: string
  id: string
  order: number
  locale: string
  inject: () => unknown
}
interface PluginWorkspace {
  pickDirectory?: () => unknown
}
/**
 * Remote hosts whose latest `/state` snapshot is known. `profile` is null when the Host reports none
 * (older Host or a host that has not connected yet); an absent key means no snapshot was read yet.
 */
const carrierRemoteProfiles: Record<string, string | null> = {}
let carrierProfilesPending = false
/** Remember every host's remote profile from one `/state` snapshot. */
function rememberCarrierHostProfiles(state: unknown) {
  if (!state || typeof state !== 'object') return
  const hosts = (state as { hosts?: unknown }).hosts
  if (!Array.isArray(hosts)) return
  for (const host of hosts) {
    if (!host || typeof host !== 'object') continue
    const record = host as { id?: unknown; remote?: { profile?: unknown } | null }
    if (typeof record.id !== 'string' || record.id === '') continue
    const profile = record.remote && typeof record.remote.profile === 'string' ? record.remote.profile : null
    carrierRemoteProfiles[record.id] = profile
  }
}
/** Read the latest host profiles in the background; a missing/failed request leaves the cache unchanged. */
function refreshCarrierRemoteProfiles() {
  if (carrierProfilesPending || typeof api === 'undefined' || !api || typeof api.getState !== 'function') return
  carrierProfilesPending = true
  try {
    api.getState().then(
      (state: StateView) => {
        carrierProfilesPending = false
        rememberCarrierHostProfiles(state)
      },
      () => {
        carrierProfilesPending = false
      },
    )
  } catch (_error) {
    carrierProfilesPending = false
  }
}
/** `browser.new` is registered by `dsh-client-ui-sidebar-browser`, which the Web runtime does not load.
 * Unknown profiles keep the legacy desktop→web translation so a Host without `/state` does not regress. */
function remoteAllowsBrowserNew(hostId: string): boolean {
  if (!Object.prototype.hasOwnProperty.call(carrierRemoteProfiles, hostId)) return true
  return carrierRemoteProfiles[hostId] === 'desktop'
}
/** The local shortcuts registry feeds the desktop shell's capture table (`keys`). The two browser chords
 * below have no DSH 0.4 command yet, so they are registered only while a remote desktop guest owns the
 * keyboard: the shell then captures them and our `webview` relay delivers them to the remote page. On the
 * local page (or with a local dialog/input focused) the registrations are disposed, so local behavior is
 * unchanged. `register` rejects conflicts with real DSH defaults; such a conflict leaves the chords local. */
interface CarrierShortcutBinding {
  code: string
  modifiers: string[]
}
interface CarrierShortcutCommand {
  id: string
  label: () => string
  aliases: string[]
  defaults: Record<string, CarrierShortcutBinding>
  regions: string[]
  modals: string[]
  resolve: () => { status: 'pass' } | { status: 'handled'; run: () => void }
}
interface CarrierShortcutService {
  register(command: CarrierShortcutCommand): () => void
}
let carrierShortcutService: CarrierShortcutService | null = null
let carrierShortcutDisposers: (() => void)[] = []
const CARRIER_REMOTE_CHORDS: Array<{ id: string; label: string; chord: CarrierShortcutChord; modifiers: string[] }> = [
  {
    id: 'remoteGo.forwardCtrlShiftT',
    label: 'dsh-remote-go: Ctrl+Shift+T',
    chord: { code: 'KeyT', ctrl: true, alt: false, shift: true, meta: false },
    modifiers: ['primary', 'shift'],
  },
  {
    id: 'remoteGo.forwardCtrlTab',
    label: 'dsh-remote-go: Ctrl+Tab',
    chord: { code: 'Tab', ctrl: true, alt: false, shift: false, meta: false },
    modifiers: ['primary'],
  },
]
/** The active remote guest that may receive host-captured chords right now. */
function carrierRemoteShortcutTarget(): CarrierEntry | null {
  const entry = shownCarrier()
  if (entry === null || entry.kind !== 'desktop' || guestView(entry) === null) return null
  if (entry.remoteFocus !== true) return null
  return entry
}
function disposeCarrierRemoteShortcuts() {
  const disposers = carrierShortcutDisposers
  carrierShortcutDisposers = []
  for (const dispose of disposers) {
    try {
      dispose()
    } catch (_error) {
      // swallow-ok: the shortcuts service may already be gone during plugin teardown
    }
  }
}
/** Keep the local capture registrations equal to "a remote desktop guest owns the keyboard". */
function syncCarrierRemoteShortcuts() {
  const service = carrierShortcutService
  const active = service !== null && typeof service.register === 'function' && carrierRemoteShortcutTarget() !== null
  if (!active) {
    if (carrierShortcutDisposers.length > 0) disposeCarrierRemoteShortcuts()
    return
  }
  if (carrierShortcutDisposers.length > 0) return
  const commands: CarrierShortcutCommand[] = CARRIER_REMOTE_CHORDS.map((item): CarrierShortcutCommand => ({
    id: item.id,
    label: () => item.label,
    aliases: [],
    defaults: { 'desktop:windows': { code: item.chord.code, modifiers: item.modifiers } },
    regions: ['page', 'editable', 'terminal'],
    modals: [],
    resolve: () => {
      const entry = carrierRemoteShortcutTarget()
      if (entry === null) return { status: 'pass' }
      return { status: 'handled', run: () => dispatchCarrierShortcut(entry, item.chord) }
    },
  }))
  try {
    for (const command of commands) carrierShortcutDisposers.push(service.register(command))
  } catch (_error) {
    // A real DSH/plugin binding already owns one of these chords: keep local behavior intact.
    disposeCarrierRemoteShortcuts()
  }
}
/** Called from the plugin's optional `shortcuts` injection; null uninstalls the registrations. */
function installCarrierRemoteShortcuts(service: CarrierShortcutService | null | undefined) {
  carrierShortcutService = service && typeof service.register === 'function' ? service : null
  if (carrierShortcutService === null) disposeCarrierRemoteShortcuts()
  else syncCarrierRemoteShortcuts()
}
function uninstallCarrierRemoteShortcuts() {
  carrierShortcutService = null
  disposeCarrierRemoteShortcuts()
}
function apply(ctx: PluginCtx) {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-remote-go: dictionaries')
  const t = ctx.locale.bind(NS)
  // Backfill the Host's version probe when the page exposes it, and start the authoritative `/state` read in parallel.
  ctx.effect(() => {
    const version = readBootVersion()
    if (version) api.reportLocalVersion(version)
    api.getState().then(
      (state) => rememberCarrierHostProfiles(state),
      () => {},
    )
    return () => {}
  }, 'dsh-remote-go: startup probe')
  // The desktop shell captures only chords present in the local shortcuts registry, so the remote
  // forwarding commands are installed while a remote guest owns the keyboard and disposed otherwise.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['shortcuts'], (scope) => {
      scope.effect(() => {
        installCarrierRemoteShortcuts(scope.shortcuts)
        return () => uninstallCarrierRemoteShortcuts()
      }, 'dsh-remote-go: remote shortcut capture')
    })
  }
  const getLocaleId = () => {
    try {
      const locale = ctx.locale
      const snapshot = typeof locale.getSnapshot === 'function' ? locale.getSnapshot() : null
      if (snapshot && typeof snapshot.active === 'string') return snapshot.active
      const current = typeof locale.getLocale === 'function' ? locale.getLocale() : null
      if (current && typeof current.active === 'string') return current.active
    } catch (_error) {
      // swallow-ok: a missing locale snapshot falls back to the default dictionary
    }
    return 'zh'
  }
  const panelStore = createPanelRequestStore()
  // A carrier's failure layer hands the window back to the local page through this hook.
  requestLocalPage = () => panelStore.requestIntent({ kind: 'local' })
  const wizardStore = createWizardStore()
  const toolStore = createToolRequestStore()
  const openWizard = (draft: WizardOpenInput) => {
    wizardStore.open(draft)
  }
  const sharedInject = () =>
    Object.assign(
      { panelStore, wizardStore, toolStore, openWizard, getLocaleId },
      {
        pickDirectory: async () => {
          try {
            const workspaceUi = ctx.get('uiWorkspace')
            if (workspaceUi && typeof workspaceUi.pickDirectory === 'function') {
              const picked = await workspaceUi.pickDirectory()
              return typeof picked === 'string' && picked !== '' ? picked : null
            }
          } catch (_error) {
            // swallow-ok: without the workspace UI the desktop preload picker below is used
          }
          return undefined
        },
      },
    )
  // All of it lives in the shell's overlay layer, above any remote window, so a dialog leaves the remote as it was.
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      { name: 'shell.overlay', id: PANEL_ID, order: 40, locale: NS, inject: sharedInject },
      PluginOverlay,
    ),
  )
  // The window's only host control is the switcher row in the owning page's sidebar: local plus every host.
  // It is the plugin's only host entry, and the ticker is a safety net for a shell that re-rendered the sidebar away.
  ctx.effect(() => {
    switcher.notice = (text) => {
      toolStore.requestNotice({ tone: 'error', text })
    }
    switcher.translate = (key) => t(key as DictKey)
    switcher.labelsOf = () => ({
      local: t('switcherLocal'),
      addHost: t('switcherAddHost'),
      manage: t('switcherManage'),
      exit: t('switcherExit'),
    })
    updateSwitcher()
    const timer = setInterval(() => updateSwitcher(), SWITCHER_TICK_MS)
    unrefTimer(timer)
    return () => {
      if (typeof clearInterval === 'function') clearInterval(timer)
      switcher.dispatch = null
      switcher.labelsOf = null
      switcher.notice = null
      switcher.translate = null
      const win = localWindow()
      if (win !== null && win.__drgHostRow && typeof win.__drgHostRow.destroy === 'function') win.__drgHostRow.destroy()
      closeOverlay().catch(() => {})
      switcher.installed = false
    }
  }, 'dsh-remote-go: host switcher row')
  function returnToLocal() {
    switcher.current = 'local'
    updateSwitcher({ current: 'local' })
    hideOverlays()
    panelStore.requestIntent({ kind: 'local' })
  }
  switcher.dispatch = (intent) => {
    const action = intent.action
    // The guest's menu produced a path; the local half does the SFTP read, so no remote bytes cross the bridge.
    if (action === 'download-file') {
      const { hostId, kind, path, name } = intent
      toolStore.requestDownload({ hostId, kind, path, name })
    } else if (action === 'open-external') {
      // `noopener,noreferrer` makes a successful open return null too, so only the local helper can tell refusal/unavailable.
      if (openExternalUrl(intent.url) !== 'opened') {
        toolStore.requestNotice({ tone: 'error', text: t('externalLinkBlocked') })
      }
    } else if (action === 'clipboard-write') {
      // The write happens here (the framed page cannot hold the permission); this promise is the guest's receipt.
      const text = typeof intent.text === 'string' ? intent.text : ''
      return copyText(text).then(
        (ok) => ({ ok: ok === true }),
        () => ({ ok: false }),
      )
    } else if (action === 'notify') {
      // Remote pages use the Web Notification API; the Windows carrier delivers a real system toast instead.
      if (intent.system === true) {
        if (intent.granted === true) {
          return api.notificationSupported().then((granted) => ({ ok: granted, delivered: false, granted }))
        }
        const title = typeof intent.title === 'string' ? intent.title : ''
        const body = typeof intent.body === 'string' ? intent.body : ''
        const tag = typeof intent.tag === 'string' ? intent.tag : ''
        const silent = intent.silent === true
        return api.sendNotification({ title, body, tag, silent }).then(
          (delivered) => ({ ok: delivered, delivered, reason: delivered ? undefined : 'unsupported' }),
          () => ({ ok: false, delivered: false, reason: 'unavailable' }),
        )
      }
      // Known codes map here; free text keeps its origin tag, so a remote notice never reads as local chrome.
      const code = typeof intent.code === 'string' ? intent.code : ''
      let message = ''
      if (code === 'clipboard-failed') message = t('clipboardWriteFailed')
      else if (typeof intent.text === 'string' && intent.text !== '') message = t('remoteNoticePrefix') + intent.text
      if (message !== '') toolStore.requestNotice({ tone: intent.tone === 'error' ? 'error' : 'info', text: message })
    } else if (action === 'focus-side') {
      // A guest reported focus inside the remote document: the remote side owns keys, audio and notifications.
      if (typeof intent.hostId === 'string' && typeof intent.active === 'boolean') {
        onGuestFocusIntent(intent.hostId, intent.active)
      }
    } else if (action === 'add') openWizard({ mode: 'add', host: null })
    else if (action === 'manage') panelStore.requestIntent({ kind: 'manage' })
    else if (action === 'disconnect' && typeof intent.hostId === 'string') {
      panelStore.requestIntent({ kind: 'disconnect', hostId: intent.hostId })
    } else {
      if (typeof intent.target !== 'string') return
      if (intent.target === 'local') returnToLocal()
      else {
        // Say where the window is going at once; the overlay host does the rest.
        switcher.current = intent.target
        updateSwitcher({ current: intent.target })
        panelStore.requestIntent({ kind: 'open', hostId: intent.target })
        api.activate(intent.target).catch(() => {})
      }
    }
  }
}
/** The panel parts the shell renders by name. */
const components = Object.assign(
  { RemoteIcon, PluginOverlay, HostListView, HostCard, EmptyHosts },
  { ManageWindow, ConnectWindow, ConnectLog, ConnectProgress, ErrorCard },
  { FingerprintCard, PasswordPrompt, RemoteConflictPrompt, StopRemoteDialog, KeyFilePicker },
  { HostActionDialog },
  { WizardDialog, DiagnoseDrawer, OrphanCleanupModal, SettingsModal, DownloadCenter, DownloadProgress },
  { StatusDot, Modal, Button, Notice, Toast },
)
const __test = Object.assign(
  { createDialogStack, subscribeState, subscribeConnectLog, applyLogFrame, mergeStatePreservingLogs },
  { seedLogsFromSnapshot, connectLogVisible, connectLogStatuses: CONNECT_LOG_STATUSES, stateRevision },
  { stateInstance, isNewerState, createFrameBatch, createLogPump, passwordEnterSubmits, streamRetryDelay },
  { initialDraft, buildHostInput, validateHostDraft, validateSettingsDraft, settingsPatchFromDraft },
  { settingsDraft, parseMaskedAddress, limits: HOST_LIMITS, sanitizeGuestIntent, createCarrierErrorLayer },
  { createLoadGuard, isValidLoopbackUrl, loadTimeoutMs: CARRIER_LOAD_TIMEOUT_MS, captionMenuStart, withTimeout },
  { STRINGS, zh, en, interpolate, makeFallbackT, localeKey: dictionaryKey, localeOf },
  { translatorOf, resolveText, resolveTextList, LOCAL_ERRORS },
  {
    uiStateEntriesOf,
    seedLocalWebUiState,
    desktopUiStateRestoreScript,
    DESKTOP_UI_STATE_CAPTURE_SCRIPT,
    DESKTOP_UI_STATE_READ_SCRIPT,
  },
  {
    isSessionTitleId,
    normalizeSessionTitleIds,
    parseSessionTitleScan,
    mountSessionTitles,
    sessionTitlesInstallScript,
    SESSION_TITLE_SCAN_SCRIPT,
    SESSION_TITLE_INSTALL_SCRIPT,
    pollDesktopSessionTitles,
    startDesktopSessionTitles,
    stopDesktopSessionTitles,
  },
)
const __drgExport = {
  inject: ['slots', 'locale'],
  apply,
  components,
  __test,
  api,
  toolRequests: { create: createToolRequestStore },
  carrier: Object.assign(
    { open: showOverlay, close: closeOverlay, closeOne: closeCarrier, hide: hideOverlays, warm: carrierWarm },
    { shown: () => carrierPool.current, surface: () => carrierSurface(), update: updateSwitcher },
    {
      script: () => HOST_ROW_SCRIPT,
      guestTools: () => GUEST_TOOLS_SCRIPT,
      focusGate: () => GUEST_FOCUS_SCRIPT,
      capabilities: () => CAPABILITY_BRIDGE_SCRIPT,
    },
    {
      bridge: (win: Window) => mountCapabilityBridge(win),
      partition: (win: Window, hostId: unknown) => mountGuestStorage(win, hostId),
    },
    { sidebarMirror: () => SIDEBAR_MIRROR_SCRIPT, intentsScript: () => TAKE_INTENTS_SCRIPT },
    { captionMenuStart: (collapsed: unknown, start?: unknown) => captionMenuStart(collapsed, start) },
  ),
}
