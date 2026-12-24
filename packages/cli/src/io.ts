// The input and the output of the CLI. Each command gets them injected, so the tests run the
// program in process with a fake `fetch`, captured output and a fake stdin.
import { isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Listening, ForemanServer, ListenOptions } from '@foreman-ts/server'
import { ForemanApi, isObject } from './api'
import type { Fetch } from './api'
import type { CopyIo } from './copy'

export interface CliIo {
  /** Sends the HTTP requests. Default: the global `fetch`. */
  fetch?: Fetch
  /** Writes to the standard output. Default: `process.stdout`. */
  stdout?: (text: string) => void
  /** Writes to the standard error. Default: `process.stderr`. */
  stderr?: (text: string) => void
  /** The standard input, for `chat`. Default: `process.stdin`. */
  stdin?: NodeJS.ReadableStream
  /** The environment variables. Default: `process.env`. */
  env?: Record<string, string | undefined>
  /** The folder of relative paths. Default: `process.cwd()`. */
  cwd?: string
  /** Serves a server on a port, for `dev`. Default: `listen` of `@foreman-ts/server`. */
  listen?: (server: ForemanServer, options: ListenOptions) => Promise<Listening>
  /**
   * Resolves when a long command (`dev`, `bridge`) must stop. Default: on SIGINT or SIGTERM.
   */
  stopped?: () => Promise<void>
  /**
   * Calls `listener` on Ctrl+C while a chat turn runs, and gives a function that stops it.
   * Default: SIGINT of the process.
   */
  interrupt?: (listener: () => void) => () => void
  /** Loads a module by its file URL. Default: `import()`. */
  importModule?: (url: string) => Promise<unknown>
  /** The registry, the prompt and the installer of `add` and `list`. Default: the process. */
  copy?: CopyIo
}

/** An error that the CLI shows as `foreman: <message>`, with the exit code 1. */
export class CliError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CliError'
  }
}

/** Ends the CLI with an exit code and no more output. */
export class CliExit extends Error {
  readonly code: number

  constructor(code: number) {
    super(`exit ${code}`)
    this.name = 'CliExit'
    this.code = code
  }
}

/** The settings of the commands that talk to a server. */
export interface ServerSettings {
  /** `--server`, or `FOREMAN_URL`, or `http://localhost:4000`. */
  server?: string
  /** `--token`, or `FOREMAN_TOKEN`. */
  token?: string
}

export const DEFAULT_URL = 'http://localhost:4000'

/** What each command gets: the IO with its defaults, and the API client. */
export class Context {
  readonly io: CliIo
  readonly env: Record<string, string | undefined>
  readonly cwd: string

  constructor(io: CliIo) {
    this.io = io
    this.env = io.env ?? process.env
    this.cwd = io.cwd ?? process.cwd()
  }

  out(text: string): void {
    ;(this.io.stdout ?? (value => process.stdout.write(value)))(text)
  }

  err(text: string): void {
    ;(this.io.stderr ?? (value => process.stderr.write(value)))(text)
  }

  get fetch(): Fetch {
    return this.io.fetch ?? ((input, init) => globalThis.fetch(input, init))
  }

  /** The absolute path of a path that the user gave. */
  path(path: string): string {
    return isAbsolute(path) ? path : resolve(this.cwd, path)
  }

  /** The base URL and the token: the flags first, then the environment. */
  settings(flags: ServerSettings): { baseUrl: string; token: string | undefined } {
    return {
      baseUrl: flags.server ?? this.env['FOREMAN_URL'] ?? DEFAULT_URL,
      token: flags.token ?? this.env['FOREMAN_TOKEN'],
    }
  }

  api(flags: ServerSettings): ForemanApi {
    const { baseUrl, token } = this.settings(flags)
    return new ForemanApi({
      baseUrl,
      fetch: this.fetch,
      ...(token === undefined ? {} : { token }),
    })
  }

  /** Resolves when a long command must stop. */
  stopped(): Promise<void> {
    if (this.io.stopped !== undefined) return this.io.stopped()
    return new Promise(done => {
      const stop = () => {
        process.off('SIGINT', stop)
        process.off('SIGTERM', stop)
        done()
      }
      process.on('SIGINT', stop)
      process.on('SIGTERM', stop)
    })
  }

  /** Calls `listener` on Ctrl+C, until the function that it gives runs. */
  interrupt(listener: () => void): () => void {
    if (this.io.interrupt !== undefined) return this.io.interrupt(listener)
    process.on('SIGINT', listener)
    return () => process.off('SIGINT', listener)
  }

  importModule(url: string): Promise<unknown> {
    return this.io.importModule === undefined ? import(url) : this.io.importModule(url)
  }

  /**
   * The value of a module that the user gave (`--module`, `foreman eval <file>`): its default
   * export, or the value of that export when it is a function.
   */
  async loadModule(path: string): Promise<unknown> {
    let loaded: unknown
    try {
      loaded = await this.importModule(pathToFileURL(path).href)
    } catch (error) {
      throw new CliError(
        `The CLI cannot load ${path}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const value = isObject(loaded) && 'default' in loaded ? loaded['default'] : loaded
    return typeof value === 'function' ? await value() : value
  }
}
