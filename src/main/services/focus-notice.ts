import { isDndActive } from '@shared/rules'
import { TASK_DND_START, TASK_DND_END } from '@shared/tasks'
import type { FocusSnapshot } from '@shared/focus'

interface NoticeDeps {
  visible: () => boolean
  priorityBusy: () => boolean
  send: (text: string, durationMs: number) => boolean
}
const dnd = { enabled: true, start: TASK_DND_START, end: TASK_DND_END }
export function createFocusNotice(deps: NoticeDeps) {
  let pending: { phaseId: string; expires: number; text: string; tries: number } | null = null
  function change(state: FocusSnapshot, completed: boolean, now: number) {
    if (state.phase === 'finished' && !completed) {
      pending = null
      return
    }
    if (completed && !deps.visible()) {
      pending = null
      return
    }
    if (
      state.phaseId !== pending?.phaseId ||
      (state.phase !== 'awaiting-break' && state.phase !== 'finished')
    )
      pending = null
    if (completed && state.phaseId) {
      pending = {
        phaseId: state.phaseId,
        expires: now + 60000,
        tries: 0,
        text:
          state.phase === 'awaiting-break'
            ? '专注完成，起来活动一下吧。'
            : '休息结束，准备好再开始下一轮吧。',
      }
    }
  }
  function tick(now: number, wall: number) {
    if (!pending) return
    if (now >= pending.expires || !deps.visible() || isDndActive(wall, dnd)) {
      pending = null
      return
    }
    if (deps.priorityBusy()) return
    pending.tries++
    if (deps.send(pending.text, 6000) || pending.tries >= 3) pending = null
  }
  return {
    change,
    tick,
    cancel: () => {
      pending = null
    },
  }
}
