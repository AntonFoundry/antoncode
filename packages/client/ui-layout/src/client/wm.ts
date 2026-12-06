/**
 * Window-tree model for the Emacs-style window manager: a binary-plus tree of
 * splits (row/column with weight fractions) whose leaves each show one
 * registered buffer slot (sidebar | conversation | details | settings). Every operation
 * here is pure and immutable — each takes a tree and returns a new tree,
 * never mutating its input (the tree lives in the WM store; WmFrame and
 * LayoutController write transformed trees back through `setTree`).
 *
 * Invariant: a tree always contains at least one leaf, and at least one
 * `conversation` leaf (the session header + composer home) — `removeLeaf`
 * no-ops on the last leaf, and `canClose` denies closing the only
 * conversation leaf.
 */

/** Split orientation: children laid out side by side (row) or stacked (column). */
export type WmDirection = 'row' | 'column'

/** The buffer kinds the registry knows. */
export type WmBufferKind = 'sidebar' | 'conversation' | 'session' | 'details' | 'settings' | 'scratch' | 'files' | 'terminal' | 'webcam' | 'file'

/**
 * One registry entry. `path` is present only on `files` buffers (the
 * directory currently listed; navigation replaces it in place). The shell
 * singletons are exactly one each, always, and cannot be killed.
 */
export interface WmBuffer {
  id: string
  kind: WmBufferKind
  path?: string
  /**
   * Present on `terminal` buffers (the interactive PTY session this buffer
   * shows) and on `session` buffers: the session the pane is pinned to.
   * Undefined on a session buffer means FOLLOW-CURRENT — the pane renders
   * the global current session through the unpinned scope.
   */
  sessionId?: string
}

/**
 * The follow-current session buffer's fixed id — the chat surface's
 * singleton registry entry (always present, renders the global current
 * session).
 */
export const SESSION_BUFFER_ID = 'buffer:session'

/** Stable ids of the singleton buffers (sidebar / follow-current session / details / settings). */
export const SINGLETON_BUFFER_IDS: readonly string[] = ['sidebar', SESSION_BUFFER_ID, 'details', 'settings']

/** The scratch buffer's fixed id (compos's *scratch*). */
export const SCRATCH_BUFFER_ID = 'buffer:scratch'

/**
 * The webcam buffer's fixed id. Unlike terminal buffers (one PTY per
 * buffer), every webcam pane shows the same shared buffer: one camera
 * capture behind any number of compositing views, so opening it twice
 * splits the same feed instead of starting a second camera.
 */
export const WEBCAM_BUFFER_ID = 'buffer:webcam'

/**
 * Weight share the sidebar takes when it re-attaches (toggleSidebar, brand
 * strip, narrow-viewport restore) — the preferred column share, not a 50/50
 * split of the anchor.
 */
export const SIDEBAR_REATTACH_WEIGHT = 0.18

/** The singleton registry entries, in shell order. */
export const SINGLETON_BUFFERS: readonly WmBuffer[] = [
  { id: 'sidebar', kind: 'sidebar' },
  { id: SESSION_BUFFER_ID, kind: 'session' },
  { id: 'details', kind: 'details' },
  { id: 'settings', kind: 'settings' },
]

/**
 * Fresh scratch registry entry.
 * @returns the *scratch* registry entry.
 */
export function scratchBuffer(): WmBuffer {
  return { id: SCRATCH_BUFFER_ID, kind: 'scratch' }
}

/**
 * The shared webcam registry entry — one per registry, killable like a
 * terminal buffer but shared by every pane that opens it.
 * @returns the webcam registry entry.
 */
export function webcamBuffer(): WmBuffer {
  return { id: WEBCAM_BUFFER_ID, kind: 'webcam' }
}

/**
 * Fresh session-buffer registry entry — one chat surface, optionally pinned
 * to one session. `sessionId === undefined` yields the follow-current
 * singleton ({@link SESSION_BUFFER_ID}); a defined id yields
 * `buffer:session:<sessionId>` (deterministic, so two panes pinned to the
 * same session share one registry entry unless the caller mints a fresh id).
 * @param sessionId - session to pin, or undefined for follow-current.
 * @returns the registry entry.
 */
export function sessionBuffer(sessionId?: string): WmBuffer {
  return sessionId === undefined
    ? { id: SESSION_BUFFER_ID, kind: 'session' }
    : { id: `buffer:session:${sessionId}`, kind: 'session', sessionId }
}

/**
 * The full buffer roster in shell order: singletons, scratch on demand, then
 * every registered content buffer, deduplicated by id (a reconciled registry
 * already carries the singletons). Candidate lists and the cycle order share
 * this expansion so a new buffer kind is listed automatically — no per-kind
 * whitelist to forget.
 * @param buffers - live registry (wm snapshot).
 * @returns roster entries, registry order after the singletons and scratch.
 */
export function bufferRoster(buffers: readonly WmBuffer[]): WmBuffer[] {
  const roster = [...SINGLETON_BUFFERS.map(b => ({ ...b })), scratchBuffer()]
  for (const buffer of buffers) {
    if (!roster.some(known => known.id === buffer.id)) roster.push(buffer)
  }
  return roster
}

/**
 * Whether a buffer id is one of the unhittable singletons.
 * @param id - buffer id.
 * @returns true for sidebar/session/details.
 */
export function isSingletonBuffer(id: string): boolean {
  return SINGLETON_BUFFER_IDS.includes(id)
}

/**
 * Display title of a buffer (mode lines, minibuffer candidate lists).
 * @param buffer - registry entry.
 * @returns Workspace / Chat / Context / *scratch* / `Dired: <path>`.
 */
export function bufferTitle(buffer: WmBuffer): string {
  switch (buffer.kind) {
    case 'sidebar': return 'Workspace'
    case 'conversation':
    case 'session': return 'Chat'
    case 'details': return 'Context'
    case 'settings': return 'Settings'
    case 'scratch': return '*scratch*'
    case 'files': return `Dired: ${buffer.path ?? '?'}`
    case 'terminal': return 'Terminal'
    case 'webcam': return 'Webcam'
    case 'file': return buffer.path ?? '(file)'
  }
}

/**
 * Seed/repair a registry: the singletons always exist (persisted state from
 * before the registry, or a hand-edited one, heals to this shape).
 * @param buffers - the stored registry (possibly undefined from an old snapshot).
 * @returns the registry with every singleton present, original order preserved.
 */
