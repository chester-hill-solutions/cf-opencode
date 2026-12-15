/* eslint-disable jsx-a11y/no-noninteractive-tabindex -- Scrollable content needs keyboard focus. */
import {
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type Ref,
} from "react"
import { cn } from "../../lib/utils"
import { Button } from "./button"
import { useUiI18n } from "./i18n"
import { Spinner } from "./spinner"

export type MessageScrollerHandle = {
  scrollToLatest: () => void
  scrollToMessage: (id: string) => boolean
}
export type MessageScrollerProps<T> = Omit<
  ComponentProps<"section">,
  "children" | "ref"
> & {
  items: readonly T[]
  getKey: (item: T) => string
  renderMessage: (item: T) => ReactNode
  label?: string
  hasOlder?: boolean
  onLoadOlder?: () => void | Promise<void>
  initialMessageId?: string
  announceNewMessages?: boolean
  viewportClassName?: string
  ref?: Ref<MessageScrollerHandle>
}

type ReadingPosition = { id: string; top: number; scrollTop: number }

function atBottom(element: HTMLElement) {
  return element.scrollTop > 0 &&
    element.scrollHeight - element.clientHeight - element.scrollTop <= 1
}

function visibleMessage(viewport: HTMLElement, body: HTMLElement | null) {
  if (!body) return null
  const bounds = viewport.getBoundingClientRect()
  for (const row of body.children) {
    const rect = row.getBoundingClientRect()
    if (rect.bottom <= bounds.top) continue
    if (rect.top >= bounds.bottom) break
    const id = row.getAttribute("data-message-id")
    if (id !== null) return { id, top: rect.top, scrollTop: viewport.scrollTop }
  }
  return null
}

function messageById(body: HTMLElement | null, id: string) {
  return Array.from(body?.children ?? []).find(
    (child) => child.getAttribute("data-message-id") === id
  )
}

