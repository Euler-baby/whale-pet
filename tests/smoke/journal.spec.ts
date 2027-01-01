/** 0.5.0 B5 日历日志：月历、单日投影、只读查询与事件分页。 */
import type { ElectronApplication, Page } from '@playwright/test'
import { mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import type { PetApi } from '../../src/shared/ipc'
import { dayKeyOf } from '../../src/shared/rules'
import { expect, test } from './fixtures'
import { prepareTaskIsolation } from './task-isolation'

async function openTasks(petApp: ElectronApplication, petPage: Page): Promise<Page> {
  const opened = petApp.waitForEvent('window')
  await petPage.evaluate(() => (globalThis as unknown as { pet: PetApi }).pet.openTasks())
  const page = await opened
  await expect(page.getByRole('heading', { level: 1, name: '任务清单' })).toBeVisible()
  return page
}

test('B5 日志月历：计划/实际完成分开、事件快照可读且查询不写盘', async ({ petApp, petPage }) => {
  const page = await openTasks(petApp, petPage)
  const profile = await petApp.evaluate(({ app }) => app.getPath('userData'))
  const taskFile = join(prepareTaskIsolation(profile), 'tasks.json')

  await page.evaluate(async () => {
    const api = (globalThis as unknown as { pet: PetApi }).pet
    const planned = await api.createTask({
      title: '日志计划任务',
      category: 'study',
      clientRequestId: crypto.randomUUID(),
      addToToday: true,
    })
    const unplanned = await api.createTask({
      title: '未列计划完成',
      category: 'life',
      clientRequestId: crypto.randomUUID(),
      addToToday: false,
    })
    await api.toggleTask({ id: planned.id, done: true })
    await api.toggleTask({ id: unplanned.id, done: true })
  })
  const before = await readFile(taskFile, 'utf8')

  await page.getByRole('tab', { name: '日志', exact: true }).click()
  await expect(page.getByRole('tab', { name: '日志', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  )
  const todayKey = dayKeyOf(Date.now())
  await expect(
    page.getByRole('button', {
      name: `${todayKey}，计划 1，完成 2，事件 5`,
    }),
  ).toBeVisible()
  await expect(page.getByRole('heading', { name: '当日计划 · 1' })).toBeVisible()
  await expect(page.getByRole('heading', { name: '当日实际完成 · 2' })).toBeVisible()
  await expect(page.getByText('日志计划任务').first()).toBeVisible()
  await expect(page.getByText('计划内完成')).toBeVisible()
  await expect(page.getByText('未列计划完成', { exact: true }).first()).toBeVisible()
  await expect(page.getByText('未列计划完成', { exact: true }).last()).toBeVisible()
  await expect(page.getByText('可能包含未列入当日计划的任务，不作为完成率。')).toBeVisible()
  await expect(page.locator('.journal-event')).toHaveCount(5)

  if (process.env['WHALE_CAPTURE_B5'] === '1') {
    const captureRoot = resolve(__dirname, '../../docs/validation/0.5.0-b5')
    await mkdir(captureRoot, { recursive: true })
    await page.locator('.journal').screenshot({ path: join(captureRoot, 'journal-calendar.png') })
  }

  await petApp.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((entry) =>
      entry.webContents.getURL().includes('tasks.html'),
    )
    if (win === undefined) throw new Error('任务窗不存在')
    win.setSize(720, 480)
  })
  await expect
    .poll(() =>
      page.evaluate(() => {
        const pageDocument = (
          globalThis as unknown as {
            document: { documentElement: { scrollWidth: number; clientWidth: number } }
          }
        ).document
        return pageDocument.documentElement.scrollWidth <= pageDocument.documentElement.clientWidth
      }),
    )
    .toBe(true)

  const after = await readFile(taskFile, 'utf8')
  expect(after).toBe(before)

  await page.getByRole('button', { name: '下个月' }).click()
  await expect(page.getByText('当日无记录')).toBeVisible()
  await page.getByRole('button', { name: '回到今天' }).click()
  await expect(page.getByRole('heading', { name: '当日计划 · 1' })).toBeVisible()
})

test('B5 单日事件超过 50 条时显式分页加载', async ({ petApp, petPage }) => {
  const page = await openTasks(petApp, petPage)
  await page.evaluate(async () => {
    const api = (globalThis as unknown as { pet: PetApi }).pet
    const task = await api.createTask({
      title: '分页事件任务',
      category: 'sport',
      clientRequestId: crypto.randomUUID(),
      addToToday: false,
    })
    for (let index = 0; index < 26; index += 1) {
      await api.setTaskToday({ id: task.id, selected: true })
      await api.setTaskToday({ id: task.id, selected: false })
    }
  })

  await page.getByRole('tab', { name: '日志', exact: true }).click()
  await expect(page.locator('.journal-event')).toHaveCount(50)
  await page.getByRole('button', { name: '加载更多事件' }).click()
  await expect(page.locator('.journal-event')).toHaveCount(53)
  await expect(page.getByRole('button', { name: '加载更多事件' })).toHaveCount(0)
})