export function ensureSingletons(buffers: readonly WmBuffer[] | undefined): WmBuffer[] {
  const list = buffers === undefined ? [] : [...buffers]
  for (const singleton of SINGLETON_BUFFERS) {
    if (!list.some(b => b.id === singleton.id)) list.push({ ...singleton })
  }
  return list
}

/**
 * Rewrite the legacy `conversation` singleton into the session-buffer model:
 * `kind:'conversation'` registry entries drop (the follow-current session
 * singleton re-seeds in their place) and `buffer:'conversation'` leaves
 * re-point at {@link SESSION_BUFFER_ID}. Idempotent — reconcile runs this on
 * every load, and a migrated snapshot passes through unchanged.
 * @param buffers - stored registry.
 * @param tree - stored tree.
 * @returns both halves with legacy conversation state rewritten (the inputs
 * untouched; the output shares references when nothing needed rewriting).
 */
export function migrateLegacyConversation(
  buffers: readonly WmBuffer[],
  tree: WmNode,
): { buffers: WmBuffer[]; tree: WmNode } {
  let changed = false
  const kept: WmBuffer[] = []
  // Already migrated? Then no singleton re-seed happens (idempotency).
  let seeded = buffers.some(b => b.id === SESSION_BUFFER_ID)
  for (const b of buffers) {
    if (b.kind === 'conversation') {
      changed = true
      // The session singleton takes the legacy entry's roster position.
      if (!seeded) {
        kept.push(sessionBuffer())
        seeded = true
      }
      continue
    }
    kept.push(b)
  }
  if (!seeded) {
    kept.push(sessionBuffer())
    changed = true
  }
  const map = (n: WmNode): WmNode => {
    if (n.kind === 'leaf') {
      if (n.buffer !== 'conversation') return n
      changed = true
      return { ...n, buffer: SESSION_BUFFER_ID }
    }
    const children = n.children.map(map)
    return children.every((c, i) => c === n.children[i]) ? n : { ...n, children }
  }
  const nextTree = map(tree)
  return changed ? { buffers: kept, tree: nextTree } : { buffers: [...buffers], tree }
}

/**
 * Add a buffer to the registry when absent (open-on-demand).
 * @param buffers - registry.
 * @param buffer - entry to ensure.
 * @returns the registry containing `buffer`.
 */
export function ensureBuffer(buffers: readonly WmBuffer[], buffer: WmBuffer): WmBuffer[] {
  return buffers.some(b => b.id === buffer.id) ? [...buffers] : [...buffers, { ...buffer }]
}

/**
 * Look one registry entry up by id.
 * @param buffers - registry.
 * @param id - buffer id.
 * @returns the entry, or undefined.
 */
export function findBuffer(buffers: readonly WmBuffer[], id: string): WmBuffer | undefined {
  return buffers.find(b => b.id === id)
}

/** A leaf window: shows exactly one buffer (by registry id). */
export interface WmLeaf { kind: 'leaf'; id: string; buffer: string }

/**
 * A split window: children laid out along `dir`, sized by `weights` —
 * fractional flex-grow values aligned with `children` (one per child).
 * Weights are not renormalized to sum to 1 by every operation; they are
 * ratios, and flex layout is scale-free.
 */
export interface WmSplit {
  kind: 'split'
  id: string
  dir: WmDirection
  children: WmNode[]
  weights: number[]
  /** Tabbed container (i3): children render as tabs, one visible at a time. */
  tabbed?: boolean
}

/** Any window-tree node. */
export type WmNode = WmLeaf | WmSplit

/** Stable leaf ids of the default tree (mirroring their buffer kind). */
export const WM_LEAF_SIDEBAR = 'sidebar'
/** Stable conversation window id, distinct from the Session buffer id it displays. */
export const WM_LEAF_CONVERSATION = 'conversation'
/** Stable window id used when opening or locating the details pane. */
export const WM_LEAF_DETAILS = 'details'
/** Stable window id used when opening or locating the settings pane. */
export const WM_LEAF_SETTINGS = 'settings'

/**
 * The shipped layout: sidebar | (conversation | details) as fractional
 * weights of the 280 : 1 : 640 contract columns — the sidebar takes 280
 * parts, the main area splits one part for the conversation against 640 for
 * details.
 * @returns a fresh default tree (sidebar + conversation + details).
 */
export function defaultTree(): WmNode {
  // The shipped plan: workspace | chat. Context stays CLOSED — it pops into
  // its own window on demand (the header's context toggle), Emacs-style, and
  // a fresh load never opens with a split the user did not ask for.
  return {
    kind: 'split',
    id: 'wm:root',
    dir: 'row',
    children: [
      { kind: 'leaf', id: WM_LEAF_SIDEBAR, buffer: 'sidebar' },
      { kind: 'leaf', id: WM_LEAF_CONVERSATION, buffer: SESSION_BUFFER_ID },
    ],
    weights: [0.2, 0.8],
  }
}

/**
 * Pre-order search for the first leaf whose buffer satisfies `predicate`
 * (Chat mode's conversation-focus walk).
 * @param node - subtree root.
 * @param predicate - buffer-kind test over each leaf's buffer id.
 * @returns the first matching leaf, or undefined.
 */
export function findFirstLeaf(node: WmNode, predicate: (bufferId: string) => boolean): WmLeaf | undefined {
  if (node.kind === 'leaf') return predicate(node.buffer) ? node : undefined
  for (const child of node.children) {
    const found = findFirstLeaf(child, predicate)
    if (found !== undefined) return found
  }
  return undefined
}

/**
 * Find the first leaf with a matching id in depth-first child order.
 * @param node - Subtree to search without modifying it.
 * @param leafId - Window identity to find, not a buffer identity.
 * @returns Matching leaf by reference, or undefined when absent.
 */
export function findLeaf(node: WmNode, leafId: string): WmLeaf | undefined {
  if (node.kind === 'leaf') return node.id === leafId ? node : undefined
  for (const child of node.children) {
    const hit = findLeaf(child, leafId)
    if (hit !== undefined) return hit
  }
  return undefined
}

/**
 * Find a split by id (sash resizes address the parent split directly).
 * @param node - tree to search.
 * @param splitId - split id to find.
 * @returns the split, or undefined when absent.
 */
export function findSplit(node: WmNode, splitId: string): WmSplit | undefined {
  if (node.kind === 'split') {
    if (node.id === splitId) return node
    for (const child of node.children) {
      const hit = findSplit(child, splitId)
      if (hit !== undefined) return hit
    }
  }
  return undefined
}

