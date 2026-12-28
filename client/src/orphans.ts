// client/src/orphans.ts - OrphanCleanupModal: the host detail's explicit orphan-instance clean-up list (issue #106); after diagnostics.ts, before settings.ts.
//#region 11b. orphan instance clean-up
interface OrphanCleanupModalProps extends LocaleProps {
  state?: OrphanState | null
  onClose?: () => void
  onRetry?: (host: HostLike) => void
  onCleanup?: (host: HostLike, pids: number[]) => void
}

function orphanMemoryLabel(value: unknown): string {
  const kb = Number(value)
  if (!Number.isFinite(kb) || kb <= 0) return '0 MB'
  return kb >= 1024 ? (kb / 1024).toFixed(1) + ' MB' : Math.round(kb) + ' KB'
}

function orphanOriginLabel(t: Translate, candidate: OrphanCandidateView): string {
  if (candidate.origin === 'reattach') return t('orphanOriginReattach')
  if (candidate.origin === 'launch') return t('orphanOriginLaunch')
  return candidate.registered ? t('orphanOriginLaunch') : t('orphanOriginOwned')
}

function OrphanCleanupModal(props: OrphanCleanupModalProps) {
  const t = translatorOf(props)
  const locale = localeOf(props)
  const state = props.state || null
  const host = state ? state.host : null
  const busy = state ? state.busy === true : false
  const candidates = state && Array.isArray(state.candidates) ? state.candidates : []
  const [selected, setSelected] = useState<Record<string, boolean>>({})
  const candidateKey = candidates.map((candidate) => candidate.pid).join(',')
  useEffect(() => {
    setSelected({})
  }, [state && state.host ? state.host.id : '', candidateKey, state ? state.status : ''])
  if (!state || !host) return null
  const selectedPids = candidates
    .filter((candidate) => selected[String(candidate.pid)] === true)
    .map((candidate) => candidate.pid)
  const allSelected = candidates.length > 0 && selectedPids.length === candidates.length
  const toggle = (pid: number, checked: boolean) => setSelected((current) => ({ ...current, [String(pid)]: checked }))
  const toggleAll = (checked: boolean) => {
    const next: Record<string, boolean> = {}
    if (checked) for (const candidate of candidates) next[String(candidate.pid)] = true
    setSelected(next)
  }
  const result = state.result
  const notices: ReactNode[] = []
  if (result && result.stopped.length > 0) {
    notices.push(
      h(
        Notice,
        { key: 'stopped', tone: 'success', testId: 'orphan-cleanup-done' },
        t('orphanCleanupDone', { count: String(result.stopped.length) }),
      ),
    )
  }
  if (result && result.failed.length > 0) {
    notices.push(
      h(
        Notice,
        { key: 'failed', tone: 'error', testId: 'orphan-cleanup-failed' },
        t('orphanCleanupFailed', { count: String(result.failed.length) }) +
          ' (' +
          result.failed.map((failure) => 'pid ' + failure.pid + ': ' + failure.reason).join(', ') +
          ')',
      ),
    )
  }
  if (state.actionError) {
    const view = state.actionError
    notices.push(
      h(
        Notice,
        { key: 'action', tone: 'error', testId: 'orphan-cleanup-action-error' },
        resolveText(view.detail, locale) || resolveText(view.title, locale),
      ),
    )
  }
  let content: ReactNode
  if (state.status === 'loading') {
    content = box('div', 'drg-loading', h(Spinner, { size: 20 }), h('span', null, t('orphanLoading')))
  } else if (state.status === 'error') {
    content = h(ErrorCard, {
      t,
      locale,
      error: state.error,
      onRetry: () => {
        if (typeof props.onRetry === 'function') props.onRetry(host)
      },
    })
  } else {
    const rows = candidates.map((candidate) => {
      const checked = selected[String(candidate.pid)] === true
      const facts: Array<[string, string]> = [
        [t('orphanStarted'), candidate.startedAt ? formatTime(candidate.startedAt, locale) : t('orphanUnknown')],
        [
          t('orphanPort'),
          candidate.port === null || candidate.port === undefined ? t('orphanUnknown') : String(candidate.port),
        ],
        [t('orphanVersion'), candidate.version || t('orphanUnknown')],
        [t('orphanCpu'), (Number(candidate.cpuPercent) || 0).toFixed(1) + '%'],
        [t('orphanRss'), orphanMemoryLabel(candidate.rssKb)],
        [t('orphanOrigin'), orphanOriginLabel(t, candidate)],
      ]
      return h(
        'li',
        {
          key: String(candidate.pid),
          className: 'drg-orphan-row',
          'data-testid': 'orphan-candidate',
          'data-pid': String(candidate.pid),
        },
        h('input', {
          type: 'checkbox',
          checked,
          disabled: busy,
          'aria-label': t('orphanSelect', { pid: String(candidate.pid) }),
          'data-testid': 'orphan-checkbox-' + candidate.pid,
          onChange: (event: ReactChangeEvent<HTMLInputElement>) => toggle(candidate.pid, event.target.checked),
        }),
        box(
          'div',
          'drg-orphan-main',
          box('div', 'drg-orphan-pid', 'pid ' + candidate.pid),
          box(
            'div',
            'drg-orphan-facts',
            facts.map(([label, value]) =>
              h('span', { key: label, className: 'drg-orphan-fact' }, box('strong', null, label + ': '), value),
            ),
          ),
        ),
      )
    })
    content = box(
      'div',
      'drg-orphan',
      box('p', 'drg-paragraph', t('orphanBody', { name: String(host.name || host.id || '') })),
      notices.length > 0 ? box('div', 'drg-orphan-notices', ...notices) : null,
      candidates.length === 0
        ? h(Notice, { tone: 'info', testId: 'orphan-empty' }, t('orphanEmpty'))
        : box(
            'div',
            'drg-orphan-list-wrap',
            h(CheckRow, {
              label: t('orphanSelectAll'),
              checked: allSelected,
              disabled: busy,
              testId: 'orphan-select-all',
              onChange: toggleAll,
            }),
            box('ul', 'drg-orphan-list', ...rows),
          ),
    )
  }
  const footer = box(
    'div',
    'drg-modal-foot-row',
    h(
      Button,
      {
        variant: 'secondary',
        testId: 'orphan-retry',
        disabled: busy || state.status === 'loading',
        onClick: () => {
          if (typeof props.onRetry === 'function') props.onRetry(host)
        },
      },
      t('orphanRetry'),
    ),
    h(
      Button,
      { variant: 'secondary', testId: 'orphan-close', disabled: busy, onClick: props.onClose },
      t('orphanClose'),
    ),
    h(
      Button,
      {
        variant: 'danger',
        testId: 'orphan-cleanup-submit',
        disabled: busy || state.status !== 'done' || selectedPids.length === 0,
        busy,
        onClick: () => {
          if (busy || selectedPids.length === 0 || typeof props.onCleanup !== 'function') return
          props.onCleanup(host, selectedPids)
        },
      },
      busy ? t('orphanCleanupBusy') : t('orphanCleanup'),
    ),
  )
  return h(
    Modal,
    {
      title: t('orphanTitle'),
      wide: true,
      busy,
      dismissible: !busy,
      onClose: busy ? undefined : props.onClose,
      closeLabel: t('orphanClose'),
      testId: 'orphan-cleanup-dialog',
      footer,
    },
    content,
  )
}
