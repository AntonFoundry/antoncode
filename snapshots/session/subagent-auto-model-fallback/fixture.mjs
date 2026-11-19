import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'

export const name = 'subagent-auto-model-fallback-fixture'
export const inject = ['llm', 'model-intel']

class UnavailableAdapter extends LlmAdapter {
  resolveModel(provider, model) {
    return Promise.reject(new LlmError(`fixture route ${provider}/${model} is unavailable`, 'MODEL_UNAVAILABLE'))
  }

  stream() {
    throw new Error('unavailable fixture route must not stream')
  }
}

/** Seed ranked routes and make only the first candidate unavailable. */
export function apply(ctx) {
  ctx.get('model-intel').injectDatasheet({
    fetchedAt: '2026-01-02T00:00:00.000Z',
    entries: [
      { provider: 'snapshot-unavailable', model: 'unavailable-child', coding: 90 },
      { provider: 'deepseek-official', model: 'deepseek-v4-flash', coding: 70 },
    ],
  })
  ctx.effect(() => ctx.llm.registerAdapter(['snapshot-unavailable'], new UnavailableAdapter()))
}
