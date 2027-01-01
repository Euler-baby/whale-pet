import { describe, expect, it } from 'vitest'

import { IPC_VERSION, isIpcVersionCompatible } from '../../src/shared/ipc-version'

describe('IPC runtime handshake', () => {
  it('accepts only the exact bundled contract version', () => {
    expect(isIpcVersionCompatible(IPC_VERSION)).toBe(true)
    expect(isIpcVersionCompatible('3.2.0')).toBe(false)
    expect(isIpcVersionCompatible('3.1.0')).toBe(false)
    expect(isIpcVersionCompatible('3.0.1')).toBe(false)
    expect(isIpcVersionCompatible('3.0.0')).toBe(false)
    expect(isIpcVersionCompatible('2.2.0')).toBe(false)
    expect(isIpcVersionCompatible('invalid')).toBe(false)
  })
})
