import { useEffect, useRef, useState } from 'react'

interface UndoItem {
  id: string
  title: string
  expiresAt: number
}

interface Props {
  notice: string | null
  error: string | null
  deleted: UndoItem[]
  busy: boolean
  onUndo: (id: string) => void
  onDismissError: () => void
  showUndo?: boolean
}

export default function TaskFeedback({
  notice,
  error,
  deleted,
  busy,
  onUndo,
  onDismissError,
  showUndo = true,
}: Props) {
  const [open, setOpen] = useState<'error' | 'undo' | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement | null>(null)
  const visible = open === 'error' ? error !== null : open === 'undo' && deleted.length > 1

  useEffect(() => {
    if (!visible) {
      setOpen(null)
      return
    }
    const onPointer = (event: PointerEvent): void => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(null)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopImmediatePropagation()
      setOpen(null)
      trigger.current?.focus()
    }
    document.addEventListener('pointerdown', onPointer)
    window.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', onPointer)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [visible])

  const toggle = (kind: 'error' | 'undo', button: HTMLButtonElement): void => {
    trigger.current = button
    setOpen((previous) => (previous === kind ? null : kind))
  }

  return (
    <div className="tasks__feedback" ref={root}>
      <div className="tasks__notice-slot" role="status">
        {error !== null ? (
          <div role="alert" className="tasks__error-slot">
            <button
              type="button"
              className="tasks__notice tasks__notice--error"
              title={error}
              aria-expanded={open === 'error' && visible}
              onClick={(event) => toggle('error', event.currentTarget)}
            >
              {error}
            </button>
          </div>
        ) : notice !== null ? (
          <span className="tasks__notice" title={notice}>
            {notice}
          </span>
        ) : null}
      </div>
      {showUndo ? (
        <button
          type="button"
          className="btn tasks__undo-trigger"
          disabled={deleted.length === 0 || busy}
          aria-label={
            deleted.length === 1
              ? `撤销删除「${deleted[0]?.title ?? ''}」`
              : `撤销删除（${deleted.length} 项）`
          }
          aria-expanded={deleted.length > 1 ? open === 'undo' && visible : undefined}
          onClick={(event) => {
            if (deleted.length === 1 && deleted[0]) onUndo(deleted[0].id)
            else toggle('undo', event.currentTarget)
          }}
        >
          撤销{deleted.length > 1 ? ` ${Math.min(deleted.length, 99)}` : ''}
        </button>
      ) : null}
      {visible && open === 'error' && error !== null ? (
        <div className="tasks__feedback-popover" role="region" aria-label="错误详情">
          <p>{error}</p>
          <button
            type="button"
            className="btn"
            onClick={() => {
              setOpen(null)
              onDismissError()
            }}
          >
            关闭提示
          </button>
        </div>
      ) : null}
      {visible && open === 'undo' ? (
        <div className="tasks__feedback-popover" role="region" aria-label="最近删除">
          {deleted.map((item) => (
            <div key={item.id} className="tasks__undo-row">
              <span>
                已删除「{item.title}」 ·{' '}
                {Math.max(0, Math.ceil((item.expiresAt - Date.now()) / 1000))} 秒
              </span>
              <button
                type="button"
                className="btn"
                disabled={busy}
                aria-label={`撤销删除「${item.title}」`}
                onClick={() => onUndo(item.id)}
              >
                撤销
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}