/**
 * Collect every leaf id in depth order.
 * @param node - tree to walk.
 * @returns the leaf ids, first (leftmost/topmost) last (rightmost/bottommost).
 */
export function leafIds(node: WmNode): string[] {
  if (node.kind === 'leaf') return [node.id]
  return node.children.flatMap(leafIds)
}

/**
 * Count leaves showing one buffer kind.
 * @param node - tree to walk.
 * @param buffer - buffer kind to count.
 * @returns the number of leaves showing `buffer`.
 */
export function countLeaves(node: WmNode, buffer: WmBufferKind): number {
  if (node.kind === 'leaf') return node.buffer === buffer ? 1 : 0
  return node.children.reduce((sum, child) => sum + countLeaves(child, buffer), 0)
}

/**
 * Whether a leaf may close: `conversation` is the session surface's only
 * home, so the LAST conversation leaf is not closable; sidebar and details
 * close freely.
 * @param node - tree containing the leaf.
 * @param leafId - leaf to test.
 * @returns false only when the leaf is the only conversation leaf.
 */
export function canClose(node: WmNode, leafId: string): boolean {
  // The last window never closes (a tree keeps at least one leaf); every
  // other window does — including the conversation pane (compos: C-x 0 on
  // the chat window is allowed; C-x b brings it back).
  const leaf = findLeaf(node, leafId)
  if (leaf === undefined) return false
  const other = leafIds(node).find(id => id !== leafId)
  return other !== undefined
}

/**
 * Remove a leaf and prune the splits it leaves behind: a split with one
 * child collapses to that child. Removing the last leaf is a no-op (a tree
 * always keeps at least one window).
 * @param node - tree to transform.
 * @param leafId - leaf to remove.
 * @returns the pruned tree (same reference when the leaf is absent or the
 * removal would empty the tree).
 */
export function removeLeaf(node: WmNode, leafId: string): WmNode {
  if (leafIds(node).length <= 1) return node
  if (findLeaf(node, leafId) === undefined) return node
  // Prune bottom-up carrying each surviving child's old weight, so a nested
  // collapse renormalizes over the split's surviving share.
  const prune = (n: WmNode): { node: WmNode; weight: number } | null => {
    if (n.kind === 'leaf') return n.id === leafId ? null : { node: n, weight: 1 }
    const kept = n.children
      .map((child, i) => {
        const pruned = prune(child)
        return pruned === null ? null : { ...pruned, weight: pruned.weight * (n.weights[i] ?? 0) }
      })
      .filter((entry): entry is { node: WmNode; weight: number } => entry !== null)
    if (kept.length === 0) return null
    if (kept.length === 1) {
      // Collapse: the surviving child inherits the SPLIT'S whole slot in the
      // parent (the split's total weight), not merely its own share —
      // otherwise a survivor of a details-dominant sibling pair would
      // inherit the tiny conversation share and render as dead space.
      const only = kept[0]
      if (only !== undefined) {
        return { node: only.node, weight: n.weights.reduce((sum, w) => sum + w, 0) }
      }
      return null
    }
    const total = kept.reduce((sum, entry) => sum + entry.weight, 0)
    const safe = total > 0 ? total : 1
    return {
      node: {
        ...n,
        children: kept.map(entry => entry.node),
        weights: kept.map(entry => entry.weight / safe),
      },
      weight: total,
    }
  }
  return normalizeTree(prune(node)?.node ?? node)
}

/**
 * Replace a leaf with a split along `dir` whose children are the old leaf and
 * the new leaf (in that order, unless `position` is 'before'), with equal
 * weights — the Emacs split-below/split-right gesture; 'before' re-attaches
 * a buffer at the anchor's edge (the sidebar toggle's tree-left restore).
 * @param node - tree to transform.
 * @param leafId - leaf to split.
 * @param dir - orientation of the new split.
 * @param newBuffer - buffer id the new leaf shows (must exist in the registry).
 * @param newLeafId - id of the new leaf.
 * @param position - whether the new leaf lands after (default) or before the old leaf.
 * @param weights - optional weights aligned with the children order (default equal).
 * @returns the transformed tree (unchanged when `leafId` is absent).
 */
export function splitLeaf(
  node: WmNode, leafId: string, dir: WmDirection, newBuffer: string, newLeafId: string,
  position: 'after' | 'before' = 'after',
  weights?: [number, number],
): WmNode {
  const map = (n: WmNode): WmNode => {
    if (n.kind === 'leaf') {
      if (n.id !== leafId) return n
      const fresh: WmNode = { kind: 'leaf', id: newLeafId, buffer: newBuffer }
      return {
        kind: 'split',
        id: `wm:split:${newLeafId}`,
        dir,
        children: position === 'before' ? [fresh, n] : [n, fresh],
        weights: weights ?? [0.5, 0.5],
      }
    }
    return { ...n, children: n.children.map(map) }
  }
  return normalizeTree(map(node))
}

/**
 * Swap the buffer a leaf shows.
 * @param node - tree to transform.
 * @param leafId - leaf to retarget.
 * @param bufferId - new buffer id (must exist in the registry).
 * @returns the transformed tree (unchanged when `leafId` is absent).
 */
export function setBuffer(node: WmNode, leafId: string, bufferId: string): WmNode {
  const map = (n: WmNode): WmNode => {
    if (n.kind === 'leaf') return n.id === leafId ? { ...n, buffer: bufferId } : n
    return { ...n, children: n.children.map(map) }
  }
  // Buffer swaps never move weights; normalizeTree still guarantees the
  // sum-1 invariant cheaply (same-reference no-op when already normalized).
  return normalizeTree(map(node))
}

/**
 * Swap the buffer a leaf shows (the registry-era name for {@link setBuffer}).
 * @param node - tree to transform.
 * @param leafId - leaf to retarget.
 * @param bufferId - new buffer id.
 * @returns the transformed tree (unchanged when `leafId` is absent).
 */
export function swapBuffer(node: WmNode, leafId: string, bufferId: string): WmNode {
  return setBuffer(node, leafId, bufferId)
}

/**
 * Open a buffer in a NEW window: split the anchor leaf along `dir` and show
 * the buffer in the new leaf (focused-style split, splitLeaf semantics with
 * the new leaf showing `bufferId`).
 * @param node - tree to transform.
 * @param anchorLeafId - leaf to split.
 * @param dir - orientation of the new split.
 * @param bufferId - buffer the new leaf shows.
 * @param newLeafId - id of the new leaf.
 * @param position - whether the new leaf lands after (default) or before the anchor.
 * @returns the anchor's tree with the new window (unchanged when the anchor is absent).
 */
