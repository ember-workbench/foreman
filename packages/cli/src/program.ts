// The `foreman` program (decision 21). `runCli` builds it with the injected IO, runs one command
// line, and gives the exit code. It never calls `process.exit`.
import { Command, CommanderError } from 'commander'
import { ApiError } from './api'
import { applyCommand } from './apply'
import { bridgeCommand } from './bridge'
import { chatCommand } from './chat'
import { copyCommands } from './copy'
import { devCommand } from './dev'
import { messageOf } from './entries'
import { evalCommand } from './eval'
import { CliExit, Context } from './io'
import type { CliIo } from './io'
import { KINDS } from './kinds'
import { kindCommand } from './resources'
import { VERSION } from './version'

export { VERSION }

/** Builds the program on a context. */
export function createProgram(context: Context): Command {
  const program = new Command('foreman')
    .description(
      'Manage a Foreman registry, chat with an agent, run a dev server or a tool bridge, and copy the source of the Ember components into your app.',
    )
    .version(VERSION)
    .option(
      '--server <url>',
      'The base URL of the Foreman server. Default: FOREMAN_URL, then http://localhost:4000.',
    )
    .option('--token <token>', 'The bearer token. Default: FOREMAN_TOKEN.')
    .exitOverride()
    .configureOutput({
      writeOut: text => context.out(text),
      writeErr: text => context.err(text),
    })
  for (const kind of KINDS) kindCommand(context, program, kind)
  applyCommand(context, program)
  chatCommand(context, program)
  devCommand(context, program)
  bridgeCommand(context, program)
  evalCommand(context, program)
  program
    .command('whoami')
    .description('Show the id of the user of the token, as the server knows it.')
    .action(async (_options: unknown, cmd: Command) => {
      context.out(`${await context.api(cmd.optsWithGlobals()).whoami()}\n`)
    })
  copyCommands(context, program)
  return program
}

/** Tells the user about an error, and gives the exit code. */
function exitCodeOf(context: Context, error: unknown): number {
  if (error instanceof CommanderError) return error.exitCode
  if (error instanceof CliExit) return error.code
  const text = error instanceof ApiError ? error.toString() : messageOf(error)
  context.err(`foreman: ${text}\n`)
  return 1
}

/** Runs the CLI with the arguments after the program name. It gives the exit code. */
export async function runCli(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const context = new Context(io)
  const program = createProgram(context)
  try {
    await program.parseAsync([...argv], { from: 'user' })
    return 0
  } catch (error) {
    return exitCodeOf(context, error)
  }
}
