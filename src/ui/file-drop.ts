import { useCallback, useEffect, useRef, useState } from 'react'
import type { DragEvent } from 'react'

export function useFileDrop(enabled: boolean, receive: (files: File[]) => void) {
  const [dragging, setDragging] = useState(false)
  const depth = useRef(0)
  const timer = useRef<number>(undefined)

  const reset = useCallback(() => {
    window.clearTimeout(timer.current)
    depth.current = 0
    setDragging(false)
  }, [])

  useEffect(() => {
    if (!enabled) return reset()
    window.addEventListener('dragend', reset)
    window.addEventListener('blur', reset)
    return () => {
      window.clearTimeout(timer.current)
      window.removeEventListener('dragend', reset)
      window.removeEventListener('blur', reset)
    }
  }, [enabled, reset])

  function keepAlive() {
    // Cancelling in Explorer may stop dragover events without a final dragleave.
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(reset, 750)
    setDragging(true)
  }

  function onDragEnter(event: DragEvent) {
    if (!enabled || !event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    depth.current++
    keepAlive()
  }

  function onDragOver(event: DragEvent) {
    event.preventDefault()
    if (!event.dataTransfer.types.includes('Files')) return
    event.dataTransfer.dropEffect = enabled ? 'copy' : 'none'
    if (enabled) keepAlive()
  }

  function onDragLeave(event: DragEvent) {
    const next = event.relatedTarget
    depth.current = Math.max(0, depth.current - 1)
    if (!depth.current || (next instanceof Node && !event.currentTarget.contains(next))) reset()
  }

  function onDrop(event: DragEvent) {
    event.preventDefault()
    reset()
    const files = Array.from(event.dataTransfer.files)
    if (enabled && files.length) receive(files)
  }

  return { dragging, dropHandlers: { onDragEnter, onDragOver, onDragLeave, onDrop } }
}