export function openBuffer(
  node: WmNode, anchorLeafId: string, dir: WmDirection, bufferId: string, newLeafId: string,
  position: 'after' | 'before' = 'after',
): WmNode {
  return splitLeaf(node, anchorLeafId, dir, bufferId, newLeafId, position)
}

/**
 * Kill a buffer: remove it from the registry and swap every leaf showing it
 * to the singleton scratch buffer (created on demand). Killing one of the
 * three singletons is refused — the shell always keeps them.
 * @param state - registry + tree pair.
 * @param bufferId - buffer to kill.
 * @returns the state with the buffer gone (same reference when refused or absent).
 */
export function killBuffer(
  state: { buffers: readonly WmBuffer[]; tree: WmNode },
  bufferId: string,
): { buffers: WmBuffer[]; tree: WmNode } {
  const buffer = findBuffer(state.buffers, bufferId)
  if (buffer === undefined) return { buffers: [...state.buffers], tree: state.tree }
  // Singleton kills re-home their leaves instead of dropping the buffer: the
  // shell always keeps one of each registered (compos: the buffer survives,
  // the window shows something else).
  if (isSingletonBuffer(bufferId)) {
    if (bufferId === SESSION_BUFFER_ID) return { buffers: [...state.buffers], tree: state.tree }
    if (bufferId === 'details' || bufferId === 'settings') {
      const map = (n: WmNode): WmNode => {
        if (n.kind === 'leaf') return n.buffer === bufferId ? { ...n, buffer: SESSION_BUFFER_ID } : n
        return { ...n, children: n.children.map(map) }
      }
      return { buffers: [...state.buffers], tree: normalizeTree(map(state.tree)) }
    }
    // sidebar: kill = close the workspace leaf (the brand strip restores it).
    const sidebarLeaf = leafIds(state.tree).find(id => findLeaf(state.tree, id)?.buffer === 'sidebar')
    if (sidebarLeaf === undefined || !canClose(state.tree, sidebarLeaf)) {
      return { buffers: [...state.buffers], tree: state.tree }
    }
    return { buffers: [...state.buffers], tree: normalizeTree(removeLeaf(state.tree, sidebarLeaf)) }
  }
  // A pinned session buffer's kill re-homes its windows to the follow-current
  // session singleton (the chat surface never dies; the pin does).
  if (buffer.kind === 'session') {
    const map = (n: WmNode): WmNode => {
      if (n.kind === 'leaf') return n.buffer === bufferId ? { ...n, buffer: SESSION_BUFFER_ID } : n
      return { ...n, children: n.children.map(map) }
    }
    return { buffers: state.buffers.filter(b => b.id !== bufferId), tree: normalizeTree(map(state.tree)) }
  }
  const buffers = ensureBuffer(
    state.buffers.filter(b => b.id !== bufferId),
    scratchBuffer(),
  )
  const map = (n: WmNode): WmNode => {
    if (n.kind === 'leaf') return n.buffer === bufferId ? { ...n, buffer: SCRATCH_BUFFER_ID } : n
    return { ...n, children: n.children.map(map) }
  }
  return { buffers, tree: normalizeTree(map(state.tree)) }
}


/**
 * Renormalize every split's weights to sum exactly 1, recursively (loaded
 * trees can carry drifted weights from older operations; a split whose
 * weights sum to zero or below distributes equally). This is the structural
 * invariant every tree write guarantees — same reference when already
 * normalized.
 * @param node - the tree to normalize.
 * @returns the normalized tree (same reference when nothing changed).
 */
export function normalizeTree(node: WmNode): WmNode {
  if (node.kind === 'leaf') return node
  const total = node.weights.reduce((a, b) => a + b, 0)
  const children = node.children.map(normalizeTree)
  const weights = total > 0
    ? node.weights.map(w => w / total)
    : node.weights.map(() => 1 / Math.max(node.weights.length, 1))
  // Float tolerance: a split whose stored weights are already 1 up to IEEE
  // noise (e.g. 1/641 + 640/641) keeps its reference — rescaling that noise
  // buys nothing and would break the no-op contract.
  const same = node.weights.every((w, i) => {
    const target = weights[i]
    return target !== undefined && Math.abs(w - target) <= 1e-12
  })
    && children.every((c, i) => c === node.children[i])
  return same ? node : { ...node, children, weights }
}

/**
 * Legacy alias of {@link normalizeTree} (the canonical invariant op).
 * @param node - the tree to normalize.
 * @returns the normalized tree.
 */
export function normalizeWeights(node: WmNode): WmNode {
  return normalizeTree(node)
}

/**
 * Write a split's weights (sash drag output).
 * @param node - tree to transform.
 * @param splitId - split whose weights change.
 * @param weights - the new weight list (length must match the split's children).
 * @returns the transformed tree (unchanged when `splitId` is absent).
 */
export function setWeights(node: WmNode, splitId: string, weights: number[]): WmNode {
  const map = (n: WmNode): WmNode => {
    if (n.kind === 'split') {
      if (n.id === splitId) return { ...n, weights }
      return { ...n, children: n.children.map(c => map(c)) }
    }
    return n
  }
  return map(node)
}

/**
 * The first leaf in depth order (the tree's left/top edge) — where the
 * sidebar re-attaches when toggled back on.
 * @param node - tree to walk.
 * @returns the leftmost leaf's id, or undefined for an empty tree.
 */
export function firstLeafId(node: WmNode): string | undefined {
  return leafIds(node)[0]
}

/**
 * The last leaf in depth order (the tree's right/bottom edge) — where the
 * details buffer attaches when opened.
 * @param node - tree to walk.
 * @returns the rightmost leaf's id, or undefined for an empty tree.
 */
export function lastLeafId(node: WmNode): string | undefined {
  const ids = leafIds(node)
  return ids[ids.length - 1]
}

/**
 * Single-window: keep only one leaf, removing every other one (Emacs C-x 1).
 * Removing the target leaf itself is a no-op (the tree always keeps a window).
 * @param node - tree to transform.
 * @param leafId - the leaf to keep.
 * @returns the reduced tree (same reference when nothing else remains).
 */
/**
 * Balance every split's weights to equal shares, recursively (tidy panes).
 * Pure: returns a new tree; the input is untouched.
 * @param node - subtree root.
 * @returns the balanced tree.
 */
