import type { PetApi } from '../../src/shared/ipc'
import { expect, test } from './fixtures'

const captureDir =
  process.env['WHALE_CAPTURE_ACTIONS_DIR'] ?? 'docs/validation/tasks-20261023-0331-timing'

test('长按摸头与普通点击分开，命中盒尺寸保持静止', async ({ petPage }) => {
  const sprite = petPage.locator('.pet-sprite')
  const bounds = await sprite.boundingBox()
  expect(bounds?.width).toBe(240)
  expect(bounds?.height).toBe(240)
  await sprite.click()
  await expect(sprite).not.toBeFocused()
  await expect(sprite).toHaveAttribute('data-action', '')
  const point = await sprite.boundingBox()
  if (!point) throw new Error('精灵未显示')
  await petPage.mouse.move(point.x + 120, point.y + 120)
  await petPage.mouse.down()
  await expect(sprite).toHaveAttribute('data-action', 'pat')
  // A3 ControlledPetSprite 的命中按钮仍固定 240×240；动画绘制只在内部画布/视觉层
  expect(await sprite.boundingBox()).toEqual({ x: point.x, y: point.y, width: 240, height: 240 })
  if (process.env['WHALE_CAPTURE_ACTIONS'] === '1') {
    await petPage.waitForTimeout(440)
    await petPage.screenshot({ path: `${captureDir}/pat.png` })
  }
  await petPage.mouse.up()
  await expect(sprite).toHaveAttribute('data-action', '', { timeout: 4000 })
  expect((await sprite.boundingBox())?.width).toBe(240)
  expect((await sprite.boundingBox())?.height).toBe(240)
})

test('完成任务播放庆祝，新增紧急任务只播放一次担心', async ({ petPage }) => {
  const sprite = petPage.locator('.pet-sprite')
  await petPage.evaluate(async () => {
    await (globalThis as unknown as { pet: PetApi }).pet.setVisible(true)
  })
  const id = await petPage.evaluate(async () => {
    const pet = (globalThis as unknown as { pet: PetApi }).pet
    return (
      await pet.createTask({
        title: '动作完成回归',
        clientRequestId: crypto.randomUUID(),
        addToToday: false,
      })
    ).id
  })
  // Main emits before the IPC reply; capture both events and DOM while the call is active.
  const eventTypes = await petPage.evaluate(async (taskId) => {
    const pet = (globalThis as unknown as { pet: PetApi }).pet
    const events: string[] = []
    const stop = pet.onEvent((event) => events.push(event.type))
    const task = await pet.toggleTask({ id: taskId })
    await new Promise((resolve) => setTimeout(resolve, 200))
    stop()
    return { events, status: task.status }
  }, id)
  expect(eventTypes).toMatchObject({ status: 'done' })
  expect(eventTypes.events).toContain('pet-action')
  await expect(sprite).toHaveAttribute('data-action', 'celebrate')
  if (process.env['WHALE_CAPTURE_ACTIONS'] === '1') {
    await petPage.waitForTimeout(300)
    await petPage.screenshot({ path: `${captureDir}/celebrate.png` })
  }
  await expect(sprite).toHaveAttribute('data-action', '', { timeout: 4000 })
  await Promise.all([
    expect(sprite).toHaveAttribute('data-action', 'concern'),
    petPage.evaluate(async () => {
      await (globalThis as unknown as { pet: PetApi }).pet.createTask({
        title: '动作紧急回归',
        importance: 'urgent',
        clientRequestId: crypto.randomUUID(),
        addToToday: false,
      })
    }),
  ])
  await expect(sprite).toHaveAttribute('data-action', '', { timeout: 4000 })
  await petPage.waitForTimeout(1200)
  await expect(sprite).toHaveAttribute('data-action', '')
})

test('减少动态效果使用静态帧，HUD 仍可点击', async ({ petPage }) => {
  await petPage.emulateMedia({ reducedMotion: 'reduce' })
  const sprite = petPage.locator('.pet-sprite')
  await expect(sprite).toHaveAttribute('data-static', 'true')
  const id = await petPage.evaluate(async () => {
    const pet = (globalThis as unknown as { pet: PetApi }).pet
    return (
      await pet.createTask({
        title: '静态动作紧急',
        importance: 'urgent',
        clientRequestId: crypto.randomUUID(),
        addToToday: false,
      })
    ).id
  })
  await expect(sprite).toHaveAttribute('data-action', 'concern')
  if (process.env['WHALE_CAPTURE_ACTIONS'] === '1')
    await petPage.screenshot({ path: `${captureDir}/concern.png` })
  // A3 用 Canvas 绘制静态帧（不再有 `<img class="pet-sprite__image">`）
  await expect(petPage.locator('.controlled-pet__canvas')).toBeVisible()
  if (process.env['WHALE_CAPTURE_ACTIONS'] === '1')
    await petPage.screenshot({ path: `${captureDir}/reduced-motion.png` })
  await expect(petPage.getByRole('region', { name: '紧急任务 HUD' })).toBeVisible()
  await petPage.evaluate(async (taskId) => {
    await (globalThis as unknown as { pet: PetApi }).pet.toggleTask({ id: taskId })
  }, id)
})
