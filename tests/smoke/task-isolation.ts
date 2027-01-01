/** 0.5.0 smoke 专用隔离数据根；调用方仍必须显式把返回值放入 WHALE_050_DATA_ROOT。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const approvedRoot = resolve(__dirname, '../../spike-output/0.5.0-data')
const roots = new Map<string, string>()

export function prepareTaskIsolation(key: string): string {
  const existing = roots.get(key)
  if (existing !== undefined) return existing
  mkdirSync(approvedRoot, { recursive: true })
  const root = mkdtempSync(join(approvedRoot, 'smoke-'))
  writeFileSync(
    join(root, '.whale-pet-0.5-isolated.json'),
    JSON.stringify({
      kind: 'whale-pet-isolated-data',
      schemaVersion: 1,
      tasksVersion: 4,
    }),
    'utf8',
  )
  roots.set(key, root)
  return root
}

process.once('exit', () => {
  for (const root of roots.values()) rmSync(root, { recursive: true, force: true })
})
