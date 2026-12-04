import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react'
import { X } from 'lucide-react'

// The image node's NodeView: the <img> plus a bottom-right handle you drag to resize. Resizing is
// previewed live via local state (no editor transactions), then committed once on release — so the
// undo history gets a single clean step rather than one entry per pixel.
// Clicking the image opens it in a preview that fills the note pane; Esc or a click closes it.
export function ResizableImageView({ editor, node, getPos, updateAttributes, selected }: NodeViewProps) {
  const imgRef = useRef<HTMLImageElement>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  const [dragWidth, setDragWidth] = useState<number | null>(null)
  // Where the open preview is drawn — the note pane — or null while it's closed.
  const [previewHost, setPreviewHost] = useState<HTMLElement | null>(null)

  const startResize = (e: React.PointerEvent) => {
    e.preventDefault()
    e.stopPropagation() // don't let ProseMirror start a node drag/selection from the handle
    const img = imgRef.current
    if (!img) return

    const startX = e.clientX
    const startW = img.offsetWidth
    // Don't let an image grow wider than the writing column.
    const maxW = (img.closest('.prose-editor') as HTMLElement | null)?.clientWidth ?? Infinity
    let latest = startW

    const onMove = (m: PointerEvent) => {
      latest = Math.round(Math.min(maxW, Math.max(48, startW + (m.clientX - startX))))
      setDragWidth(latest)
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      // A click on the handle that never moved isn't a resize — committing there would push an
      // undo step and mark the note unsaved for a change the reader can't see.
      if (latest !== startW) updateAttributes({ width: latest }) // single committing transaction
      setDragWidth(null)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  // A drag that moves the image never ends in a click, so this only runs for a plain click.
  const openPreview = () => {
    // Drawn into the note pane rather than inside the note itself, so ProseMirror never sees its
    // clicks or keys.
    setPreviewHost((imgRef.current?.closest('.main') as HTMLElement | null) ?? document.body)
  }

  const nodeSize = node.nodeSize
  const closePreview = useCallback(() => {
    setPreviewHost(null)
    // Back to the note with the caret just after the image — not with the image selected, where
    // the next key typed would replace it.
    const pos = getPos()
    if (typeof pos === 'number') editor.chain().focus().setTextSelection(pos + nodeSize).run()
    else editor.commands.focus()
  }, [editor, getPos, nodeSize])

  useEffect(() => {
    if (!previewHost) return
    previewRef.current?.focus()
    // Capture phase + stopPropagation so the app's global Escape (which toggles the sidebar)
    // doesn't also fire. Tab is swallowed so focus can't wander off behind the preview.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        closePreview()
      } else if (e.key === 'Tab') {
        e.preventDefault()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [previewHost, closePreview])

  const width = dragWidth ?? node.attrs.width ?? null

  return (
    <NodeViewWrapper
      as="span"
      className={`img-wrap ${selected ? 'is-selected' : ''} ${dragWidth != null ? 'is-resizing' : ''}`}
      style={width ? { width: `${width}px` } : undefined}
    >
      {/* data-drag-handle + draggable lets you drag the image to move it within the note; the resize
          handle below stops propagation so dragging *it* resizes instead of moving. */}
      <img
        ref={imgRef}
        src={node.attrs.src}
        alt={node.attrs.alt ?? ''}
        title={node.attrs.title ?? undefined}
        data-drag-handle
        draggable
        onClick={openPreview}
      />
      <span className="img-resize-handle" onPointerDown={startResize} aria-hidden />
      {previewHost &&
        createPortal(
          <div
            ref={previewRef}
            className="img-preview"
            role="dialog"
            aria-modal="true"
            aria-label="Image preview"
            tabIndex={-1}
            onClick={closePreview}
          >
            <img className="img-preview-img" src={node.attrs.src} alt={node.attrs.alt ?? ''} draggable={false} />
            <button type="button" className="icon-btn img-preview-close" title="Close (Esc)" aria-label="Close preview">
              <X size={18} />
            </button>
          </div>,
          previewHost,
        )}
    </NodeViewWrapper>
  )
}
