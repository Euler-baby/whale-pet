import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { focusFileSchema } from '@shared/focus'
import type { FocusStorage } from './focus-timer'

export const FOCUS_FILE = 'focus.json'
export function createFocusStore(root: string): FocusStorage {
  const file = join(root, FOCUS_FILE)
  function present() {
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat) return false
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 16384)
      throw Error('专注文件不安全')
    return true
  }
  return {
    read: () => (present() ? focusFileSchema.parse(JSON.parse(readFileSync(file, 'utf8'))) : null),
    write(value) {
      present()
      const temp = file + '.' + randomUUID() + '.tmp'
      const data = JSON.stringify(focusFileSchema.parse(value)) + '\n'
      // Only the newly generated sibling may be removed after a failed replacement.
      try {
        writeFileSync(temp, data, { flag: 'wx', flush: true })
        renameSync(temp, file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          try {
            unlinkSync(temp)
          } catch {
            /* Disk errors can also prevent cleanup. */
          }
        }
        throw error
      }
    },
  }
}
