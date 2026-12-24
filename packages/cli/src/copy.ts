// `foreman add` and `foreman list`: copy the source of the Ember components of Foreman into an
// app, as the `add` command of shadcn/ui does (ADR 0198). They are not the registry commands:
// `foreman <kind> add` and `foreman <kind> list` register resources on a server.
//
// The copy engine is `lib/copy.mjs`, the same file in each Ember Workbench library. It is not
// TypeScript, and the build does not bundle it: the commands load it when they run, from
// `../lib`. That path is the same folder from `src` (the tests) and from `dist` (the build). The
// engine reads the registry from `../registry` next to it (the `build` and `prepack` scripts).
import type { Command } from 'commander'
import { isObject } from './api'
import { CliError, CliExit } from './io'
import type { Context } from './io'

/** What a test gives to the copy engine. Each field has a default on the process. */
export interface CopyIo {
  /** The folder of the registry. Default: `registry/` of this package. */
  registryDir?: string
  /** True when the engine can ask a question. Default: stdin and stdout are a terminal. */
  isTTY?: boolean
  /** Asks a yes or no question. Default: a prompt on the terminal. */
  confirm?: (question: string) => Promise<boolean>
  /** Installs npm packages into the app. Default: the package manager of the lockfile. */
  install?: (pm: string, specs: string[], cwd: string) => void
}

/** The IO of `run` of the copy engine. */
interface EngineIo extends CopyIo {
  cwd: string
  stdout: (text: string) => void
  stderr: (text: string) => void
}

/** The part of `lib/copy.mjs` that the CLI uses. */
interface CopyEngine {
  run(argv: string[], io: EngineIo): Promise<number>
}

function isEngine(value: unknown): value is CopyEngine {
  return isObject(value) && typeof value['run'] === 'function'
}

/** Runs the copy engine on a command line (`add ...` or `list`) and gives its exit code. */
export async function runCopy(context: Context, argv: string[]): Promise<number> {
  const engine: unknown = await import(new URL('../lib/copy.mjs', import.meta.url).href)
  if (!isEngine(engine)) throw new CliError('The copy engine (lib/copy.mjs) has no run function.')
  return engine.run(argv, {
    ...context.io.copy,
    cwd: context.cwd,
    stdout: text => context.out(text),
    stderr: text => context.err(text),
  })
}

const COPY_COMMANDS = [
  {
    name: 'add',
    components: true,
    description:
      'Copy the source of a Foreman Ember component into your app, and update a copy. ' +
      'It does not register a resource: `foreman <kind> add` does that. `foreman add --help` ' +
      'shows the options.',
  },
  {
    name: 'list',
    components: false,
    description:
      'List the components that `foreman add` copies. `foreman <kind> list` lists the ' +
      'resources of a server.',
  },
] as const

/**
 * Adds `add` and `list`. The engine reads the options, so commander gives it each argument
 * after the command name, `--help` included, in the same order.
 */
export function copyCommands(context: Context, program: Command): void {
  for (const { name, components, description } of COPY_COMMANDS) {
    const command = program
      .command(name)
      .description(description)
      .helpOption(false)
      .allowUnknownOption()
      .allowExcessArguments()
      .addHelpText('after', `\nRun \`foreman ${name} --help\` for the options.`)
    if (components) command.argument('[components...]')
    command.action(async () => {
      const code = await runCopy(context, [name, ...command.args])
      if (code !== 0) throw new CliExit(code)
    })
  }
}
