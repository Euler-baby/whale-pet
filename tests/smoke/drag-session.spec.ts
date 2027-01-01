/**
 * 0.4.3 A1 拖拽会话冒烟：契约 + 安全拒绝（不伪造物理 release）
 *
 * 重要：本文件只用真实 Electron + preload API，**不发送合成 pointer 事件冒充物理拖拽**，
 * 也不尝试让无物理按下的 dragBegin 被接受。物理按下→松开、丢失 pointerup + 旧心跳、
 * 会话期 move-by 拒绝等必须由宿主真机步骤验证（docs/qa-checklist §12；证据见 docs/48）。
 *
 * 这里验证：
 * - 2.2.0 契约下 PetApi 暴露 dragBegin/Update/Heartbeat/End；
 * - 无物理按下（Playwright 合成鼠标不算 OS 物理按键）时 dragBegin 必须 fail closed：
 *   accepted=false、sessionId=null、reason 属于物理/helper 失败码；
 * - 未建立会话时 update/heartbeat/end 幂等安全，不崩溃、不移动窗口；
 * - 非法入参由 IPC zod 拒绝（空 gesture/多余字段）；
 * - 旧 move-by 在无会话时保持可用（回归）；会话存活期间的拒绝留给宿主物理步骤。
 *
 * 本机 DSH 沙箱内 Electron 无法启动（spawn EPERM），由宿主执行 `pnpm smoke`。
 */
import type { ElectronApplication } from '@playwright/test'

import type { PetApi } from '../../src/shared/ipc'
import { expect, test } from './fixtures'

type WindowBounds = { x: number; y: number; width: number; height: number }

function petBounds(petApp: ElectronApplication): Promise<WindowBounds> {
  return petApp.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((entry) =>
      entry.webContents.getURL().includes('index.html'),
    )
    if (win === undefined) throw new Error('宠物窗口不存在')
    return win.getBounds()
  })
}

test('① 2.2.0 拖拽契约：无物理按下时 dragBegin fail closed，未建会话的 update/heartbeat/end 安全', async ({
  petApp,
  petPage,
}) => {
  await expect(petPage.locator('.pet-sprite')).toBeVisible()
  const before = await petBounds(petApp)

  const result = await petPage.evaluate(async () => {
    const pet = (globalThis as unknown as { pet: PetApi }).pet
    const begin = await pet.dragBegin({ clientGestureId: 'smoke-no-physical' })
    const update = await pet.dragUpdate({
      sessionId: '999',
      clientGestureId: 'smoke-no-physical',
      moveSeq: 1,
      buttons: 1,
    })
    const heartbeat = await pet.dragHeartbeat({
      sessionId: '999',
      clientGestureId: 'smoke-no-physical',
      heartbeatSeq: 1,
      buttons: 1,
    })
    const end = await pet.dragEnd({
      clientGestureId: 'smoke-no-physical',
      reason: 'release',
    })
    // end 可先于 begin 到达：应记 tombstone；重复 end 幂等
    const endAgain = await pet.dragEnd({
      clientGestureId: 'smoke-no-physical',
      reason: 'release',
    })
    return { begin, update, heartbeat, end, endAgain }
  })

  // Playwright 的合成 mouse.down 不是 Windows 物理按键；begin 必须 fail closed。
  expect(result.begin.accepted).toBe(false)
  expect(result.begin.sessionId).toBeNull()
  expect(result.begin.phase).toBe('ended')
  expect([
    'physical-released',
    'physical-unknown',
    'physical-stale',
    'helper-unavailable',
  ]).toContain(result.begin.reason)
  // 无会话的 update/heartbeat 只返回安全拒绝，不产生移动
  expect(result.update.accepted).toBe(false)
  expect(result.update.phase).toBe('ended')
  expect(result.heartbeat.accepted).toBe(false)
  expect(result.heartbeat.phase).toBe('ended')
  expect(result.end.ended).toBe(false)
  expect(result.endAgain.alreadyEnded).toBe(true)

  const after = await petBounds(petApp)
  expect(after).toEqual(before)
  await expect(petPage.locator('.pet-sprite')).toBeVisible()
})

test('② 拖拽入参由 IPC zod 校验：空 gesture / 多余字段被拒绝，不创建会话', async ({
  petApp,
  petPage,
}) => {
  const invalid = await petPage.evaluate(async () => {
    const pet = (globalThis as unknown as { pet: Record<string, unknown> }).pet
    const dragBegin = pet['dragBegin'] as (input: unknown) => Promise<unknown>
    const attempts = [
      async () => dragBegin({ clientGestureId: '' }),
      async () => dragBegin({ clientGestureId: 'smoke-extra', extra: true }),
      async () => dragBegin({}),
    ]
    const outcomes: boolean[] = []
    for (const attempt of attempts) {
      try {
        await attempt()
        outcomes.push(false)
      } catch {
        outcomes.push(true)
      }
    }
    return outcomes
  })
  expect(invalid).toEqual([true, true, true])

  // 非法请求不应留下会话：合法 begin 仍按无物理按下 fail closed（而不是 accepted）
  const begin = await petPage.evaluate(() =>
    (globalThis as unknown as { pet: PetApi }).pet.dragBegin({
      clientGestureId: 'smoke-after-invalid',
    }),
  )
  expect(begin.accepted).toBe(false)
  expect(begin.sessionId).toBeNull()
  await expect(petPage.locator('.pet-sprite')).toBeVisible()
  await expect(petApp.windows().length).toBeGreaterThan(0)
})

test('③ 旧 move-by 在无拖拽会话时保持可用（会话期拒绝留给宿主物理步骤）', async ({
  petApp,
  petPage,
}) => {
  const before = await petBounds(petApp)
  // 向左移动 10 DIP：默认位置在右下，远离左上/右边界
  await petPage.evaluate(() => (globalThis as unknown as { pet: PetApi }).pet.moveBy(-10, 0))
  await expect.poll(async () => (await petBounds(petApp)).x).toBeLessThanOrEqual(before.x - 8)
  // 无会话时 begin 失败（无物理按下）不得把 move-by 锁死
  const begin = await petPage.evaluate(() =>
    (globalThis as unknown as { pet: PetApi }).pet.dragBegin({ clientGestureId: 'smoke-legacy' }),
  )
  expect(begin.accepted).toBe(false)
  const afterBegin = await petBounds(petApp)
  await petPage.evaluate(() => (globalThis as unknown as { pet: PetApi }).pet.moveBy(-10, 0))
  await expect.poll(async () => (await petBounds(petApp)).x).toBeLessThanOrEqual(afterBegin.x - 8)
  // 复位，避免影响同 fixture 后续用例
  await petPage.evaluate(() => (globalThis as unknown as { pet: PetApi }).pet.resetPosition())
  await expect(petPage.locator('.pet-sprite')).toBeVisible()
})
