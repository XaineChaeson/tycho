import { pathToFileURL } from 'node:url'
import { createHost, run } from './src/cli/main.ts'
import { ensure } from './src/contracts/errors.ts'

export { createHost, run }

if (pathToFileURL(process.argv[1] ?? '').href === import.meta.url) {
  ensure(process.argv[3], '请提供独立配置路径')
  await run(process.argv[2], process.argv[3])
}
