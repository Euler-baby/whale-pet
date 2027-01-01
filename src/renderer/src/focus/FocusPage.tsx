import { useEffect, useRef, useState } from 'react'
import { isPaused, isRunning, newerFocus, targetOf } from '@shared/focus'
import type { FocusAction, FocusSnapshot, FocusDurations, FocusTarget } from '@shared/focus'
import './focus.css'

export interface FocusClient {
  getFocus(): Promise<FocusSnapshot>
  startFocus(target: FocusTarget): Promise<FocusSnapshot>
  pauseFocus(target: FocusTarget): Promise<FocusSnapshot>
  resumeFocus(target: FocusTarget): Promise<FocusSnapshot>
  stopFocus(target: FocusTarget): Promise<FocusSnapshot>
  startBreak(target: FocusTarget): Promise<FocusSnapshot>
  updateFocusDurations(input: FocusTarget & { durations: FocusDurations }): Promise<FocusSnapshot>
  subscribe(callback: (value: FocusSnapshot) => void): () => void
}
const labels = {
  idle: '准备专注',
  focusing: '正在专注',
  'paused-focus': '专注已暂停',
  'awaiting-break': '本轮专注已完成',
  resting: '正在休息',
  'paused-break': '休息已暂停',
  finished: '本轮已结束',
}
function formatTime(ms: number) {
  const seconds = Math.ceil(ms / 1000)
  return (
    String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0')
  )
}
function durationsText(s: FocusSnapshot) {
  return '专注 ' + s.durations.focusMinutes + ' 分钟 · 休息 ' + s.durations.breakMinutes + ' 分钟'
}
interface Receipt {
  value: FocusSnapshot
  at: number
}
export default function FocusPage({ client }: { client: FocusClient }) {
  const [receipt, setReceipt] = useState<Receipt | null>(null)
  const [now, setNow] = useState(() => performance.now())
  const [pending, setPending] = useState(false)
  const [saved, setSaved] = useState(false)
  const [problem, setProblem] = useState('')
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [draft, setDraft] = useState<{ focusMinutes: string; breakMinutes: string } | null>(null)
  const current = useRef<Receipt | null>(null)
  const live = useRef(false)
  function accept(value: FocusSnapshot) {
    if (!live.current) return
    if (!newerFocus(current.current?.value ?? null, value)) return
    const at = performance.now()
    current.current = { value, at }
    setReceipt(current.current)
    setNow(at)
    setProblem('')
  }
  useEffect(() => {
    live.current = true
    let active = true
    let generation = 0
    async function sync() {
      if (document.hidden) return
      const seq = ++generation
      try {
        const value = await client.getFocus()
        if (!active || seq !== generation) return
        if (current.current && current.current.value.epoch !== value.epoch) current.current = null
        accept(value)
      } catch {
        if (active && seq === generation) setProblem('状态待同步，请重试。')
      }
    }
    const unsubscribe = client.subscribe((value) => {
      if (current.current && current.current.value.epoch !== value.epoch) {
        void sync()
        return
      }
      accept(value)
    })
    void sync()
    window.addEventListener('focus', sync)
    window.addEventListener('pageshow', sync)
    document.addEventListener('visibilitychange', sync)
    return () => {
      active = false
      live.current = false
      unsubscribe()
      window.removeEventListener('focus', sync)
      window.removeEventListener('pageshow', sync)
      document.removeEventListener('visibilitychange', sync)
    }
  }, [client])
  const state = receipt?.value
  const running = state && isRunning(state.phase)
  const ticking = state?.ticking
  useEffect(() => {
    if (!ticking) return
    let timer: number | undefined
    function refresh() {
      window.clearInterval(timer)
      if (!document.hidden) {
        setNow(performance.now())
        timer = window.setInterval(() => setNow(performance.now()), 250)
      }
    }
    refresh()
    document.addEventListener('visibilitychange', refresh)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [ticking])
  async function submit(op: FocusAction | 'configure' | 'sync') {
    if (pending) return
    setPending(true)
    setConfirmId(null)
    setSaved(false)
    try {
      if (!state || op === 'sync') {
        accept(await client.getFocus())
        return
      }
      const target = targetOf(state)
      const actions = {
        start: client.startFocus,
        pause: client.pauseFocus,
        resume: client.resumeFocus,
        stop: client.stopFocus,
        'start-break': client.startBreak,
      }
      if (op === 'configure' && draft) {
        const durations = {
          focusMinutes: Number(draft.focusMinutes),
          breakMinutes: Number(draft.breakMinutes),
        }
        const next = await client.updateFocusDurations({ ...target, durations })
        accept(next)
        if (
          !next.error &&
          next.durations.focusMinutes === durations.focusMinutes &&
          next.durations.breakMinutes === durations.breakMinutes
        ) {
          setDraft(null)
          setSaved(true)
        } else if (!next.error) setProblem('阶段已更新，请重新保存时长。')
      } else if (op !== 'configure') accept(await actions[op](target))
    } catch {
      setProblem('操作未确认，请重新同步。')
    } finally {
      setPending(false)
    }
  }
  if (!state || !receipt)
    return (
      <div className="focus-page">
        {problem || '正在同步专注记录…'}
        {problem && (
          <button className="btn" disabled={pending} onClick={() => void submit('sync')}>
            重试
          </button>
        )}
      </div>
    )
  const { phase, durations } = state
  const remaining = state.ticking
    ? Math.max(0, state.remainingMs - Math.max(0, now - receipt.at))
    : state.remainingMs
  const paused = isPaused(phase)
  const active = running || paused
  const confirming = confirmId !== null && confirmId === state.phaseId && active
  const editing = draft ?? {
    focusMinutes: String(durations.focusMinutes),
    breakMinutes: String(durations.breakMinutes),
  }
  const title =
    phase === 'finished'
      ? state.result === 'completed'
        ? '本轮已完成'
        : state.focusDone
          ? '专注已完成，休息提前结束'
          : '专注已提前结束'
      : labels[phase]
  const helper = state.interrupted
    ? '上次计时已中断，已按最近保存点暂停。'
    : phase === 'awaiting-break'
      ? '休息一下，或直接开始下一轮。'
      : phase === 'focusing'
        ? '桌宠已安静陪伴，任务提醒照常。'
        : phase === 'resting'
          ? '休息结束后由你开始下一轮。'
          : paused
            ? '暂停期间不计时。'
            : durationsText(state)
  function button(op: FocusAction, label: string, primary = true) {
    return (
      <button
        type="button"
        className={primary ? 'btn btn--primary' : 'btn'}
        disabled={pending || state?.protectedFile}
        onClick={() => void submit(op)}
      >
        {label}
      </button>
    )
  }
  return (
    <section className="focus-page" aria-label="专注计时">
      <div
        className="focus-main"
        onKeyDown={(event) => {
          if (event.key === 'Escape') setConfirmId(null)
        }}
      >
        <h2 aria-live="polite">{title}</h2>
        <div role="timer" className="focus-clock">
          {formatTime(phase === 'finished' ? durations.focusMinutes * 60000 : remaining)}
        </div>
        <p>{phase === 'finished' ? '下一轮 · ' + durationsText(state) : helper}</p>
        {(problem || state.error) && (
          <div role="alert">
            {problem || state.error}{' '}
            <button className="btn" onClick={() => void submit('sync')}>
              重新同步
            </button>
          </div>
        )}
        <div className="focus-actions">
          {confirming ? (
            <>
              <span>确定提前结束本阶段？</span>
              <button className="btn" onClick={() => setConfirmId(null)}>
                取消
              </button>
              {button('stop', '确认结束', false)}
            </>
          ) : (
            <>
              {phase === 'idle' && button('start', '开始专注')}
              {phase === 'finished' && button('start', '开始下一轮')}
              {running && button('pause', '暂停')}
              {paused && button('resume', '继续')}
              {active && (
                <button
                  type="button"
                  disabled={pending}
                  className="btn"
                  onClick={() => setConfirmId(state.phaseId)}
                >
                  提前结束
                </button>
              )}
              {phase === 'awaiting-break' && (
                <>
                  {button('start-break', '开始休息')}
                  {button('start', '开始下一轮', false)}
                  {button('stop', '结束', false)}
                </>
              )}
            </>
          )}
        </div>
      </div>
      <form
        className="focus-config"
        onSubmit={(e) => {
          e.preventDefault()
          void submit('configure')
        }}
      >
        {(
          [
            ['focusMinutes', '专注', 180],
            ['breakMinutes', '休息', 60],
          ] as const
        ).map(([key, label, limit]) => (
          <label key={key}>
            {label}{' '}
            <input
              aria-label={label + '分钟'}
              type="number"
              min={1}
              max={limit}
              step={1}
              required
              value={editing[key]}
              disabled={pending || state.protectedFile}
              onChange={(e) => {
                setSaved(false)
                setDraft({ ...editing, [key]: e.target.value })
              }}
            />{' '}
            分钟
          </label>
        ))}
        <button className="btn" disabled={pending || !draft || state.protectedFile}>
          保存时长
        </button>
        <span role="status">
          {saved ? '已保存' : ''}
          {active ? (saved ? '，下个阶段生效' : '下个阶段生效') : ''}
        </span>
      </form>
    </section>
  )
}
