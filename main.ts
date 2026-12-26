import { createHost, isMainModule, run, runCli } from './src/cli/main.ts'

export { createHost, run, runCli }

if (isMainModule(process.argv[1], import.meta.url)) {
  await runCli(process.argv.slice(2))
}
