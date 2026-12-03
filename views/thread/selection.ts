/// <reference lib="dom" />

// The selection comment popover: select text in a page's content, write a
// note, and it goes into the thread anchored by the selection and up to 60
// characters on each side. Its markup is in page.ts.

import { focusWhenRendered, type Conversation } from "./conversation.ts"

function showToast(msg: string) {
  const toast = document.getElementById("toast")!
  toast.textContent = msg
  toast.style.opacity = "1"
  setTimeout(() => (toast.style.opacity = "0"), 1500)
}

type Captured = {
  selection: string
  /** The selection as the browser would copy it, with its line breaks */
  copied: string
  prefix: string
  suffix: string
  embed?: string
  rect: DOMRect
  range: Range
}

/** Wire up the page's popover (page.ts) for selections inside `content`;
 * returns what hides it, for the conversation to call when it opens */
export function setUpSelectionComments(
  content: HTMLElement,
  conversation: Conversation,
): () => void {
  const popover = document.getElementById("popover")!
  const commentText = document.getElementById("comment-text") as HTMLTextAreaElement
  // Selection + up to 60 chars of context on each side, for anchoring the
  // comment to the markdown source on the agent side.
  function captureSelection(): Captured | null {
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null
    const range = sel.getRangeAt(0).cloneRange()
    // Triple-clicking the last block selects past it, into whatever follows
    // the content (doc's editor toggle), so keep the part inside
    if (content.contains(range.startContainer) && !content.contains(range.endContainer)) {
      range.setEnd(content, content.childNodes.length)
    }
    if (!content.contains(range.commonAncestorContainer)) return null
    const before = range.cloneRange()
    before.setStart(content, 0)
    before.setEnd(range.startContainer, range.startOffset)
    const after = range.cloneRange()
    after.setEnd(content, content.childNodes.length)
    after.setStart(range.endContainer, range.endOffset)
    // Embedded content (doc's .gh-embed) has no counterpart in the
    // source; a selection inside one also carries the URL that produced it.
    const anchorEl =
      range.commonAncestorContainer instanceof Element
        ? range.commonAncestorContainer
        : range.commonAncestorContainer.parentElement
    const embed = anchorEl?.closest<HTMLElement>(".gh-embed")?.dataset.src
    return {
      selection: range.toString(),
      copied: sel.toString(),
      embed,
      prefix: before.toString().slice(-60),
      suffix: after.toString().slice(0, 60),
      rect: range.getBoundingClientRect(),
      range: range.cloneRange(),
    }
  }

  let captured: Captured | null = null
  let selectionSending = false
  let interactingWithPopover = false
  let selectionTimer: ReturnType<typeof setTimeout> | undefined
  let lastPointerType = window.matchMedia?.("(pointer: coarse)").matches ? "touch" : "mouse"

  // Whether a selection change leaves the popover alone: a comment is on its
  // way, or the user is in the popover
  const busy = () =>
    selectionSending || interactingWithPopover || popover.contains(document.activeElement)

  // Keep the captured selection visible while the popover has focus, which
  // clears the native one
  function highlight() {
    if (captured) CSS.highlights.set("pending-comment", new Highlight(captured.range))
  }

  function hidePopover() {
    clearTimeout(selectionTimer)
    popover.style.display = "none"
    commentText.value = ""
    captured = null
    CSS.highlights.delete("pending-comment")
    conversation.suspendToasts(false)
  }

  // The popover goes under the selection. A mouse selection's has the comment
  // box focused. A touch selection's takes focus only when tapped, since
  // focusing it would end the selection, and sits lower, leaving room for
  // the system's Copy menu when that's under the selection too.
  function showPopover(cap: Captured, { touch }: { touch: boolean }) {
    captured = cap
    popover.style.display = "flex"
    conversation.suspendToasts(true)
    // Shift left when the selection is too close to the viewport's right edge.
    const maxLeft = document.documentElement.clientWidth - popover.offsetWidth - 8
    const left = Math.max(8, Math.min(cap.rect.left, maxLeft))
    popover.style.left = window.scrollX + left + "px"
    popover.style.top = window.scrollY + cap.rect.bottom + (touch ? 56 : 8) + "px"
    if (touch) return
    highlight()
    focusWhenRendered(commentText)
  }

  // Focusing the comment box clears the browser's native Selection, though the
  // CSS Highlight remains visible. So ⌘C in the box, with nothing selected
  // there, copies the captured text.
  commentText.addEventListener("copy", (e) => {
    if (!captured || commentText.selectionStart !== commentText.selectionEnd) return
    e.clipboardData?.setData("text/plain", captured.copied)
    e.preventDefault()
  })

  // And a right-click restores the captured range, so the native context
  // menu recognizes selected text and offers actions such as Copy.
  content.addEventListener("contextmenu", (e) => {
    if (!captured || !(e.target instanceof Node) || !content.contains(e.target)) return
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(captured.range.cloneRange())
  })

  // Track pointer type so desktop drags still wait for mouseup while touch
  // selections use selectionchange without stealing focus from handles.
  document.addEventListener(
    "pointerdown",
    (e) => {
      lastPointerType = e.pointerType
      // A right-click or Control-click opens the context menu, which needs
      // the captured selection
      if (e.button !== 0 || e.ctrlKey) return
      if (
        !popover.contains(e.target as Node) &&
        !conversation.element.contains(e.target as Node) &&
        popover.contains(document.activeElement)
      ) {
        hidePopover()
      }
    },
    true,
  )

  // On touch, tapping into the popover clears the native selection; keep the
  // captured range and paint the highlight so selectionchange doesn't dismiss it.
  popover.addEventListener("pointerdown", () => {
    interactingWithPopover = true
    highlight()
  })
  const finishPopoverPointer = () => {
    interactingWithPopover = false
  }
  window.addEventListener("pointerup", finishPopoverPointer)
  window.addEventListener("pointercancel", finishPopoverPointer)
  popover.addEventListener("focusin", highlight)

  // A touch selection: the popover waits until the finger is up and the
  // selection has stopped changing, and goes away while it's being changed.
  // Dragging a selection handle tells the page a touch started and never
  // that it ended, so a selection that has been still for a second counts
  // as let go.
  let touching = false
  const settle = (ms: number, letGo = false) => {
    clearTimeout(selectionTimer)
    selectionTimer = setTimeout(() => {
      if (busy()) return
      if (touching && !letGo) return settle(600, true)
      touching = false
      const cap = captureSelection()
      if (cap) showPopover(cap, { touch: true })
      else if (captured) hidePopover()
    }, ms)
  }
  document.addEventListener("touchstart", () => (touching = true), { passive: true })
  for (const type of ["touchend", "touchcancel"])
    document.addEventListener(type, (e) => {
      touching = (e as TouchEvent).touches.length > 0
      if (!touching && lastPointerType !== "mouse" && !busy()) settle(150)
    })
  document.addEventListener("selectionchange", () => {
    if (lastPointerType === "mouse" || busy()) return
    if (captured) hidePopover()
    settle(400)
  })

  document.addEventListener("mouseup", (e) => {
    // A right-click's mouseup fires after the context menu opens. Moving focus
    // to the comment box then clears the selection before Copy can use it.
    if (e.button !== 0) return
    if (popover.contains(e.target as Node)) return
    if (conversation.element.contains(e.target as Node)) return
    if (selectionSending) return
    const cap = captureSelection()
    if (!cap) {
      hidePopover()
      return
    }
    showPopover(cap, { touch: false })
  })

  async function submit(kind: "comment" | "dellm") {
    if (!captured || selectionSending) return
    const text = commentText.value.trim() || undefined
    if (kind === "comment" && !text) return
    const { selection, prefix, suffix, embed } = captured
    selectionSending = true
    try {
      const result = await conversation.send({
        kind,
        text,
        args: { selection, prefix, suffix, ...(embed ? { embed } : {}) },
      })
      hidePopover()
      window.getSelection()?.removeAllRanges()
      showToast(
        result.batched
          ? "Added to batch"
          : result.agentConnected
            ? "Comment sent"
            : "Comment saved · no agent connected",
      )
    } catch (error) {
      showToast(
        error instanceof Error ? error.message : "Could not send comment. Try again.",
      )
    } finally {
      selectionSending = false
    }
  }
  document.getElementById("send")!.addEventListener("click", () => submit("comment"))
  document.getElementById("dellm")!.addEventListener("click", () => submit("dellm"))
  commentText.addEventListener("keydown", (e) => {
    // Enter sends and Shift+Enter is a new line, as in the conversation.
    // Not while an IME is composing, where Enter picks the candidate.
    if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.isComposing) {
      // With ⌘, unhandled, macOS beeps at the chord
      e.preventDefault()
      void submit("comment")
    }
    if (e.key === "Escape") hidePopover()
  })
  return hidePopover
}
