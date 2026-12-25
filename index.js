import { createRequire } from 'node:module'
import { join } from 'node:path'
import { register, service } from './service.js'
import { installRouting } from './routing.js'

// The desktop Host does not inherit environment variables injected into tool shells.
const root = process.env.DSH_INSTALL_DIR || join(process.resourcesPath, 'app.asar', 'dsh')
const host = createRequire(join(root, 'package.json'))
const { defineDomain, domainTable } = host('@deepseek-ai/dsh-storage-domain')
const { z } = host('zod')
const route = z.object({ provider: z.string(), model: z.string(), effort: z.string() })
const spec = defineDomain({
  name: 'schedule_model',
  version: 1,
  tables: {
    rules: domainTable(z.object({ revision: z.string(), rule: route.nullable() })),
    runs: domainTable(route.extend({ status: z.string(), at: z.string() })),
  },
})

export const inject = ['schedule', 'llm', 'storageDomain']
export function apply(ctx) {
  const domain = ctx.storageDomain.open(spec)
  domain.catch(() => ctx.logger.warn('Scheduled task model storage unavailable'))
  ctx.effect(() => async () => (await domain).close())
  const api = service(ctx, domain)
  installRouting(ctx, api)
  ctx.inject(['connection', 'webServer'], (scope) => {
    register(scope.connection, api)
  })
}
