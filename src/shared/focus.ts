import { z } from 'zod'

export const durationsSchema = z.strictObject({
  focusMinutes: z.int().min(1).max(180),
  breakMinutes: z.int().min(1).max(60),
})
export const targetSchema = z.strictObject({
  epoch: z.uuid(),
  revision: z.int().nonnegative(),
  sessionId: z.uuid().nullable(),
  phaseId: z.uuid().nullable(),
})
export const configureSchema = targetSchema.extend({ durations: durationsSchema })
export type FocusTarget = z.infer<typeof targetSchema>
export type FocusDurations = z.infer<typeof durationsSchema>
export type FocusAction = 'start' | 'pause' | 'resume' | 'stop' | 'start-break'
export const focusFileSchema = z
  .strictObject({
    version: z.literal(1),
    revision: z.int().nonnegative(),
    sessionId: z.uuid().nullable(),
    phaseId: z.uuid().nullable(),
    phase: z.enum([
      'idle',
      'focusing',
      'paused-focus',
      'awaiting-break',
      'resting',
      'paused-break',
      'finished',
    ]),
    durations: durationsSchema,
    durationMs: z.int().min(60000).max(10800000).multipleOf(60000),
    remainingMs: z.int().min(0),
    savedAt: z.int().nonnegative(),
    interrupted: z.boolean(),
    focusDone: z.boolean(),
    result: z.enum(['none', 'completed', 'stopped']),
  })
  .refine((s) => {
    if (s.remainingMs > s.durationMs) return false
    const idle = s.phase === 'idle'
    if ((s.sessionId === null) !== idle || (s.phaseId === null) !== idle) return false
    if (idle)
      return (
        !s.focusDone &&
        s.result === 'none' &&
        !s.interrupted &&
        s.durationMs === s.durations.focusMinutes * 60000 &&
        s.remainingMs === s.durationMs
      )
    if (s.interrupted && !isPaused(s.phase)) return false
    if (s.phase === 'finished') {
      if (s.focusDone && s.durationMs > 3600000 && s.result === 'stopped') return false
      return s.result === 'completed'
        ? s.focusDone && s.remainingMs === 0
        : s.result === 'stopped' && s.remainingMs > 0
    }
    if (s.phase === 'awaiting-break')
      return s.focusDone && s.result === 'completed' && s.remainingMs === 0
    return (
      s.remainingMs > 0 &&
      s.result === 'none' &&
      s.focusDone === (s.phase === 'resting' || s.phase === 'paused-break') &&
      (!s.focusDone || s.durationMs <= 3600000)
    )
  })
export type FocusFile = z.infer<typeof focusFileSchema>
export type FocusPhase = FocusFile['phase']
export interface FocusSnapshot extends FocusFile {
  epoch: string
  sampleMs: number
  ticking: boolean
  protectedFile: boolean
  quietActive: boolean
  error: string | null
}
export function isRunning(phase: FocusPhase): boolean {
  return phase === 'focusing' || phase === 'resting'
}
export function isPaused(phase: FocusPhase): boolean {
  return phase === 'paused-focus' || phase === 'paused-break'
}
export function targetOf({ epoch, revision, sessionId, phaseId }: FocusSnapshot): FocusTarget {
  return { epoch, revision, sessionId, phaseId }
}
export function newerFocus(previous: FocusSnapshot | null, next: FocusSnapshot): boolean {
  return (
    !previous ||
    (previous.epoch === next.epoch &&
      (next.revision > previous.revision ||
        (next.revision === previous.revision && next.sampleMs >= previous.sampleMs)))
  )
}