export function tidyTree(node: WmNode): WmNode {
  if (node.kind === 'leaf') return node
  const count = node.children.length
  return {
    ...node,
    weights: node.children.map(() => 1 / count),
    children: node.children.map(tidyTree),
  }
}

/**
 * Swap a leaf with its sibling inside the parent split (flip panes): the
 * leaf takes the sibling's position and weight. A leaf whose parent is the
 * root with no sibling, or an only child, returns the tree unchanged.
 * @param node - subtree root.
 * @param leafId - the leaf to flip.
 * @returns the flipped tree, or the input when no sibling exists.
 */
export function flipWithSibling(node: WmNode, leafId: string): WmNode {
  if (node.kind === 'leaf') return node
  const index = node.children.findIndex(child => child.kind === 'leaf' && child.id === leafId)
  if (index > 0 || (index === 0 && node.children.length > 1)) {
    const siblingIndex = index === 0 ? 1 : index - 1
    const children = node.children.slice()
    const weights = node.weights.slice()
    const moved = node.children[index]
    const sibling = children[siblingIndex]
    if (moved === undefined || sibling === undefined) return node
    children[index] = sibling
    children[siblingIndex] = moved
    const movedWeight = node.weights[index]
    const siblingWeight = weights[siblingIndex]
    if (movedWeight === undefined || siblingWeight === undefined) return node
    weights[index] = siblingWeight
    weights[siblingIndex] = movedWeight
    return { ...node, children, weights }
  }
  return { ...node, children: node.children.map(child => flipWithSibling(child, leafId)) }
}

/** The four screen directions a window can move toward or focus can travel. */
export type WmDir = 'left' | 'right' | 'up' | 'down'

/** Fresh split id for the wrap splits moveLeaf inserts (module-local counter). */
let moveSplitSeq = 0
function freshMoveSplitId(): string {
  moveSplitSeq += 1
  return `wm:move:${moveSplitSeq}`
}

/** One ancestor frame on the walk from the root down to a leaf's parent. */
interface AncestorFrame {
  split: Extract<WmNode, { kind: 'split' }>
  index: number
}

/**
 * Walk the tree collecting the ancestor frames from the root split down to
 * the given leaf's parent split.
 * @param node - tree to walk.
 * @param leafId - target leaf.
 * @returns the frames (root first), or undefined when the leaf is absent.
 */
function ancestorPath(node: WmNode, leafId: string): AncestorFrame[] | undefined {
  const walk = (n: WmNode, frames: AncestorFrame[]): AncestorFrame[] | undefined => {
    if (n.kind === 'leaf') return n.id === leafId ? frames : undefined
    for (let i = 0; i < n.children.length; i += 1) {
      const child = n.children[i]
      if (child === undefined) continue
      const hit = walk(child, [...frames, { split: n, index: i }])
      if (hit !== undefined) return hit
    }
    return undefined
  }
  return walk(node, [])
}

/**
 * Swap the focused leaf with its ADJACENT SIBLING SUBTREE in the parent
 * split — leaf or split, i3 `move` semantics: the window takes the sibling's
 * whole slot (children position and weight), the sibling subtree takes the
 * window's old slot. The sibling is chosen IN THE MOVE DIRECTION, so ⌘⇧L on
 * a middle window exchanges it with the RIGHT neighbor. Unlike
 * {@link flipWithSibling} this crosses split siblings, which is what makes
 * ⌘⇧hjkl keep traveling through a nested tree.
 * @param node - subtree root.
 * @param leafId - the moving leaf.
 * @param forward - whether the move travels toward the split's end.
 * @returns the swapped tree, or the input when the leaf has no adjacent sibling.
 */
export function swapWithSibling(node: WmNode, leafId: string, forward: boolean): WmNode {
  if (node.kind === 'leaf') return node
  const index = node.children.findIndex(child => child.kind === 'leaf' && child.id === leafId)
  const siblingIndex = index >= 0 ? (forward ? index + 1 : index - 1) : -1
  const sibling = siblingIndex >= 0 && siblingIndex < node.children.length ? node.children[siblingIndex] : undefined
  if (index < 0 || sibling === undefined) {
    return { ...node, children: node.children.map(child => swapWithSibling(child, leafId, forward)) }
  }
  const children = node.children.slice()
  const weights = node.weights.slice()
  const moved = children[index]
  if (moved === undefined) return node
  children[index] = sibling
  children[siblingIndex] = moved
  const movedWeight = weights[index]
  const siblingWeight = weights[siblingIndex]
  if (movedWeight === undefined || siblingWeight === undefined) return node
  weights[index] = siblingWeight
  weights[siblingIndex] = movedWeight
  return { ...node, children, weights }
}

function isSidebarBuffer(node: WmNode | undefined): boolean {
  if (node === undefined) return false
  if (node.kind === 'leaf') return node.buffer === 'sidebar'
  return node.children.some(isSidebarBuffer)
}

/**
 * Choose an adjacent sibling in the parent split to stack with when moving perpendicular.
 * Prefers non-sidebar siblings and joins existing target-axis splits when available.
 */
function choosePerpendicularSibling(parent: WmSplit, leafIndex: number, axis: WmDirection): number {
  const len = parent.children.length
  if (len < 2) return -1
  if (leafIndex === len - 1) return leafIndex - 1
  if (leafIndex === 0) return leafIndex + 1

  const right = parent.children[leafIndex + 1]
  if (right?.kind === 'split' && right.dir === axis && right.tabbed !== true) return leafIndex + 1
  const left = parent.children[leafIndex - 1]
  if (left?.kind === 'split' && left.dir === axis && left.tabbed !== true) return leafIndex - 1

  if (isSidebarBuffer(left)) return leafIndex + 1
  if (!isSidebarBuffer(right)) return leafIndex + 1
  return leafIndex - 1
}

/**
 * Stack a leaf with an adjacent sibling into a fresh (or existing) split along the perpendicular axis.
 */
