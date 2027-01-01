/** 0.5.0 B6 不可恢复归档：资格、确认、日志语义、项目与 HUD 联动。 */
import type { ElectronApplication, Page } from '@playwright/test'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import type { PetApi } from '../../src/shared/ipc'
import { expect, test } from './fixtures'

async function openTasks(petApp: ElectronApplication, petPage: Page): Promise<Page> {
  const opened = petApp.waitForEvent('window')
  await petPage.evaluate(() => (globalThis as unknown as { pet: PetApi }).pet.openTasks())
  const page = await opened
  await expect(page.getByRole('heading', { level: 1, name: '任务清单' })).toBeVisible()
  return page
}

async function seedTasks(page: Page): Promise<{
  doneId: string
  overdueId: string
  futureId: string
  deferredId: string
}> {
  return page.evaluate(async () => {
    const api = (globalThis as unknown as { pet: PetApi }).pet
    const create = async (title: string, dueAt: number | null) =>
      api.createTask({
        title,
        category: 'study',
        dueAt,
        clientRequestId: crypto.randomUUID(),
        addToToday: false,
      })
    const done = await create('B6 已完成归档', null)
    await api.toggleTask({ id: done.id, done: true })
    const overdue = await create('B6 逾期未完成', Date.now() - 60_000)
    const future = await create('B6 尚未到期', Date.now() + 86_400_000)
    const deferred = await create('B6 搁置逾期', Date.now() - 60_000)
    await api.setTaskArchived({ id: deferred.id, archived: true })
    return {
      doneId: done.id,
      overdueId: overdue.id,
      futureId: future.id,
      deferredId: deferred.id,
    }
  })
}

function row(page: Page, title: string) {
  return page.locator('.task-item').filter({ hasText: title })
}

async function acceptLogConfirmation(
  page: Page,
  buttonName: string,
  expectedMessage: string,
): Promise<void> {
  const message = new Promise<string>((resolveMessage) => {
    page.once('dialog', async (opened) => {
      resolveMessage(opened.message())
      await opened.accept()
    })
  })
  await page.getByRole('button', { name: buttonName }).click()
  expect(await message).toBe(expectedMessage)
}

test('B6 仅已完成/逾期显示归档；确认后终态消失且日志保留真实语义', async ({ petApp, petPage }) => {
  const page = await openTasks(petApp, petPage)
  const seeded = await seedTasks(page)
  await page.getByRole('tablist', { name: '任务范围' }).getByRole('tab', { name: '全部' }).click()

  await expect(
    row(page, 'B6 已完成归档').getByRole('button', {
      name: '归档任务「B6 已完成归档」到只读日志',
    }),
  ).toBeVisible()
  await expect(
    row(page, 'B6 逾期未完成').getByRole('button', {
      name: '归档任务「B6 逾期未完成」到只读日志',
    }),
  ).toBeVisible()
  await expect(row(page, 'B6 尚未到期').getByRole('button', { name: /归档任务/ })).toHaveCount(0)

  await acceptLogConfirmation(
    page,
    '归档任务「B6 已完成归档」到只读日志',
    '将任务「B6 已完成归档」移入只读日志？\n移入只读日志，不再显示或提醒，当前版本不支持恢复。',
  )
  await expect(row(page, 'B6 已完成归档')).toHaveCount(0)
  await acceptLogConfirmation(
    page,
    '归档任务「B6 逾期未完成」到只读日志',
    '将逾期未完成任务「B6 逾期未完成」移入只读日志？\n移入只读日志，不再显示或提醒，当前版本不支持恢复。',
  )
  await expect(row(page, 'B6 逾期未完成')).toHaveCount(0)

  const invalidError = await page.evaluate(async (taskId) => {
    try {
      await (globalThis as unknown as { pet: PetApi }).pet.logTask(taskId)
      return ''
    } catch (error: unknown) {
      return String(error)
    }
  }, seeded.futureId)
  expect(invalidError).toContain('TASK_LOG_INELIGIBLE')

  await page.getByRole('button', { name: /打开搁置任务清单/ }).click()
  const deferred = row(page, 'B6 搁置逾期')
  await expect(deferred).toBeVisible()
  await expect(deferred.getByRole('button', { name: /归档任务/ })).toHaveCount(0)
  expect(seeded.deferredId).not.toBe(seeded.doneId)

  await page.getByRole('tab', { name: '日志', exact: true }).click()
  await expect(
    page
      .locator('.journal-event')
      .filter({ hasText: 'B6 已完成归档' })
      .filter({ has: page.locator('.journal-event__kind', { hasText: '已完成归档' }) }),
  ).toHaveCount(1)
  await expect(
    page
      .locator('.journal-event')
      .filter({ hasText: 'B6 逾期未完成' })
      .filter({ has: page.locator('.journal-event__kind', { hasText: '逾期未完成归档' }) }),
  ).toHaveCount(1)
  await expect(page.getByRole('heading', { name: '当日实际完成 · 1' })).toBeVisible()

  if (process.env['WHALE_CAPTURE_B6'] === '1') {
    const captureRoot = resolve(__dirname, '../../docs/validation/0.5.0-b6')
    await mkdir(captureRoot, { recursive: true })
    await page.locator('.journal').screenshot({ path: join(captureRoot, 'task-log.png') })
  }
})

