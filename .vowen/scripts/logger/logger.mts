import { Console } from 'node:console'
import process from 'node:process'

type ConsoleOptions = NonNullable<ConstructorParameters<typeof Console>[0]>

export const LOG_SYMBOLS = {
  fail: '✖',
  info: 'ⓘ',
  progress: '∴',
  skip: '↻',
  step: '→',
  success: '✔',
  warn: '⚠',
} as const

export type LoggerOptions = Omit<ConsoleOptions, 'stdout' | 'stderr'> & {
  stdout?: NodeJS.WritableStream
  stderr?: NodeJS.WritableStream
}

export class Logger {
  static LOG_SYMBOLS = LOG_SYMBOLS

  readonly stdout: NodeJS.WritableStream
  readonly stderr: NodeJS.WritableStream
  private calls = 0
  private readonly console: Console
  private readonly stdoutStream: NodeJS.WritableStream
  private readonly stderrStream: NodeJS.WritableStream

  constructor(options: LoggerOptions = {}) {
    this.stdoutStream = options.stdout ?? process.stdout
    this.stderrStream = options.stderr ?? process.stderr
    this.console = new Console({
      ...options,
      stdout: this.stdoutStream,
      stderr: this.stderrStream,
    })
    this.stdout = this.stdoutStream
    this.stderr = this.stderrStream
  }

  get logCallCount(): number {
    return this.calls
  }

  log(...args: unknown[]): this {
    this.calls++
    this.console.log(...args)
    return this
  }
  error(...args: unknown[]): this {
    this.calls++
    this.console.error(...args)
    return this
  }
  warn(...args: unknown[]): this {
    this.calls++
    this.console.warn(
      `${LOG_SYMBOLS.warn} ${String(args.shift() ?? '')}`,
      ...args,
    )
    return this
  }
  info(...args: unknown[]): this {
    this.calls++
    this.console.error(
      `${LOG_SYMBOLS.info} ${String(args.shift() ?? '')}`,
      ...args,
    )
    return this
  }
  success(...args: unknown[]): this {
    this.calls++
    this.console.error(
      `${LOG_SYMBOLS.success} ${String(args.shift() ?? '')}`,
      ...args,
    )
    return this
  }
  done(...args: unknown[]): this {
    return this.success(...args)
  }
  fail(...args: unknown[]): this {
    this.calls++
    this.console.error(
      `${LOG_SYMBOLS.fail} ${String(args.shift() ?? '')}`,
      ...args,
    )
    return this
  }
  skip(...args: unknown[]): this {
    this.calls++
    this.console.error(
      `${LOG_SYMBOLS.skip} ${String(args.shift() ?? '')}`,
      ...args,
    )
    return this
  }
  step(...args: unknown[]): this {
    this.calls++
    this.console.log(
      `${LOG_SYMBOLS.step} ${String(args.shift() ?? '')}`,
      ...args,
    )
    return this
  }
  substep(message: string, ...args: unknown[]): this {
    return this.log(`  ${message}`, ...args)
  }
  group(...args: unknown[]): this {
    this.console.group(...args)
    return this
  }
  groupCollapsed(...args: unknown[]): this {
    this.console.groupCollapsed(...args)
    return this
  }
  groupEnd(): this {
    this.console.groupEnd()
    return this
  }
  dir(...args: unknown[]): this {
    this.console.dir(...args)
    return this
  }
  dirxml(...args: unknown[]): this {
    this.console.dirxml(...args)
    return this
  }
  table(...args: unknown[]): this {
    this.console.table(...args)
    return this
  }
  trace(...args: unknown[]): this {
    this.console.trace(...args)
    return this
  }
  assert(...args: unknown[]): this {
    this.console.assert(...args)
    return this
  }
  count(...args: unknown[]): this {
    this.console.count(...args)
    return this
  }
  countReset(...args: unknown[]): this {
    this.console.countReset(...args)
    return this
  }
  time(...args: unknown[]): this {
    this.console.time(...args)
    return this
  }
  timeLog(...args: unknown[]): this {
    this.console.timeLog(...args)
    return this
  }
  timeEnd(...args: unknown[]): this {
    this.console.timeEnd(...args)
    return this
  }
  clearLine(
    stream: 'stderr' | 'stdout' | NodeJS.WritableStream = 'stderr',
  ): this {
    const target =
      typeof stream === 'string'
        ? stream === 'stderr'
          ? this.stderrStream
          : this.stdoutStream
        : stream
    const cursorStream = target as NodeJS.WritableStream & {
      isTTY?: boolean
      cursorTo?: (column: number) => void
      clearLine?: (direction: number) => void
    }
    if (cursorStream.isTTY) {
      if (!cursorStream.cursorTo || !cursorStream.clearLine) {
        throw new TypeError(
          'TTY stream must support cursorTo() and clearLine()',
        )
      }
      cursorStream.cursorTo(0)
      cursorStream.clearLine(0)
    } else {
      cursorStream.write('\r\x1b[K')
    }
    return this
  }
  progress(text: string, stream: 'stderr' | 'stdout' = 'stderr'): this {
    const target = stream === 'stderr' ? this.stderrStream : this.stdoutStream
    this.clearLine(target)
    target.write(`${LOG_SYMBOLS.progress} ${text}`)
    return this
  }
  clearVisible(): this {
    this.console.clear()
    return this
  }
  write(text: string): this {
    this.calls++
    this.stdoutStream.write(text)
    return this
  }
}

export type NodeLogger = Logger