/** Follow streamed content only while at the end; preserve position on prepends. */
export function MessageScroller<T>({
  items,
  getKey,
  renderMessage,
  label,
  hasOlder = false,
  onLoadOlder,
  initialMessageId,
  announceNewMessages = false,
  viewportClassName,
  className,
  ref,
  ...props
}: MessageScrollerProps<T>) {
  const { t } = useUiI18n()
  const viewport = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const jumpRow = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const followedTop = useRef<number | null>(null)
  const anchor = useRef<ReadingPosition | null>(null)
  const initialized = useRef(false)
  const loadFocus = useRef<Element | null>(null)
  const [following, setFollowing] = useState(true)
  const [load, setLoad] = useState({ loading: false, failed: false })
  const { loading, failed } = load
  const canLoad = Boolean(hasOlder && onLoadOlder)

  function updateFollowing(next: boolean) {
    const row = jumpRow.current
    if (next && row?.contains(row.ownerDocument.activeElement))
      viewport.current?.focus({ preventScroll: true })
    follow.current = next
    setFollowing(next)
  }

  function followEnd(element: HTMLElement) {
    element.scrollTop = element.scrollHeight
    // A later resize can move the end before this write's scroll event arrives.
    followedTop.current = element.scrollTop
  }

  function scrollToLatest() {
    const element = viewport.current
    if (!element) return
    followEnd(element)
    anchor.current = null
    updateFollowing(true)
  }
  function scrollToMessage(id: string) {
    const element = viewport.current
    const message = messageById(content.current, id)
    if (!element || !(message instanceof HTMLElement)) return false
    element.scrollTop +=
      message.getBoundingClientRect().top - element.getBoundingClientRect().top
    followedTop.current = null
    updateFollowing(false)
    anchor.current = visibleMessage(element, content.current)
    return true
  }
  useImperativeHandle(ref, () => ({ scrollToLatest, scrollToMessage }))

  function syncPosition(element: HTMLElement, body: HTMLElement) {
    if (follow.current) {
      // Don't overwrite a user scroll whose event hasn't arrived yet.
      if (followedTop.current !== null && followedTop.current !== element.scrollTop &&
        element.scrollHeight > element.clientHeight && !atBottom(element))
        return rememberPosition()
      return followEnd(element)
    }
    // The Jump row must not be the only reason the log still overflows.
    const fullHeight = element.clientHeight + (jumpRow.current?.offsetHeight ?? 0)
    if (element.scrollHeight <= fullHeight) return scrollToLatest()
    const position = anchor.current
    // A new scroll can precede its event. Let that event choose the next row.
    if (!position || position.scrollTop !== element.scrollTop) return
    const row = messageById(body, position.id)
    if (!row) {
      anchor.current = visibleMessage(element, body)
      return
    }
    // Use screen coordinates: loading an older page can also remove the bar above the log.
    const shift = row.getBoundingClientRect().top - position.top
    if (Math.abs(shift) <= 0.5) return
    element.scrollTop += shift
    position.scrollTop = element.scrollTop
    if (atBottom(element)) scrollToLatest()
  }

  // Removing Jump clamps scrollTop. Record the new end before the next resize.
  useLayoutEffect(() => {
    const element = viewport.current
    const body = content.current
    if (!element || !body) return
    if (!initialized.current && items.length > 0) {
      initialized.current = true
      if (!initialMessageId || !scrollToMessage(initialMessageId))
        scrollToLatest()
    } else syncPosition(element, body)

    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => syncPosition(element, body))
    observer.observe(body)
    observer.observe(element)
    // Individual rows can resize in opposite directions without changing the total.
    for (const row of body.children) observer.observe(row)
    return () => observer.disconnect()
  }, [items, getKey, initialMessageId, following])

  function rememberPosition(beforePrepend = false) {
    const element = viewport.current
    if (!element) return
    if (follow.current && followedTop.current === element.scrollTop) return
    followedTop.current = null
    const anchored = anchor.current?.scrollTop === element.scrollTop
    if (anchored && !beforePrepend) return
    const remaining =
      element.scrollHeight - element.clientHeight - element.scrollTop
    // Keep Home detached even if the entire scroll range fits in 32px.
    const next = remaining <= 0 ||
      (!anchored && remaining <= 32 && (follow.current || element.scrollTop > 0))
    updateFollowing(next)
    // Home stays at zero until an explicit load chooses a row to preserve.
    anchor.current = next || (!beforePrepend && element.scrollTop === 0)
      ? null
      : visibleMessage(element, content.current)
  }

  useLayoutEffect(() => {
    // Consume focus ownership once, even if removal precedes load completion.
    const trigger = loadFocus.current
    if (!trigger || (canLoad && load.loading)) return
    loadFocus.current = null
    const doc = trigger.ownerDocument
    if (!canLoad && !trigger.isConnected && doc.activeElement === doc.body)
      viewport.current?.focus({ preventScroll: true })
  }, [canLoad, load])

  async function loadOlder(trigger: Element) {
    if (!onLoadOlder || loading) return
    loadFocus.current = trigger.ownerDocument.activeElement === trigger ? trigger : null
    rememberPosition(true)
    setLoad({ loading: true, failed: false })
    try {
      await onLoadOlder()
      setLoad({ loading: false, failed: false })
    } catch {
      setLoad({ loading: false, failed: true })
    }
  }

  return (
    <section
      data-slot="message-scroller"
      className={cn(
        "relative flex min-h-0 min-w-0 flex-col rounded-lg border border-border bg-background",
        className
      )}
      {...props}
    >
      {canLoad && (
        <div className="border-b border-border p-2 text-center">
          <Button
            variant="outline"
            size="sm"
            isPending={loading}
            onPress={(event) => void loadOlder(event.target)}
            onBlur={() => { loadFocus.current = null }}
          >
            {loading && <Spinner aria-hidden />}
            {t("loadOlderMessages")}
          </Button>
          {failed && (
            <p role="alert" className="text-xs text-destructive">
              {t("loadMessagesFailed")}
            </p>
          )}
        </div>
      )}
      {/* Scrollable transcripts need a keyboard focus target. */}
      <div
        ref={viewport}
        data-slot="message-scroller-viewport"
        role="log"
        aria-label={label ?? t("conversation")}
        aria-live={announceNewMessages ? "polite" : "off"}
        aria-relevant="additions text"
        tabIndex={0}
        className={cn(
          "min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 [overflow-anchor:none]",
          viewportClassName
        )}
        onKeyDown={(event) => {
          const element = event.currentTarget
          if (
            event.key !== "Home" ||
            event.defaultPrevented ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey ||
            event.shiftKey ||
            event.target !== element ||
            element.ownerDocument.activeElement !== element ||
            element.scrollHeight <= element.clientHeight
          ) return
          event.preventDefault()
          // Detach before a resize can follow the end during native Home scrolling.
          followedTop.current = null
          updateFollowing(false)
          anchor.current = null
          element.scrollTop = 0
        }}
        onScroll={() => rememberPosition()}
      >
        <div ref={content} className="grid gap-4">
          {items.map((item) => (
            <div key={getKey(item)} data-message-id={getKey(item)}>
              {renderMessage(item)}
            </div>
          ))}
        </div>
      </div>
      {!following && (
        <div
          ref={jumpRow}
          data-slot="message-scroller-jump"
          className="flex shrink-0 justify-end"
        >
          <Button
            size="touch"
            variant="secondary"
            className="max-w-full whitespace-normal [--ui-control-height:44px]"
            onPress={scrollToLatest}
          >
            {t("jumpToLatest")}
          </Button>
        </div>
      )}
    </section>
  )
}