function stackPerpendicular(
  root: WmNode,
  path: AncestorFrame[],
  leaf: WmLeaf,
  leafIndex: number,
  axis: WmDirection,
  forward: boolean,
): WmNode {
  const parentFrame = path[path.length - 1]
  if (parentFrame === undefined) return root
  const parent = parentFrame.split
  const siblingIndex = choosePerpendicularSibling(parent, leafIndex, axis)
  if (siblingIndex < 0) return root
  const sibling = parent.children[siblingIndex]
  if (sibling === undefined) return root

  const wLeaf = parent.weights[leafIndex] ?? 0.5
  const wSibling = parent.weights[siblingIndex] ?? 0.5
  const combinedWeight = wLeaf + wSibling

  let wrapped: WmNode
  if (sibling.kind === 'split' && sibling.dir === axis && sibling.tabbed !== true) {
    const sChildren = sibling.children.slice()
    const sWeights = sibling.weights.slice()
    const insertAt = forward ? sChildren.length : 0
    sChildren.splice(insertAt, 0, leaf)
    sWeights.splice(insertAt, 0, 1 / sChildren.length)
    wrapped = normalizeTree({ ...sibling, children: sChildren, weights: sWeights })
  } else {
    wrapped = {
      kind: 'split',
      id: freshMoveSplitId(),
      dir: axis,
      weights: [0.5, 0.5],
      children: forward ? [sibling, leaf] : [leaf, sibling],
    }
  }

  const first = Math.min(leafIndex, siblingIndex)
  const second = Math.max(leafIndex, siblingIndex)
  const newChildren = parent.children.slice()
  const newWeights = parent.weights.slice()
  newChildren.splice(second, 1)
  newWeights.splice(second, 1)
  newChildren.splice(first, 1, wrapped)
  newWeights.splice(first, 1, combinedWeight)

  let updatedParent: WmNode = {
    ...parent,
    children: newChildren,
    weights: newWeights,
  }

  if (path.length === 1 && newChildren.length === 1 && wrapped.kind === 'split') {
    updatedParent = { ...wrapped, id: parent.id }
  }

  if (path.length === 1) {
    return normalizeTree(updatedParent)
  }

  const replaceInTree = (n: WmNode): WmNode => {
    if (n.kind === 'leaf') return n
    if (n.id === parent.id) return updatedParent
    return { ...n, children: n.children.map(replaceInTree) }
  }

  return normalizeTree(replaceInTree(root))
}

/**
 * Move a leaf one step in a screen direction (i3-style). Along the parent
 * split's axis the leaf swaps with its adjacent sibling — leaf OR split
 * subtree ({@link swapWithSibling}); at the axis edge
 * (or against a perpendicular parent) the leaf moves out one level: it is
 * re-inserted into the grandparent beside its former subtree, wrapping the
 * neighbor in a fresh split when the grandparent runs perpendicular. A sole
 * leaf, an unknown leaf, or a leaf pinned at the root edge in its own axis
 * direction returns the tree unchanged.
 * @param node - tree to transform.
 * @param leafId - the leaf to move.
 * @param dir - the screen direction to move toward.
 * @returns the transformed tree (same reference when the move is impossible).
 */
export function moveLeaf(node: WmNode, leafId: string, dir: WmDir): WmNode {
  const axis: WmDirection = dir === 'left' || dir === 'right' ? 'row' : 'column'
  const forward = dir === 'right' || dir === 'down'
  const leaf = findLeaf(node, leafId)
  if (leaf === undefined || leafIds(node).length < 2) return node
  const path = ancestorPath(node, leafId)
  if (path === undefined || path.length === 0) return node
  const parentFrame = path[path.length - 1]
  if (parentFrame === undefined) return node
  const parent = parentFrame.split
  const leafIndex = parent.children.findIndex(child => child.kind === 'leaf' && child.id === leafId)
  if (leafIndex < 0) return node

  // 1. Along the parent split's axis: swap with adjacent sibling in move direction.
  if (parent.dir === axis) {
    const siblingIndex = forward ? leafIndex + 1 : leafIndex - 1
    if (siblingIndex >= 0 && siblingIndex < parent.children.length) {
      return swapWithSibling(node, leafId, forward)
    }
  }

  // 2. Move out one level: walk the ancestor path OUTWARD for the nearest
  // split running along the move axis and re-insert the leaf beside its
  // former subtree there (i3 walks out of nested containers until it finds
  // a suitable one).
  for (let i = path.length - 2; i >= 0; i -= 1) {
    const frame = path[i]
    if (frame === undefined || frame.split.dir !== axis) continue
    const pruned = removeLeaf(node, leafId)
    const g = findSplit(pruned, frame.split.id)
    if (g === undefined) return node
    const insert = (n: WmNode): WmNode => {
      if (n.kind === 'leaf') return n
      if (n.id !== g.id) return { ...n, children: n.children.map(insert) }
      const at = Math.min(Math.max(frame.index + (forward ? 1 : 0), 0), n.children.length)
      const children = n.children.slice()
      children.splice(at, 0, leaf)
      const weights = n.weights.slice()
      weights.splice(at, 0, weights[frame.index] ?? 1 / Math.max(n.children.length, 1))
      return normalizeTree({ ...n, children, weights })
    }
    return insert(pruned)
  }

  // 3. Perpendicular move without an axis ancestor (e.g. moving down/up in a root
  // row split, or left/right in a root column split): stack with adjacent sibling in parent.
  if (parent.dir !== axis) {
    return stackPerpendicular(node, path, leaf, leafIndex, axis, forward)
  }

  // 4. i3 wrap (tabbed containers): inside a tabbed group every child shares
  // one position, so an edge move in the group's own axis direction still has
  // somewhere to go — the leaf LEAVES the stack and wraps the remaining tree
  // in a fresh split along the axis (i3 inserts a new container beside the
  // group in the workspace). Non-tabbed parents sit at a true workspace edge
  // and stay put.
  if (parent.tabbed === true) {
    const pruned = removeLeaf(node, leafId)
    if (pruned === node) return node
    return normalizeTree({
      kind: 'split',
      id: freshMoveSplitId(),
      dir: axis,
      weights: [0.5, 0.5],
      children: forward ? [pruned, leaf] : [leaf, pruned],
    })
  }

  return node
}

/** One leaf's fractional rectangle (the geometric focus-navigation model). */
interface LeafRect { id: string; x: number; y: number; w: number; h: number }/**
 * Lay every leaf out on the unit square: row splits divide width by weight,
 * column splits divide height (the same proportional model the flex layout
 * renders).
 * @param node - subtree root.
 * @param x - fractional left edge.
 * @param y - fractional top edge.
 * @param w - fractional width.
 * @param h - fractional height.
 * @param out - accumulator.
 */
