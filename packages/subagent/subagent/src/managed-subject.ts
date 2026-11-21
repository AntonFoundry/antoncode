/** Process-local managed-child identity for locally managed Agent activations. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'

/** Tracks exact child and direct-parent instances for one subagent service. */
export class ManagedSubjects {
  private readonly parents = new WeakMap<Agent, { readonly parent: Agent; active: boolean }>()

  /** Install managed-child identity before publication for the lifetime of the child scope. */
  register(owner: Context, child: Agent, parent: Agent): void {
    owner.effect(() => {
      if (this.parents.has(child)) throw new Error('managed child identity already exists')
      const marker = { parent, active: true }
      this.parents.set(child, marker)
      return () => { marker.active = false }
    }, 'subagents.managedSubject()')
  }

  /** Resolve managed-child identity without inferring it from durable navigation metadata. */
  parent(child: Agent): Agent | undefined {
    const marker = this.parents.get(child)
    if (marker === undefined) return undefined
    if (!marker.active) throw new Error('managed child scope is no longer active')
    return marker.parent
  }
}
