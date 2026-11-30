import process from 'node:process'
import os from 'node:os'
import { existsSync } from 'node:fs'

const platform = process.platform
let memoizedArch: string | undefined
let memoizedLibc: 'glibc' | 'musl' | undefined
let libcProbed = false

export function getOs(): string {
  return platform
}

export function getArch(): string {
  memoizedArch ??= os.arch()
  return memoizedArch
}

export function getLibc(): 'glibc' | 'musl' | undefined {
  if (!libcProbed) {
    libcProbed = true
    if (platform === 'linux') {
      memoizedLibc = [
        '/lib/ld-musl-x86_64.so.1',
        '/lib/ld-musl-aarch64.so.1',
        '/usr/lib/ld-musl-x86_64.so.1',
        '/usr/lib/ld-musl-aarch64.so.1',
      ].some(existsSync)
        ? 'musl'
        : 'glibc'
    }
  }
  return memoizedLibc
}

export function getTarget(): string {
  return `${getOs()}-${getArch()}${getLibc() === 'musl' ? '-musl' : ''}`
}

export function isWin32(): boolean {
  return platform === 'win32'
}

export function isDarwin(): boolean {
  return platform === 'darwin'
}

export function isPosix(): boolean {
  return platform !== 'win32'
}