function layoutRects(node: WmNode, x: number, y: number, w: number, h: number, out: LeafRect[]): void {
  if (node.kind === 'leaf') {
    out.push({ id: node.id, x, y, w, h })
    return
  }
  const total = node.weights.reduce((sum, weight) => sum + weight, 0) || node.children.length
  let offset = 0
  node.children.forEach((child, i) => {
    const share = (node.weights[i] ?? 1 / node.children.length) / total
    if (node.dir === 'row') layoutRects(child, x + offset * w, y, share * w, h, out)
    else layoutRects(child, x, y + offset * h, w, share * h, out)
    offset += share
  })
}

/**
 * Focus the nearest leaf in a screen direction from the given leaf (i3-style
 * focus): candidates must lie strictly on that side of the focus center, and
 * the winner minimizes center distance with the travel axis weighted double.
 * @param node - tree to search.
 * @param leafId - the currently focused leaf.
 * @param dir - the direction to move focus toward.
 * @returns the winning leaf's id, or undefined when no leaf lies that way.
 */
export function focusDirection(node: WmNode, leafId: string, dir: WmDir): string | undefined {
  const rects: LeafRect[] = []
  layoutRects(node, 0, 0, 1, 1, rects)
  const current = rects.find(rect => rect.id === leafId)
  if (current === undefined) return undefined
  const cx = current.x + current.w / 2
  const cy = current.y + current.h / 2
  const horizontal = dir === 'left' || dir === 'right'
  let best: { id: string; cost: number } | undefined
  for (const rect of rects) {
    if (rect.id === leafId) continue
    const rx = rect.x + rect.w / 2
    const ry = rect.y + rect.h / 2
    const dx = rx - cx
    const dy = ry - cy
    const onSide = dir === 'left' ? rx < cx : dir === 'right' ? rx > cx : dir === 'up' ? ry < cy : ry > cy
    if (!onSide) continue
    // Candidates IN LINE with the focus (their perpendicular span overlaps
    // the focus's) win: a leaf stacked directly below beats a nearer one in
    // a different column. Off-line candidates pay a large cross-axis tax.
    const overlap = horizontal
      ? Math.min(rect.y + rect.h, current.y + current.h) - Math.max(rect.y, current.y)
      : Math.min(rect.x + rect.w, current.x + current.w) - Math.max(rect.x, current.x)
    const primary = horizontal ? Math.abs(dx) : Math.abs(dy)
    const secondary = horizontal ? Math.abs(dy) : Math.abs(dx)
    const cost = overlap > 0 ? primary : primary * 4 + secondary * 4
    if (best === undefined || cost < best.cost) best = { id: rect.id, cost }
  }
  return best?.id
}

/**
 * Remove other leaves and normalize split weights without mutating the input tree.
 * @param node - Tree to reduce; leaf removal always retains at least one window.
 * @param leafId - Window identity to retain when present.
 * @returns The selected leaf when found; if absent, the last removable-order survivor remains.
 */
export function keepOnlyLeaf(node: WmNode, leafId: string): WmNode {
  return normalizeTree(leafIds(node).filter(id => id !== leafId).reduce(
    (tree, id) => removeLeaf(tree, id),
    node,
  ))
}

/**
 * The leaf a directional move from `leafId` lands on along its parent split's
 * axis: the adjacent sibling leaf, or — when the sibling is a split — the
 * leaf of that subtree nearest the travel direction. Undefined when the leaf
 * sits at the axis edge (no neighbor to land on).
 * @param node - tree to search.
 * @param leafId - the moving leaf.
 * @param dir - the screen direction of travel.
 * @returns the neighbor leaf's id, or undefined.
 */
export function axisNeighborLeaf(node: WmNode, leafId: string, dir: WmDir): string | undefined {
  const axis: WmDirection = dir === 'left' || dir === 'right' ? 'row' : 'column'
  const forward = dir === 'right' || dir === 'down'
  const path = ancestorPath(node, leafId)
  const frame = path?.[path.length - 1]
  if (frame === undefined) return undefined
  const { split, index } = frame
  if (split.dir !== axis) return undefined
  const siblingIndex = forward ? index + 1 : index - 1
  const sibling = split.children[siblingIndex]
  if (sibling === undefined) return undefined
  if (sibling.kind === 'leaf') return sibling.id
  return forward ? firstLeafId(sibling) : lastLeafId(sibling)
}

/**
 * The next/previous tab INSIDE the tabbed group containing `leafId` — i3
 * focus semantics for tabbed containers: directional focus cycles the tab
 * order within the container before leaving it. Horizontal directions cycle
 * a row-grouped (tab strip) container, vertical ones a column-grouped
 * (stacked) container; other directions fall through to geometric focus.
 * @param node - tree to search.
 * @param leafId - the focused leaf.
 * @param dir - the screen direction of travel.
 * @returns the neighboring tab's leaf id, or undefined when the container is
 * not tabbed, the direction is perpendicular, or the focus sits at the
 * container's edge.
 */
export function tabNeighborLeaf(node: WmNode, leafId: string, dir: WmDir): string | undefined {
  const horizontal = dir === 'left' || dir === 'right'
  const forward = dir === 'right' || dir === 'down'
  const path = ancestorPath(node, leafId)
  const frame = path?.[path.length - 1]
  if (frame === undefined || frame.split.tabbed !== true) return undefined
  const axisOk = horizontal ? frame.split.dir === 'row' : frame.split.dir === 'column'
  if (!axisOk) return undefined
  const siblingIndex = forward ? frame.index + 1 : frame.index - 1
  const sibling = frame.split.children[siblingIndex]
  if (sibling === undefined) return undefined
  return sibling.kind === 'leaf' ? sibling.id : firstLeafId(sibling)
}

/**
 * Cycle within the nearest tabbed ancestor, wrapping at the end.
 * @param node - layout tree.
 * @param leafId - focused pane.
 * @param step - tab order direction.
 * @returns the leaf to reveal, or undefined outside a tab group.
 */
export function cycleLeafTab(node: WmNode, leafId: string, step: -1 | 1): string | undefined {
  const frame = ancestorPath(node, leafId)?.findLast(ancestor => ancestor.split.tabbed === true)
  if (frame === undefined) return undefined
  const { children } = frame.split
  const child = children[(frame.index + step + children.length) % children.length]
  return child === undefined ? undefined : firstLeafId(child)
}

/**
 * Move one leaf out of its nearest tabbed group into a neighboring split.
 * @param node - layout tree.
 * @param leafId - pane to move.
 * @returns a layout retaining the leaf and its buffer identity.
 */
