// The child process of a CLI agent (Node only).
import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'

export interface CommandConfig {
  /** The command of the CLI agent, as `claude`, `codex` or `gemini`. */
  command: string
  args?: readonly string[]
  /** The environment of the process. The default is the environment of this process. */
  env?: Record<string, string | undefined>
  /** The working folder of the process. */
  cwd?: string
  /** Gets the stderr text of the process. */
  stderr?: (text: string) => void
}

export interface AgentProcess {
  child: ChildProcessWithoutNullStreams
  /** Resolves when the process stops, with the exit code (null after a signal). */
  exited: Promise<number | null>
  /** The last part of the stderr text. */
  stderrTail(): string
  kill(): void
}

const STDERR_LIMIT = 4096

/** Starts the process. A failure to start rejects `started`. */
export function startProcess(config: CommandConfig): {
  process: AgentProcess
  started: Promise<void>
} {
  const child = spawn(config.command, [...(config.args ?? [])], {
    cwd: config.cwd,
    env: config.env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let tail = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (text: string) => {
    tail = (tail + text).slice(-STDERR_LIMIT)
    config.stderr?.(text)
  })
  const started = new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve())
    child.once('error', error =>
      reject(new Error(`The command ${config.command} did not start: ${error.message}`)),
    )
  })
  const exited = new Promise<number | null>(resolve => {
    child.once('close', code => resolve(code))
    child.once('error', () => resolve(null))
  })
  // A closed pipe after the process stops is not an error of the turn.
  child.stdin.on('error', () => undefined)
  return {
    started,
    process: {
      child,
      exited,
      stderrTail: () => tail.trim(),
      kill: () => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      },
    },
  }
}

/**
 * The stdin and stdout of the process as web streams of bytes (for `ndJsonStream`). `written`
 * resolves when stdin has each message that the caller sent before.
 */
export function webStreams(child: ChildProcessWithoutNullStreams): {
  input: WritableStream<Uint8Array>
  output: ReadableStream<Uint8Array>
  written(): Promise<void>
} {
  let writing = false
  const output = new ReadableStream<Uint8Array>({
    start(controller) {
      child.stdout.on('data', (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)))
      child.stdout.on('end', () => controller.close())
      child.stdout.on('error', error => controller.error(error))
    },
    cancel() {
      child.stdout.destroy()
    },
  })
  const input = new WritableStream<Uint8Array>({
    write: chunk => {
      writing = true
      return new Promise((resolve, reject) =>
        child.stdin.write(chunk, error => {
          writing = false
          if (error) reject(error)
          else resolve()
        }),
      )
    },
    close: () => {
      child.stdin.end()
    },
  })
  // The stream gives the next message to `write` just after the one before it, so a turn of the
  // event loop with no write means that none waits.
  const written = async () => {
    do await new Promise(resolve => setImmediate(resolve))
    while (writing)
  }
  return { input, output, written }
}
