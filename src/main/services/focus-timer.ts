import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { focusFileSchema, isRunning, targetOf } from '@shared/focus'
import type {
  FocusAction,
  FocusDurations,
  FocusFile,
  FocusSnapshot,
  FocusTarget,
} from '@shared/focus'

export interface FocusStorage {
  read(): FocusFile | null
  write(value: FocusFile): void
}
export function createFocusTimer(
  store: FocusStorage,
  notify: (snapshot: FocusSnapshot, completed: boolean) => void,
  clock = () => performance.now(),
) {
  const epoch = randomUUID()
  let state: FocusFile = {
    version: 1,
    revision: 0,
    sessionId: null,
    phaseId: null,
    phase: 'idle',
    durations: { focusMinutes: 25, breakMinutes: 5 },
    durationMs: 1500000,
    remainingMs: 1500000,
    savedAt: 0,
    interrupted: false,
    focusDone: false,
    result: 'none',
  }
  let anchor = clock()
  let error: string | null = null
  let protectedFile = false
  let nextSave = 0
  let failedTransition = false
  let pendingPause: number | null = null
  function snapshot(now = clock()): FocusSnapshot {
    const elapsed = isRunning(state.phase) ? Math.max(0, now - anchor) : 0
    return {
      ...state,
      epoch,
      sampleMs: now,
      protectedFile,
      ticking: isRunning(state.phase) && pendingPause === null,
      quietActive: state.phase === 'focusing' && pendingPause === null,
      remainingMs: pendingPause ?? Math.max(0, Math.ceil(state.remainingMs - elapsed)),
      error,
    }
  }
  function save(change: Partial<FocusFile>, now: number, completed = false): FocusSnapshot {
    // Commands, checkpoints and deadline callbacks share this synchronous commit path.
    // No notification or phase transition can precede the durable replacement.
    const next = focusFileSchema.parse({
      ...state,
      ...change,
      savedAt: Date.now(),
      revision: state.revision + 1,
    })
    try {
      store.write(next)
    } catch {
      error = '保存失败，未提交本次操作。请检查磁盘后重试。'
      failedTransition = completed
      nextSave = now + 5000
      const current = snapshot(now)
      notify(current, false)
      return current
    }
    failedTransition = false
    state = next
    anchor = now
    nextSave = now + 30000
    pendingPause = null
    error = null
    const current = snapshot(now)
    notify(current, completed)
    return current
  }
  function pauseAt(now: number, remainingMs: number, interrupted: boolean) {
    return save(
      {
        phase: state.phase === 'focusing' ? 'paused-focus' : 'paused-break',
        remainingMs,
        interrupted,
      },
      now,
    )
  }
  function tick(force = false) {
    const now = clock()
    const current = snapshot(now)
    if (protectedFile || !isRunning(state.phase)) return current
    if (pendingPause !== null) {
      if (force || now >= nextSave) return pauseAt(now, pendingPause, true)
      return current
    }
    if (current.remainingMs === 0) {
      if (failedTransition && !force && now < nextSave) return current
      return save(
        {
          remainingMs: 0,
          phase: state.phase === 'focusing' ? 'awaiting-break' : 'finished',
          focusDone: true,
          result: 'completed',
        },
        now,
        true,
      )
    }
    if (force || now >= nextSave) return save({ remainingMs: current.remainingMs }, now)
    return current
  }
  function interrupt() {
    if (protectedFile || !isRunning(state.phase)) return
    const now = clock()
    pendingPause = snapshot(now).remainingMs
    if (!pendingPause) {
      pendingPause = null
      tick(true)
    } else pauseAt(now, pendingPause, true)
  }
  function command(op: FocusAction | 'configure', target: FocusTarget, durations?: FocusDurations) {
    const now = clock()
    const current = snapshot(now)
    if (protectedFile) return current
    if (
      Object.entries(targetOf(current)).some(
        ([key, value]) => target[key as keyof FocusTarget] !== value,
      )
    )
      return current
    // Reconcile expiry before handling a button press at the exact deadline.
    if (pendingPause !== null || (isRunning(state.phase) && !current.remainingMs)) return tick(true)
    const phase = state.phase
    const remainingMs = current.remainingMs
    if (op === 'configure' && durations) {
      if (
        durations.focusMinutes === state.durations.focusMinutes &&
        durations.breakMinutes === state.durations.breakMinutes &&
        !error
      )
        return current
      // Editing the defaults never changes the active phase duration.
      return save(
        {
          durations,
          ...(phase === 'idle'
            ? {
                durationMs: durations.focusMinutes * 60000,
                remainingMs: durations.focusMinutes * 60000,
              }
            : { remainingMs }),
        },
        now,
      )
    }
    if (
      op === 'start' &&
      (phase === 'idle' || phase === 'finished' || phase === 'awaiting-break')
    ) {
      const durationMs = state.durations.focusMinutes * 60000
      return save(
        {
          sessionId: randomUUID(),
          phaseId: randomUUID(),
          phase: 'focusing',
          durationMs,
          remainingMs: durationMs,
          interrupted: false,
          focusDone: false,
          result: 'none',
        },
        now,
      )
    }
    if (op === 'start-break' && phase === 'awaiting-break') {
      const durationMs = state.durations.breakMinutes * 60000
      return save(
        {
          phaseId: randomUUID(),
          phase: 'resting',
          durationMs,
          remainingMs: durationMs,
          result: 'none',
        },
        now,
      )
    }
    if (op === 'pause' && isRunning(phase)) return pauseAt(now, remainingMs, false)
    if (op === 'resume' && (phase === 'paused-focus' || phase === 'paused-break')) {
      return save(
        { phase: phase === 'paused-focus' ? 'focusing' : 'resting', interrupted: false },
        now,
      )
    }
    if (op === 'stop' && phase !== 'idle' && phase !== 'finished') {
      return save(
        {
          phase: 'finished',
          remainingMs,
          interrupted: false,
          result: phase === 'awaiting-break' ? 'completed' : 'stopped',
        },
        now,
      )
    }
    return current
  }
  try {
    const restored = store.read()
    if (restored) {
      state = focusFileSchema.parse(restored)
      if (isRunning(state.phase)) {
        pendingPause = state.remainingMs
        pauseAt(clock(), state.remainingMs, true)
      }
    }
  } catch {
    protectedFile = true
    error = '专注记录损坏或无法读取。原文件已保留，请检查文件后重启。'
  }
  return {
    snapshot,
    tick,
    command,
    interrupt,
    needsTick: () => isRunning(state.phase) && !protectedFile,
  }
}
export type FocusTimer = ReturnType<typeof createFocusTimer>
