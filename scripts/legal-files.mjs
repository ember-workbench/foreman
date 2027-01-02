// The legal files of each published package: the LICENSE of the root. The root file is the only
// copy in git. Each public package lists it in `files`. The `build:release` script runs this file,
// so the copy is in each package before `publish-npm` packs it. The release
// kit refuses a tarball without it (`legal-files` in .github/workflows/release.yml). .gitignore ignores the
// copies. scripts/legal-files.test.mjs checks each public package.
//
//   node scripts/legal-files.mjs
import { copyFileSync, existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/** The files that each published package gets from the root. */
export const LEGAL_FILES = ['LICENSE']

/**
 * Copies the legal files of the root into each public package under packages/. A file that the
 * package has of its own stays as it is. Returns the paths of the copies, relative to `root`.
 */
export function copyLegalFiles(root = ROOT) {
  const copied = []
  for (const dir of readdirSync(join(root, 'packages')).sort()) {
    const manifest = join(root, 'packages', dir, 'package.json')
    if (!existsSync(manifest) || JSON.parse(readFileSync(manifest, 'utf8')).private) continue
    for (const file of LEGAL_FILES) {
      const path = join('packages', dir, file)
      if (existsSync(join(root, path))) continue
      copyFileSync(join(root, file), join(root, path))
      copied.push(path)
    }
  }
  return copied
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
  console.log(`legal files: copied ${copyLegalFiles().length} files into packages/`)
