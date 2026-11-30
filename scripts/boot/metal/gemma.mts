import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, lstatSync } from 'node:fs'
import {
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { availableParallelism, tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import {
  context as defaultContext,
  identity,
  mappedBytes,
  modelBase,
  modelBytes,
  modelDigest,
  maxContext,
  ramSize,
  stageGuest,
  tokenBase,
  vocab,
} from './stage.mts'
const execute = promisify(execFile)
const source = fileURLToPath(new URL('.', import.meta.url))
const highRamBytes = ramSize - modelBase - mappedBytes
const [mode, directory, input, count = '1', option, ...extra] =
  process.argv.slice(2)
if (
  !directory ||
  !['fetch', 'prepare', 'run'].includes(mode ?? '') ||
  (mode === 'fetch' ? input !== undefined : !input)
) {
  throw new Error(
    'gemma.mts fetch NEW_DIRECTORY | prepare NEW_DIRECTORY PINNED.gguf | run DIRECTORY TOKEN_IDS|--tokens-stdin [OUTPUT_COUNT [--ignore-eos]]',
  )
}
const dir = resolve(directory)
async function pullGuest(output: string) {
  const [image, kernel, model, tokenizer] = (
    await readFile(join(source, 'guest.pin'), 'utf8')
  )
    .trim()
    .split(/\s+/)
  if (
    !/^ghcr\.io\/[\w./-]+@sha256:[a-f0-9]{64}$/.test(image) ||
    !/^[a-f0-9]{64}$/.test(kernel) ||
    !/^[a-f0-9]{64}$/.test(tokenizer) ||
    model !== modelDigest
  ) {
    throw new Error('Invalid guest pin or incompatible Gemma model')
  }
  const artifacts = [
    ['/gemma.elf', 'gemma.elf', kernel],
    ['/usr/local/bin/aiah-metal-tokenizer', 'aiah-metal-tokenizer', tokenizer],
  ] as const
  const guestCacheDir = process.env.AIAH_METAL_GUEST_CACHE_DIR
  if (guestCacheDir) {
    try {
      const verified = await Promise.all(
        artifacts.map(async ([, name, expected]) => {
          const cachedPath = join(guestCacheDir, name)
          const actual = createHash('sha256')
            .update(await readFile(cachedPath))
            .digest('hex')
          return actual === expected ? cachedPath : null
        }),
      )
      if (verified.every(Boolean)) {
        await Promise.all(
          artifacts.map(async ([, name], i) => {
            await copyFile(verified[i]!, join(output, name))
          }),
        )
        return
      }
    } catch {
      // Cache miss or incomplete cache entry — fall back to GHCR pull.
    }
  }
  if (process.env.AIAH_GHCR_TOKEN && process.env.GITHUB_ACTOR) {
    await new Promise<void>((resolveLogin, rejectLogin) => {
      const login = spawn(
        'docker',
        [
          'login',
          'ghcr.io',
          '-u',
          process.env.GITHUB_ACTOR!,
          '--password-stdin',
        ],
        { stdio: ['pipe', 'ignore', 'inherit'] },
      )
      login.on('error', rejectLogin)
      login.on('exit', code =>
        code === 0
          ? resolveLogin()
          : rejectLogin(
              new Error(`docker login failed with exit code ${code}`),
            ),
      )
      login.stdin.end(process.env.AIAH_GHCR_TOKEN + '\n')
    })
  }
  const { stdout } = await execute('docker', [
    'create',
    '--platform',
    'linux/amd64',
    image,
    '/gemma.elf',
  ])
  const container = stdout.trim()
  try {
    await Promise.all(
      artifacts.map(async ([imagePath, name, expected]) => {
        const path = join(output, name)
        await execute('docker', ['cp', container + ':' + imagePath, path])
        const actual = createHash('sha256')
          .update(await readFile(path))
          .digest('hex')
        if (actual !== expected) {
          throw new Error(name + ' differs from guest.pin')
        }
      }),
    )
    if (guestCacheDir) {
      await mkdir(guestCacheDir, { recursive: true })
      await Promise.all(
        artifacts.map(async ([, name]) => {
          await copyFile(join(output, name), join(guestCacheDir, name))
        }),
      )
    }
  } finally {
    await execute('docker', ['rm', container])
  }
}
const descriptor = join(dir, modelDigest + '.json')
if (mode === 'fetch' || mode === 'prepare') {
  await stageGuest(dir, input, pullGuest)
} else {
  const configured = process.env.AIAH_CONTEXT
  const context = configured === undefined ? defaultContext : Number(configured)
  if (!Number.isInteger(context) || context < 1 || context > maxContext) {
    throw new Error(`AIAH_CONTEXT must be an integer from 1 to ${maxContext}`)
  }
  const requestedVcpus = Number(process.env.AIAH_METAL_VCPUS ?? 4)
  if (
    !Number.isInteger(requestedVcpus) ||
    requestedVcpus < 1 ||
    requestedVcpus > 4
  ) {
    throw new Error('AIAH_METAL_VCPUS must be an integer from 1 to 4')
  }
  const highRamPath = process.env.AIAH_METAL_HIGH_RAM_FILE
  const reuseTokens = Number(process.env.AIAH_METAL_REUSE_TOKENS ?? 0)
  const saveTokens = Number(process.env.AIAH_METAL_SAVE_TOKENS ?? 0)
  if (
    !Number.isInteger(reuseTokens) ||
    !Number.isInteger(saveTokens) ||
    reuseTokens < 0 ||
    saveTokens < 0 ||
    reuseTokens % 128 !== 0 ||
    saveTokens % 128 !== 0 ||
    reuseTokens > context ||
    saveTokens > context ||
    reuseTokens > saveTokens
  ) {
    throw new Error(
      'Metal cache checkpoints must be ordered multiples of 128 within AIAH_CONTEXT',
    )
  }
  if ((reuseTokens || saveTokens) && highRamPath === undefined) {
    throw new Error('Metal cache checkpoints require AIAH_METAL_HIGH_RAM_FILE')
  }
  if (highRamPath !== undefined) {
    const stat = lstatSync(highRamPath, { bigint: true })
    if (
      !stat.isFile() ||
      stat.size !== BigInt(highRamBytes) ||
      (stat.mode & 0o777n) !== 0o600n ||
      stat.blocks * 512n >= BigInt(highRamBytes) ||
      highRamPath.includes(',')
    ) {
      throw new Error(
        'AIAH_METAL_HIGH_RAM_FILE must be a private sparse high-RAM backing file',
      )
    }
    accessSync(highRamPath, constants.R_OK | constants.W_OK)
  }
  const configuredSamplerPath = process.env.AIAH_METAL_SAMPLER_FILE
  const samplerPath =
    configuredSamplerPath === undefined
      ? undefined
      : resolve(configuredSamplerPath)
  if (samplerPath !== undefined) {
    const stat = lstatSync(samplerPath, { bigint: true })
    if (
      !stat.isFile() ||
      stat.size !== BigInt(modelBase) ||
      (stat.mode & 0o777n) !== 0o600n ||
      stat.blocks * 512n >= BigInt(modelBase) ||
      samplerPath.includes(',')
    ) {
      throw new Error(
        'AIAH_METAL_SAMPLER_FILE must be a private sparse 64 MiB regular file',
      )
    }
    accessSync(samplerPath, constants.R_OK | constants.W_OK)
  }
  let tokenLine = input!
  if (input === '--tokens-stdin') {
    tokenLine = ''
    for await (const chunk of process.stdin) {
      tokenLine += chunk.toString()
      if (tokenLine.length > context * 8) {
        throw new Error('Token input exceeds the context limit')
      }
    }
  }
  const tokensText = tokenLine.trim()
  const tokens = tokensText.split(',')
  if (
    extra.length ||
    (option !== undefined && option !== '--ignore-eos') ||
    !tokensText ||
    !tokens.every(t => /^\d{1,6}$/.test(t) && Number(t) < vocab) ||
    !/^\d{1,6}$/.test(count) ||
    Number(count) < 1 ||
    tokens.length + Number(count) - 1 > context ||
    tokens.length > context
  ) {
    throw new Error(
      `Expected comma-separated vocabulary token IDs and up to ${context} total input and decoding positions`,
    )
  }
  let kvm = false
  if (process.platform === 'linux' && process.arch === 'x64') {
    try {
      accessSync('/dev/kvm', constants.R_OK | constants.W_OK)
      kvm = true
    } catch {
      /* Software emulation is available for local conformance tests. */
    }
  }
  if (process.env.AIAH_REQUIRE_KVM === 'true' && !kvm) {
    throw new Error('KVM is required for this run')
  }
  const configuredKvmBin = process.env.AIAH_METAL_KVM_BIN
  let kvmBin: string | undefined
  if (configuredKvmBin) {
    try {
      accessSync(configuredKvmBin, constants.X_OK)
      kvmBin = configuredKvmBin
    } catch {
      /* Fall back to QEMU when the native KVM binary is unavailable. */
    }
  }
  const vcpus = kvm ? Math.min(requestedVcpus, availableParallelism(), 4) : 1
  const saved = JSON.parse(await readFile(descriptor, 'utf8'))
  const file = await open(saved.modelPath, 'r')
  const tokenDir = await mkdtemp(join(tmpdir(), 'aiah-metal-'))
  try {
    if (identity(await file.stat({ bigint: true })) !== saved.identity) {
      throw new Error('The prepared model changed. Prepare the guest again.')
    }
    const tokensFile = join(tokenDir, 'tokens.bin')
    await writeFile(tokensFile, Buffer.from(tokensText + '\0'), {
      mode: 0o600,
    })
    const cmdline =
      'tokens= count=' +
      count +
      ' ignore_eos=' +
      Number(option === '--ignore-eos') +
      ' context=' +
      context +
      ' sampler=' +
      Number(samplerPath !== undefined) +
      ' vcpus=' +
      vcpus +
      ' reuse=' +
      reuseTokens +
      ' save=' +
      saveTokens
    const useNativeKvm =
      kvm && kvmBin !== undefined && process.env.AIAH_METAL_VMM !== 'qemu'
    const vm = spawn(
      useNativeKvm ? kvmBin : 'qemu-system-x86_64',
      useNativeKvm
        ? [
            '--kernel',
            'gemma.elf',
            '--tokens',
            tokensFile,
            '--token-base',
            String(tokenBase),
            '--model-fd',
            '3',
            '--model-base',
            String(modelBase),
            '--mapped-bytes',
            String(mappedBytes),
            ...(modelBytes === mappedBytes ? [] : ['--tail', 'tail.bin']),
            '--ram-size',
            String(ramSize),
            ...(samplerPath === undefined
              ? []
              : ['--sampler-file', samplerPath]),
            ...(highRamPath === undefined
              ? []
              : ['--high-ram-file', highRamPath]),
            '--vcpus',
            String(vcpus),
            '--cmdline',
            cmdline,
          ]
        : [
            '-nodefaults',
            '-machine',
            'pc,max-ram-below-4g=3G,accel=' + (kvm ? 'kvm' : 'tcg'),
            '-cpu',
            kvm ? 'host' : 'max',
            '-smp',
            String(vcpus),
            '-m',
            `${ramSize / 1024 ** 2}M`,
            '-object',
            samplerPath === undefined
              ? 'memory-backend-ram,id=low,size=' + modelBase
              : `memory-backend-file,id=low,size=${modelBase},mem-path=${samplerPath},share=on`,
            '-object',
            'memory-backend-file,id=weights,size=' +
              mappedBytes +
              ',mem-path=/dev/fd/3,readonly=on,rom=off,share=off' +
              (kvm ? ',align=2097152' : ''),
            '-object',
            highRamPath === undefined
              ? 'memory-backend-ram,id=high,size=' + highRamBytes
              : `memory-backend-file,id=high,size=${highRamBytes},mem-path=${highRamPath},share=on` +
                (kvm ? ',align=2097152' : ''),
            '-numa',
            `node,nodeid=0,memdev=low,cpus=0-${vcpus - 1}`,
            '-numa',
            'node,nodeid=1,memdev=weights',
            '-numa',
            'node,nodeid=2,memdev=high',
            ...(modelBytes === mappedBytes
              ? []
              : [
                  '-device',
                  'loader,file=tail.bin,addr=' +
                    (modelBase + mappedBytes) +
                    ',force-raw=on',
                ]),
            '-device',
            'loader,file=' +
              tokensFile +
              ',addr=' +
              tokenBase +
              ',force-raw=on',
            '-kernel',
            'gemma.elf',
            '-append',
            cmdline,
            '-display',
            'none',
            '-serial',
            'stdio',
            '-monitor',
            'none',
            '-nic',
            'none',
            '-no-reboot',
            '-device',
            'isa-debug-exit,iobase=0xf4,iosize=4',
          ],
      { cwd: dir, stdio: ['ignore', 'inherit', 'inherit', file.fd] },
    )
    const forwardSignal = (signal: NodeJS.Signals) => vm.kill(signal)
    process.once('SIGINT', forwardSignal)
    process.once('SIGTERM', forwardSignal)
    try {
      const [code, signal] = await new Promise<
        [number | null, NodeJS.Signals | null]
      >((resolveExit, reject) => {
        vm.once('error', reject)
        vm.once('close', (exitCode, exitSignal) =>
          resolveExit([exitCode, exitSignal]),
        )
      })
      if (code !== 33) {
        throw new Error('Gemma guest failed: ' + (signal ?? code))
      }
    } finally {
      process.removeListener('SIGINT', forwardSignal)
      process.removeListener('SIGTERM', forwardSignal)
    }
  } finally {
    await file.close()
    await rm(tokenDir, { recursive: true, force: true })
  }
}
