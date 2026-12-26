/** @jsxImportSource @opentui/solid */
import { Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { RGBA, ScrollBoxRenderable, TextAttributes } from "@opentui/core"
import type { Renderable } from "@opentui/core"
import { Database } from "bun:sqlite"
import { homedir } from "node:os"
import { join } from "node:path"

const BAR_WIDTH = 24

function formatInt(value: number): string {
  return new Intl.NumberFormat("en-US").format(Math.max(0, Math.round(value)))
}

function formatMoney(value: number): string {
  return `$${value.toFixed(2)}`
}

function safeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

interface ModelPricing {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

let pricingCache: { loadedAt: number; rows: Map<string, ModelPricing> } | undefined
const PRICING_CACHE_MS = 60_000

/** Read model prices from CC Switch's local SQLite (read-only). Missing DB/table returns nothing. */
function ccSwitchPricing(): Map<string, ModelPricing> {
  const now = Date.now()
  if (pricingCache && now - pricingCache.loadedAt < PRICING_CACHE_MS) return pricingCache.rows
  const rows = new Map<string, ModelPricing>()
  try {
    const db = new Database(join(homedir(), ".cc-switch", "cc-switch.db"), { readonly: true })
    try {
      const list = db
        .query("SELECT model_id, input_cost_per_million, output_cost_per_million, cache_read_cost_per_million, cache_creation_cost_per_million FROM model_pricing")
        .all() as Array<Record<string, unknown>>
      for (const row of list) {
        if (typeof row.model_id !== "string" || !row.model_id) continue
        const price = (value: unknown) => {
          const parsed = typeof value === "number" ? value : Number(value)
          return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
        }
        rows.set(row.model_id.toLowerCase(), {
          input: price(row.input_cost_per_million),
          output: price(row.output_cost_per_million),
          cacheRead: price(row.cache_read_cost_per_million),
          cacheWrite: price(row.cache_creation_cost_per_million),
        })
      }
    } finally {
      db.close()
    }
  } catch {
    // CC Switch not installed / DB unavailable: keep the existing $0.00 behavior.
  }
  pricingCache = { loadedAt: now, rows }
  return rows
}

function messageModelId(message: any): string {
  const id = message?.model?.id ?? message?.model?.modelID
  return typeof id === "string" ? id.trim().toLowerCase() : ""
}

function pricedMessageCost(message: any, pricing: Map<string, ModelPricing>): number {
  const direct = safeNumber(message?.cost)
  if (direct > 0) return direct
  const modelId = messageModelId(message)
  if (!modelId) return 0
  const price = pricing.get(modelId)
  if (!price) return 0
  const tokens = message?.tokens
  if (!tokens) return 0
  const input = safeNumber(tokens.input)
  const output = safeNumber(tokens.output)
  const reasoning = safeNumber(tokens.reasoning)
  const cacheRead = safeNumber(tokens.cache?.read)
  const cacheWrite = safeNumber(tokens.cache?.write)
  return (
    input * price.input +
    (output + reasoning) * price.output +
    cacheRead * price.cacheRead +
    cacheWrite * price.cacheWrite
  ) / 1_000_000
}

function messageTokenCount(message: any): number {
  const input = safeNumber(message?.tokens?.input)
  const output = safeNumber(message?.tokens?.output)
  const reasoning = safeNumber(message?.tokens?.reasoning)
  const cacheRead = safeNumber(message?.tokens?.cache?.read)
  const cacheWrite = safeNumber(message?.tokens?.cache?.write)
  return input + output + reasoning + cacheRead + cacheWrite
}

function buildBar(percent: number): { bar: string; clamped: number } {
  const clamped = Math.max(0, Math.min(100, percent))
  const filled = Math.max(0, Math.min(BAR_WIDTH, Math.round((clamped / 100) * BAR_WIDTH)))
  return {
    bar: `${"█".repeat(filled)}${"░".repeat(BAR_WIDTH - filled)}`,
    clamped,
  }
}

function View(props: { sessionID: string }) {
  const context = usePlugin()
  const session = createMemo(() => context.data.session.get(props.sessionID))
  const location = createMemo(() => {
    const directory = session()?.location.directory
    return directory ? { directory } : context.location ?? context.data.location.default()
  })

  createEffect(() => {
    void context.data.session.message.sync(props.sessionID)
  })
  createEffect(() => {
    void context.data.location.model.sync(location())
  })

  const messages = createMemo(() => context.data.session.message.list(props.sessionID) as any[])
  const sessionCost = createMemo(() => {
    const fromSession = safeNumber(session()?.cost)
    if (fromSession > 0) return fromSession
    const pricing = ccSwitchPricing()
    const list = messages() as any[]
    let total = 0
    let hasDirectCost = false
    for (const message of list) {
      if (message?.type !== "assistant" && message?.type !== "compaction") continue
      if (safeNumber(message?.cost) > 0) hasDirectCost = true
      total += pricedMessageCost(message, pricing)
    }
    // If OpenCode has no configured model prices for any message and CC Switch has no matching model,
    // total stays 0 and the widget keeps displaying $0.00.
    return hasDirectCost || total > 0 ? total : 0
  })

  const contextWindowFor = (model: any): number => {
    const providerID = model?.providerID
    const modelID = model?.id
    const current = (context.data.location.model.list(location()) ?? []).find(
      (item) => item.providerID === providerID && (item.id === modelID || item.modelID === modelID),
    )
    return safeNumber(current?.limit?.context)
  }

  const usage = createMemo(() => {
    const list = messages() as any[]
    let lastAssistant: any
    let lastAssistantIndex = -1
    for (let i = list.length - 1; i >= 0; i--) {
      const message = list[i]
      if (message?.type === "assistant" && safeNumber(message?.tokens?.output) > 0) {
        lastAssistant = message
        lastAssistantIndex = i
        break
      }
    }

    let lastCompaction: any
    let lastCompactionIndex = -1
    for (let i = list.length - 1; i >= 0; i--) {
      const message = list[i]
      if (message?.type === "compaction" && message?.status === "completed") {
        lastCompaction = message
        lastCompactionIndex = i
        break
      }
    }

    if (lastCompactionIndex > lastAssistantIndex) {
      // Compaction tokens.input/cache are the previous context; only the
      // generated summary (output + reasoning) approximates the new context.
      const tokens = safeNumber(lastCompaction?.tokens?.output) + safeNumber(lastCompaction?.tokens?.reasoning)
      const contextWindow = contextWindowFor(lastCompaction?.model ?? lastAssistant?.model)
      const percent = contextWindow > 0 ? Math.round((tokens / contextWindow) * 100) : 0
      return {
        tokens,
        contextWindow,
        percent,
        compacted: true,
      }
    }

    if (!lastAssistant) {
      return {
        tokens: 0,
        contextWindow: 0,
        percent: 0,
        compacted: false,
      }
    }

    const tokens = messageTokenCount(lastAssistant)
    const contextWindow = contextWindowFor(lastAssistant?.model)
    const percent = contextWindow > 0 ? Math.round((tokens / contextWindow) * 100) : 0

    return {
      tokens,
      contextWindow,
      percent,
      compacted: false,
    }
  })

  const detailLine = createMemo(() => {
    const state = usage()
    const limitText = state.contextWindow > 0 ? formatInt(state.contextWindow) : "--"
    const tokens = state.compacted ? "~" + formatInt(state.tokens) : formatInt(state.tokens)
    return tokens + " / " + limitText + " / " + formatMoney(sessionCost())
  })

  const theme = () => context.theme
  const [detailProgress, setDetailProgress] = createSignal(0)
  const DETAIL_HIDE_AT = 0.72
  let panel: Renderable | undefined
  let scrollBox: ScrollBoxRenderable | undefined
  let lastScrollTop = 0
  let lastScrollAt = 0
  let hideSpeed = 0
  let hideProgress = 0
  let hideTarget: 0 | 1 = 0
  let hideTimer: ReturnType<typeof setInterval> | undefined

  const stopHideTimer = () => {
    if (hideTimer !== undefined) {
      clearInterval(hideTimer)
      hideTimer = undefined
    }
  }

  // Host newer OpenTUI exposes padding on the scrollbox content renderable.
  // Collapsing the detail row (-1) is paired with +1 content bottom padding so
  // the total scroll height never changes while scrolling (prevents bottom-edge flicker).
  const setBottomPadding = (value: number) => {
    const content = scrollBox?.content as any
    if (!content || content.paddingBottom === value) return
    try {
      content.paddingBottom = value
    } catch {
      // Older OpenTUI content renderables may not expose paddingBottom; ignore safely.
    }
  }

  const runHideAnimation = (target: 0 | 1, speed: number) => {
    hideTarget = target
    if (target === 0) {
      stopHideTimer()
      hideProgress = 0
      setBottomPadding(0)
      setDetailProgress(0)
      return
    }
    hideSpeed = speed
    if (hideTimer !== undefined || hideProgress >= 1) return
    let last = Date.now()
    hideTimer = setInterval(() => {
      const now = Date.now()
      const dt = Math.min(64, Math.max(8, now - last))
      last = now
      if (hideTarget === 0) {
        hideProgress = Math.max(0, hideProgress - 10 * (dt / 1000))
        if (hideProgress < DETAIL_HIDE_AT) setBottomPadding(0)
        setDetailProgress(hideProgress)
        if (hideProgress <= 0) stopHideTimer()
        return
      }
      // Faster scrolling increases the hide rate; slower scrolling collapses the line gradually.
      const rate = Math.min(18, Math.max(2.5, hideSpeed * 0.06))
      const previous = hideProgress
      hideProgress = Math.min(1, hideProgress + rate * (dt / 1000))
      if (previous < DETAIL_HIDE_AT && hideProgress >= DETAIL_HIDE_AT) setBottomPadding(1)
      setDetailProgress(hideProgress)
      if (hideProgress >= 1) stopHideTimer()
    }, 16)
  }

  // Keep this widget pinned to the top of the host sidebar scrollbox while other
  // sidebar plugins scroll underneath it. Scrolling collapses the detail row.
  const syncScroll = () => {
    if (!panel || panel.isDestroyed) return
    if (!scrollBox || scrollBox.isDestroyed) {
      let ancestor: Renderable | undefined = panel.parent
      while (ancestor && !(ancestor instanceof ScrollBoxRenderable)) ancestor = ancestor.parent
      scrollBox = ancestor instanceof ScrollBoxRenderable ? ancestor : undefined
    }
    const scroll = scrollBox
    if (!scroll) return
    // Keep the pinned context panel above later sidebar siblings (including OMO-Slim),
    // raising any per-claim wrapper between the panel and the scrollbox content too.
    let layer: Renderable | undefined = panel
    while (layer && layer !== scroll && layer !== scroll.content) {
      if (layer.zIndex < 10) layer.zIndex = 10
      layer = layer.parent ?? undefined
    }
    const viewportTop = scroll.viewport?.y ?? scroll.y
    const baseY = panel.parent ? panel.parent.y : panel.y
    panel.translateY = Math.max(0, viewportTop - baseY)

    const top = scroll.scrollTop
    const now = Date.now()
    if (top <= 0) {
      lastScrollTop = 0
      lastScrollAt = now
      hideSpeed = 0
      runHideAnimation(0, 0)
      return
    }
    const delta = top - lastScrollTop
    lastScrollTop = top
    if (delta > 0) {
      const dt = Math.max(8, now - lastScrollAt)
      lastScrollAt = now
      hideSpeed = (delta / dt) * 1000
      runHideAnimation(1, hideSpeed)
    } else if (hideProgress > 0 && hideProgress < 1 && hideTimer === undefined) {
      runHideAnimation(1, hideSpeed)
    }
  }

  const attachSticky = (node: Renderable) => {
    panel = node
    node.onLifecyclePass = syncScroll
  }
  const frameSync = async () => {
    syncScroll()
  }
  const renderer = (context as any).renderer
  renderer?.setFrameCallback?.(frameSync)
  onCleanup(() => {
    stopHideTimer()
    renderer?.removeFrameCallback?.(frameSync)
    if (panel) panel.onLifecyclePass = null
  })

  const detailFg = () => {
    const muted = theme().text.muted
    const bg = theme().background.raised.base
    const t = Math.min(1, detailProgress() / DETAIL_HIDE_AT)
    return RGBA.fromValues(
      muted.r + (bg.r - muted.r) * t,
      muted.g + (bg.g - muted.g) * t,
      muted.b + (bg.b - muted.b) * t,
      muted.a,
    )
  }

  const progress = createMemo(() => {
    const percent = usage().percent
    const bar = buildBar(percent)
    const color = percent >= 90
      ? theme().text.feedback.error.base
      : percent >= 70
        ? theme().text.feedback.warning.base
        : theme().hue.accent[200]
    return {
      bar: bar.bar,
      color,
      percent: bar.clamped,
    }
  })

  return (
    <box
      ref={attachSticky}
      width="100%"
      flexShrink={0}
      zIndex={10}
      backgroundColor={theme().background.raised.base}
    >
      <text fg={theme().text.base} attributes={TextAttributes.BOLD}>Context</text>
      <box flexDirection="row" gap={1}>
        <text fg={progress().color}>{progress().bar}</text>
        <text fg={progress().color}> {progress().percent}%</text>
      </box>
      <Show when={detailProgress() < DETAIL_HIDE_AT}>
        <text fg={detailFg()}>{detailLine()}</text>
      </Show>
      {/* Opaque separator row over the parent gap row so scrolled content never touches Context. */}
      <box
        position="absolute"
        left={0}
        top={detailProgress() < DETAIL_HIDE_AT ? 3 : 2}
        width="100%"
        height={1}
        flexShrink={0}
        backgroundColor={theme().background.raised.base}
      />
    </box>
  )
}

export default Plugin.define({
  id: "streetturtle.context-progress",
  setup(context) {
    context.ui.slot({
      prepend: "sidebar.content",
      render: (input) => <View sessionID={input.sessionID} />,
    })
  },
})
