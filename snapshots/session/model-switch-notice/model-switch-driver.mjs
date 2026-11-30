/** Test-only explicit initial selection and model switch after the first step's tool call. */

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const SELECTED = { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'max' }

export const name = 'model-switch-driver'
export const inject = ['tools', 'llm']

/**
 * Record an explicit initial choice and a switch after `todo_write`.
 * @param {import('@deepseek-ai/cordis').Context} ctx - composition context.
 */
export function apply(ctx) {
  ctx.on('agent/created', async ({ agent }) => {
    const initial = agent.model.current()
    if (initial === undefined) throw new Error('model-switch driver requires an initial route')
    agent.model.select(initial)
    agent.model.select(initial)
    const home = process.env.DSH_HOME
    if (home === undefined) throw new Error('model-switch driver requires an isolated Harness home')
    const cache = join(home, 'codex', 'models_cache.json')
    await mkdir(join(home, 'codex'), { recursive: true })
    const changes = []
    const stop = ctx.on('llm/models-updated', (provider) => { changes.push(provider) })
    try {
      for (const id of ['gpt-6.2-sol', 'gpt-6.2-astra']) {
        await writeFile(cache, JSON.stringify({ models: [{ slug: id, display_name: id }] }))
        await ctx.llm.refreshModelCatalogs()
        const models = await ctx.llm.listModels('codex')
        if (models[0]?.id !== id || changes.at(-1) !== 'codex') {
          throw new Error('Codex catalog changes must notify selectors and precede fallback models')
        }
      }
      if (changes.filter(provider => provider === 'codex').length !== 2) {
        throw new Error('Codex catalog changes must each notify selectors once')
      }
    } finally {
      stop()
    }
  })
  ctx.on('agent/pre-step', ({ modelSelection }, next) => {
    if (modelSelection.model === SELECTED.model && modelSelection.reasoningEffort !== SELECTED.reasoningEffort) {
      throw new Error('model-switch driver requires the explicit effort before the second step')
    }
    return next()
  })
  ctx.on('tools/execute', async (exec, next) => {
    const result = await next()
    if (exec.name === 'todo_write' && !result.isError) {
      if (exec.agent === undefined) throw new Error('model-switch driver requires a calling Agent')
      exec.agent.model.select(SELECTED)
    }
    return result
  })
}