test('B6 项目任务归档后可删原项目，日志仍显示项目名快照', async ({ petApp, petPage }) => {
  const page = await openTasks(petApp, petPage)
  await page.evaluate(async () => {
    const api = (globalThis as unknown as { pet: PetApi }).pet
    const project = await api.createProject({ name: 'B6 可删除项目' })
    await api.createTask({
      title: 'B6 项目逾期任务',
      projectId: project.id,
      dueAt: Date.now() - 60_000,
      clientRequestId: crypto.randomUUID(),
      addToToday: false,
    })
  })
  await page.getByRole('tablist', { name: '任务范围' }).getByRole('tab', { name: '全部' }).click()
  await page.getByRole('group', { name: '任务分类' }).getByRole('button', { name: '项目' }).click()
  await expect(row(page, 'B6 项目逾期任务')).toBeVisible()

  await acceptLogConfirmation(
    page,
    '归档任务「B6 项目逾期任务」到只读日志',
    '将逾期未完成任务「B6 项目逾期任务」移入只读日志？\n移入只读日志，不再显示或提醒，当前版本不支持恢复。',
  )
  await expect(row(page, 'B6 项目逾期任务')).toHaveCount(0)
  const deleteProject = page.getByRole('button', { name: '删除项目「B6 可删除项目」' })
  await expect(deleteProject).toBeEnabled()
  page.once('dialog', async (opened) => opened.accept())
  await deleteProject.click()
  await expect(page.getByText('B6 可删除项目', { exact: true })).toHaveCount(0)

  await page.getByRole('tab', { name: '日志', exact: true }).click()
  const event = page
    .locator('.journal-event')
    .filter({ hasText: 'B6 项目逾期任务' })
    .filter({ has: page.locator('.journal-event__kind', { hasText: '逾期未完成归档' }) })
  await expect(event).toContainText('项目：B6 可删除项目')
})

test('B6 归档紧急任务后立即撤出 HUD 且不再进入活动统计', async ({ petApp, petPage }) => {
  const page = await openTasks(petApp, petPage)
  await page.evaluate(async () => {
    await (globalThis as unknown as { pet: PetApi }).pet.createTask({
      title: 'B6 HUD 归档',
      category: 'study',
      importance: 'urgent',
      dueAt: Date.now() - 60_000,
      clientRequestId: crypto.randomUUID(),
      addToToday: false,
    })
  })
  await expect(petPage.getByRole('region', { name: '紧急任务 HUD' })).toBeVisible()
  await page.getByRole('tablist', { name: '任务范围' }).getByRole('tab', { name: '全部' }).click()
  await acceptLogConfirmation(
    page,
    '归档任务「B6 HUD 归档」到只读日志',
    '将逾期未完成任务「B6 HUD 归档」移入只读日志？\n移入只读日志，不再显示或提醒，当前版本不支持恢复。',
  )
  await expect(petPage.getByRole('region', { name: '紧急任务 HUD' })).toHaveCount(0)
  const state = await petPage.evaluate(async () => {
    const api = (globalThis as unknown as { pet: PetApi }).pet
    const [bootstrap, stats, tasks] = await Promise.all([
      api.bootstrap(),
      api.getTaskStats(),
      api.listTasks({ scope: 'all', view: 'active', category: null }),
    ])
    return { urgent: bootstrap.urgentTasks, stats, tasks: tasks.tasks }
  })
  expect(state.urgent).toEqual({ tasks: [], total: 0, queued: 0 })
  expect(state.stats).toMatchObject({ totalTodo: 0, overdue: 0 })
  expect(state.tasks).toEqual([])
})