export function splitOutLeaf(node: WmNode, leafId: string): WmNode {
  const leaf = findLeaf(node, leafId)
  const group = ancestorPath(node, leafId)?.findLast(ancestor => ancestor.split.tabbed === true)?.split
  if (leaf === undefined || group === undefined) return node
  const siblings = removeLeaf(group, leafId)
  const replace = (part: WmNode): WmNode => {
    if (part.kind === 'leaf') return part
    if (part.id === group.id) return { kind: 'split', id: freshMoveSplitId(), dir: group.dir, weights: [1, 1], children: [siblings, leaf] }
    return { ...part, children: part.children.map(replace) }
  }
  return replace(node)
}

/**
 * Tab one leaf onto another (i3 tabbed-container semantics): the source leaf
 * leaves its current position and becomes a tab of the target. A target
 * already living in a tabbed split gains a sibling tab; any other target is
 * replaced in place by a fresh tabbed split holding [target, source].
 * @param node - tree to transform.
 * @param sourceId - the leaf that moves.
 * @param targetId - the leaf to tab onto.
 * @returns the transformed tree (same reference when the tab is impossible).
 */
export function tabInto(node: WmNode, sourceId: string, targetId: string): WmNode {
  const source = findLeaf(node, sourceId)
  if (source === undefined || sourceId === targetId) return node
  if (findLeaf(node, targetId) === undefined) return node
  const pruned = removeLeaf(node, sourceId)
  if (findLeaf(pruned, targetId) === undefined) return node
  // Pruning collapsed the tree to the bare target leaf: wrap it in the group.
  if (pruned.kind === 'leaf') {
    return {
      kind: 'split',
      id: freshMoveSplitId(),
      dir: 'row',
      tabbed: true,
      weights: [1, 1],
      children: [pruned, source],
    }
  }
  const insert = (n: WmNode): WmNode => {
    if (n.kind === 'leaf') return n
    const targetIndex = n.children.findIndex(child => child.kind === 'leaf' && child.id === targetId)
    if (targetIndex < 0) return { ...n, children: n.children.map(insert) }
    const children = n.children.slice()
    if (n.tabbed === true) {
      // The target already lives in a tabbed group: join it as a sibling tab.
      children.splice(targetIndex + 1, 0, source)
      const weights = n.weights.slice()
      weights.splice(targetIndex + 1, 0, 1)
      return normalizeTree({ ...n, children, weights })
    }
    // Replace the target leaf in place with a fresh tabbed group.
    const targetChild = n.children[targetIndex]
    if (targetChild === undefined) return { ...n, children: n.children.map(insert) }
    children[targetIndex] = {
      kind: 'split',
      id: freshMoveSplitId(),
      dir: 'row',
      tabbed: true,
      weights: [1, 1],
      children: [targetChild, source],
    }
    return normalizeTree({ ...n, children })
  }
  return insert(pruned)
}

/**
 * Toggle the leaf's container between tabbed and side-by-side arrangement
 * (i3 $mod+e): the nearest ancestor split with two or more children becomes
 * a tabbed group, or splits back out. A sole leaf has no container.
 * @param node - tree to transform.
 * @param leafId - the focused leaf selecting the container.
 * @returns the transformed tree (same reference when there is no container).
 */
export function toggleTabbed(node: WmNode, leafId: string): WmNode {
  const path = ancestorPath(node, leafId)
  if (path === undefined) return node
  const host = [...path].reverse().find(frame => frame.split.children.length >= 2)
  if (host === undefined) return node
  const map = (n: WmNode): WmNode => {
    if (n.kind === 'leaf') return n
    if (n.id === host.split.id) return { ...n, tabbed: n.tabbed !== true }
    return { ...n, children: n.children.map(map) }
  }
  return map(node)
}

/** The result of a mode-aware directional move: the new tree plus, when the
 * move tabbed the leaf onto a target, that target's id (for the drop shade). */
export interface MoveResult {
  tree: WmNode
  /** The leaf the moving leaf tabbed onto (undefined for a plain move). */
  onto?: string
}

/**
 * Mode-aware directional move. Inside a tabbed container the move reorders
 * tabs along the axis (or moves the tab out at the container's edge). In
 * tabbing mode, a move toward an axis neighbor TABS the leaf onto that
 * neighbor (the drop-shade flow); without a neighbor — or with tabbing mode
 * off — it falls back to the plain i3-style move (swap / move out).
 * @param node - tree to transform.
 * @param leafId - the moving leaf.
 * @param dir - the screen direction of travel.
 * @param tabbing - whether the frame's tabbing mode is on.
 * @returns the new tree and the tab target when one absorbed the leaf.
 */
export function moveLeafTabbed(node: WmNode, leafId: string, dir: WmDir, tabbing: boolean): MoveResult {
  if (findLeaf(node, leafId) === undefined) return { tree: node }
  const path = ancestorPath(node, leafId)
  const parent = path?.[path.length - 1]?.split
  const forward = dir === 'right' || dir === 'down'
  if (parent?.tabbed === true) {
    // Inside a tabbed group: adjacent tabs reorder IN THE MOVE DIRECTION
    // (i3 move inside a tabbed container swaps the tab position); the edge
    // moves outward (moveLeaf's wrap fallback pulls the tab out of the
    // stack). The swap targets the child slot (leaf or split subtree), so a
    // grouped split moves as one tab.
    const frame = path?.[path.length - 1]
    const index = frame?.index ?? -1
    const siblingIndex = forward ? index + 1 : index - 1
    const sibling = index >= 0 ? parent.children[siblingIndex] : undefined
    if (index >= 0 && sibling !== undefined) {
      const children = parent.children.slice()
      const weights = parent.weights.slice()
      const moved = children[index]
      if (moved === undefined) return { tree: node }
      children[index] = sibling
      children[siblingIndex] = moved
      const movedWeight = weights[index] ?? 1
      const siblingWeight = weights[siblingIndex] ?? 1
      weights[index] = siblingWeight
      weights[siblingIndex] = movedWeight
      const swapped = { ...parent, children, weights }
      const replace = (n: WmNode): WmNode =>
        n.kind === 'leaf' ? n
          : n.id === parent.id ? swapped
            : { ...n, children: n.children.map(replace) }
      return { tree: normalizeTree(replace(node)) }
    }
    return { tree: moveLeaf(node, leafId, dir) }
  }
  if (tabbing) {
    const neighbor = axisNeighborLeaf(node, leafId, dir)
    if (neighbor !== undefined) return { tree: tabInto(node, leafId, neighbor), onto: neighbor }
  }
  return { tree: moveLeaf(node, leafId, dir) }
}
