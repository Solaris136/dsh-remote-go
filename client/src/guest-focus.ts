// client/src/guest-focus.ts - focus-side audio gate: pause/suspend the remote page's media while the local side owns focus; after guest-tools.ts, before guest-storage.ts.
/** A guest's own audio players/contexts, remembered across focus switches so they can resume when the remote side owns focus again. */
type FocusMediaElement = {
  paused?: boolean
  isConnected?: boolean
  play?: () => Promise<void> | undefined
  pause?: () => void
  _drgWantedPlay?: boolean
  _drgPausedByGate?: boolean
}
type FocusAudioContext = {
  state?: string
  resume?: () => Promise<void>
  suspend?: () => Promise<void>
  _drgWantedRun?: boolean
  _drgPausedByGate?: boolean
}
type FocusMediaPrototype = {
  play?: (this: FocusMediaElement) => Promise<void> | undefined
  pause?: (this: FocusMediaElement) => void
  _drgMediaGate?: boolean
}
type FocusContextPrototype = {
  resume?: (this: FocusAudioContext) => Promise<void>
  suspend?: (this: FocusAudioContext) => Promise<void>
  _drgContextProtoGate?: boolean
  _drgFactoryGate?: boolean
}
type FocusAudioConstructor = Function & {
  new (src?: string): FocusMediaElement
  prototype?: object
  _drgAudioGate?: boolean
}
type FocusAudioContextConstructor = Function & {
  new (...args: unknown[]): FocusAudioContext
  prototype?: FocusContextPrototype
  _drgContextGate?: boolean
}
type FocusAudioNodeConstructor = {
  prototype?: { connect?: (...args: unknown[]) => unknown; _drgNodeGate?: boolean }
}
type FocusGuestWindow = Window & {
  HTMLMediaElement?: { prototype?: FocusMediaPrototype }
  Audio?: FocusAudioConstructor
  AudioContext?: FocusAudioContextConstructor
  webkitAudioContext?: FocusAudioContextConstructor
  AudioNode?: FocusAudioNodeConstructor
}
/** Gate every guest audio surface by host-driven active state; a same-origin frame calls it directly, a webview via toString. */
function mountGuestFocus(win: Window): string {
  try {
    if (!win || typeof win !== 'object') return 'no-window'
    if (win.__drgFocusGate === true) return 'already'
    var doc = win.document
    var w = win as FocusGuestWindow
    var active = true
    var media: FocusMediaElement[] = []
    var contexts: FocusAudioContext[] = []
    var nativeMediaPlay: ((this: FocusMediaElement) => Promise<void> | undefined) | null = null
    var nativeMediaPause: ((this: FocusMediaElement) => void) | null = null
    var nativeContextResume: ((this: FocusAudioContext) => Promise<void>) | null = null
    var nativeContextSuspend: ((this: FocusAudioContext) => Promise<void>) | null = null
    var rememberMedia = function (element: FocusMediaElement | null | undefined) {
      if (!element || media.indexOf(element) >= 0) return
      media.push(element)
    }
    var rememberContext = function (context: FocusAudioContext | null | undefined) {
      if (!context || contexts.indexOf(context) >= 0) return
      contexts.push(context)
    }
    var suspendContext = function (context: FocusAudioContext) {
      if (context.state !== 'running' || context._drgWantedRun === false || context._drgPausedByGate === true) return
      context._drgPausedByGate = true
      try {
        if (nativeContextSuspend !== null) {
          var stopping = nativeContextSuspend.call(context)
          if (stopping && typeof stopping.catch === 'function') stopping.catch(function () {})
        } else if (typeof context.suspend === 'function') context.suspend()
      } catch (_error) {
        // swallow-ok: a closed context cannot be suspended
      }
    }
    var resumeContext = function (context: FocusAudioContext) {
      if (context._drgPausedByGate !== true) return
      context._drgPausedByGate = false
      if (context._drgWantedRun === false) return
      try {
        if (nativeContextResume !== null) {
          var resuming = nativeContextResume.call(context)
          if (resuming && typeof resuming.catch === 'function') resuming.catch(function () {})
        } else if (typeof context.resume === 'function') context.resume()
      } catch (_error) {
        // swallow-ok: a closed context cannot be resumed
      }
    }
    var noteContext = function (context: FocusAudioContext | null | undefined) {
      if (!context) return
      rememberContext(context)
      if (!active) suspendContext(context)
    }
    var pauseOne = function (element: FocusMediaElement) {
      if (element.paused !== false || element._drgPausedByGate === true) return
      if (element._drgWantedPlay === false) return
      element._drgWantedPlay = true
      element._drgPausedByGate = true
      try {
        if (nativeMediaPause !== null) nativeMediaPause.call(element)
        else if (typeof element.pause === 'function') element.pause()
      } catch (_error) {
        // swallow-ok: a detached or closed media element cannot be paused
      }
    }
    var resumeOne = function (element: FocusMediaElement) {
      if (element._drgPausedByGate !== true) return
      element._drgPausedByGate = false
      if (element._drgWantedPlay === false || element.isConnected === false) return
      try {
        var pending =
          nativeMediaPlay !== null
            ? nativeMediaPlay.call(element)
            : typeof element.play === 'function'
              ? element.play()
              : undefined
        if (pending && typeof pending.catch === 'function') pending.catch(function () {})
      } catch (_error) {
        // swallow-ok: autoplay policy may refuse the resume; the next user gesture tries again
      }
    }
    var scanMedia = function () {
      if (!doc || typeof doc.querySelectorAll !== 'function') return
      var nodes = null
      try {
        nodes = doc.querySelectorAll('audio,video')
      } catch (_error) {
        nodes = null
      }
      if (!nodes) return
      for (var index = 0; index < nodes.length; index += 1) {
        var element = nodes[index] as FocusMediaElement
        rememberMedia(element)
        if (!active) pauseOne(element)
      }
    }
    var applyActive = function () {
      if (!active) {
        scanMedia()
        for (var mediaIndex = 0; mediaIndex < media.length; mediaIndex += 1) pauseOne(media[mediaIndex])
        for (var contextIndex = 0; contextIndex < contexts.length; contextIndex += 1) {
          suspendContext(contexts[contextIndex])
        }
        return
      }
      for (var resumeIndex = 0; resumeIndex < media.length; resumeIndex += 1) resumeOne(media[resumeIndex])
      for (var contextResume = 0; contextResume < contexts.length; contextResume += 1) {
        resumeContext(contexts[contextResume])
      }
    }
    // --- HTMLMediaElement: remember play intent and pause while the local side owns focus ------------
    var mediaCtor = w.HTMLMediaElement
    var mediaProto = mediaCtor && mediaCtor.prototype ? mediaCtor.prototype : null
    if (mediaProto && mediaProto._drgMediaGate !== true) {
      nativeMediaPlay = typeof mediaProto.play === 'function' ? mediaProto.play : null
      nativeMediaPause = typeof mediaProto.pause === 'function' ? mediaProto.pause : null
      if (nativeMediaPlay !== null) {
        mediaProto.play = function (this: FocusMediaElement) {
          rememberMedia(this)
          this._drgWantedPlay = true
          if (!active) {
            this._drgPausedByGate = true
            try {
              if (nativeMediaPause !== null) nativeMediaPause.call(this)
            } catch (_error) {
              // swallow-ok: already paused or detached
            }
            return Promise.resolve(undefined)
          }
          return nativeMediaPlay!.call(this)
        }
      }
      if (nativeMediaPause !== null) {
        mediaProto.pause = function (this: FocusMediaElement) {
          rememberMedia(this)
          this._drgWantedPlay = false
          this._drgPausedByGate = false
          return nativeMediaPause!.call(this)
        }
      }
      mediaProto._drgMediaGate = true
    }
    // --- Audio(): remember every constructed player, including ones never appended to the DOM ------
    var NativeAudio = w.Audio
    if (typeof NativeAudio === 'function' && NativeAudio._drgAudioGate !== true) {
      var gatedAudio = Object.assign(
        function (this: unknown, src?: string) {
          var element = arguments.length > 0 ? new NativeAudio(src) : new NativeAudio()
          if (typeof element === 'object' && element !== null) rememberMedia(element)
          return element
        },
        { prototype: NativeAudio.prototype, _drgAudioGate: true },
      )
      try {
        Object.defineProperty(w, 'Audio', { configurable: true, writable: true, value: gatedAudio })
      } catch (_error) {
        // swallow-ok: a frozen Audio keeps the native constructor; play()/scan() still gate it
      }
    }
    // Autoplay/created media may start without calling play(); the capture listener pauses it right away.
    if (doc && typeof doc.addEventListener === 'function') {
      try {
        doc.addEventListener(
          'play',
          function (event: Event) {
            var element = event && (event.target as FocusMediaElement | null)
            if (!element) return
            rememberMedia(element)
            if (!active) pauseOne(element)
          },
          true,
        )
      } catch (_error) {
        // swallow-ok: a document without capture listeners still pauses on scan
      }
    }
    // --- WebAudio: wrap the constructors and remember contexts created before this gate was installed --
    var contextCtor = w.AudioContext
    var contextProto = contextCtor && contextCtor.prototype ? contextCtor.prototype : null
    if (contextProto && contextProto._drgContextProtoGate !== true) {
      nativeContextResume = typeof contextProto.resume === 'function' ? contextProto.resume : null
      nativeContextSuspend = typeof contextProto.suspend === 'function' ? contextProto.suspend : null
      if (nativeContextResume !== null) {
        contextProto.resume = function (this: FocusAudioContext) {
          rememberContext(this)
          this._drgWantedRun = true
          if (!active) return Promise.resolve(undefined)
          return nativeContextResume!.call(this)
        }
      }
      if (nativeContextSuspend !== null) {
        contextProto.suspend = function (this: FocusAudioContext) {
          rememberContext(this)
          this._drgWantedRun = false
          this._drgPausedByGate = false
          return nativeContextSuspend!.call(this)
        }
      }
      contextProto._drgContextProtoGate = true
    }
    var patchNamedContext = function (name: 'AudioContext' | 'webkitAudioContext') {
      var Native = w[name]
      if (typeof Native !== 'function' || Native._drgContextGate === true) return
      var gated = Object.assign(
        function (this: unknown, ...args: unknown[]) {
          var context = Reflect.construct(Native, args) as FocusAudioContext
          rememberContext(context)
          if (context._drgWantedRun === undefined) context._drgWantedRun = true
          if (!active) suspendContext(context)
          return context
        },
        { prototype: Native.prototype, _drgContextGate: true },
      )
      try {
        Object.setPrototypeOf(gated, Native)
      } catch (_error) {
        // swallow-ok: static helpers are optional; construction still works
      }
      try {
        Object.defineProperty(w, name, { configurable: true, writable: true, value: gated })
      } catch (_error) {
        // swallow-ok: a frozen constructor keeps the native context, which still follows focus via prototype hooks
      }
    }
    patchNamedContext('AudioContext')
    patchNamedContext('webkitAudioContext')
    // Contexts created before this gate installed are still discovered when their node graph starts or is patched.
    var nodeCtor = w.AudioNode
    var nodeProto = nodeCtor && nodeCtor.prototype ? nodeCtor.prototype : null
    if (nodeProto && nodeProto._drgNodeGate !== true && typeof nodeProto.connect === 'function') {
      var nativeConnect = nodeProto.connect
      nodeProto.connect = function (this: { context?: FocusAudioContext }, ...args: unknown[]) {
        noteContext(this.context)
        return nativeConnect.apply(this, args)
      }
      nodeProto._drgNodeGate = true
    }
    var factoryNames = [
      'createBufferSource',
      'createOscillator',
      'createGain',
      'createConstantSource',
      'createBiquadFilter',
      'createAnalyser',
      'createPanner',
      'createStereoPanner',
      'createConvolver',
      'createDynamicsCompressor',
      'createDelay',
      'createChannelSplitter',
      'createChannelMerger',
      'createWaveShaper',
    ]
    if (contextProto && contextProto._drgFactoryGate !== true) {
      var protoRecord = contextProto as Record<string, unknown>
      factoryNames.forEach(function (factoryName) {
        var nativeFactory = protoRecord[factoryName]
        if (typeof nativeFactory !== 'function') return
        protoRecord[factoryName] = function (this: FocusAudioContext, ...args: unknown[]) {
          noteContext(this)
          return (nativeFactory as (...args: unknown[]) => unknown).apply(this, args)
        }
      })
      protoRecord._drgFactoryGate = true
    }
    // Focus back inside the remote document means the remote side is active again; the desktop host polls this intent.
    var notifyFocus = function () {
      var intent: GuestIntentLike = { action: 'focus-side', active: true }
      try {
        if (typeof win.__drgBridgeSink === 'function') win.__drgBridgeSink(intent)
        else {
          var queue = win.__drgBridgeQueue
          if (!queue || typeof queue.push !== 'function') queue = []
          queue.push(intent)
          win.__drgBridgeQueue = queue
        }
      } catch (_error) {
        // swallow-ok: the local half may already be gone; focus state is retried on the next click
      }
    }
    if (typeof win.addEventListener === 'function') {
      win.addEventListener('focus', notifyFocus)
    }
    if (doc && typeof doc.addEventListener === 'function') {
      try {
        doc.addEventListener('focusin', notifyFocus, true)
      } catch (_error) {
        // swallow-ok: focus events are an enhancement; the host also switches on window focus
      }
    }
    win.__drgSetActive = function (next: boolean) {
      active = next === true
      applyActive()
      return active
    }
    win.__drgFocusGate = true
    return 'installed'
  } catch (_error) {
    return 'error'
  }
}

const GUEST_FOCUS_SCRIPT = '(' + mountGuestFocus.toString() + ')(window)'
