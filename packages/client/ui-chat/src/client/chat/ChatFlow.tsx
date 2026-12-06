/** Ordered Chat rows, local echoes, and running status share the flow slot's parent. */
import { memo, useMemo, type ReactElement } from 'react'
import type { PendingSubmission } from '@deepseek-ai/dsh-api-session-controller/client'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { ChatFlowSlotProps } from '../contract/slots.ts'
import { ChatNodeSeat } from './ChatNodeSeat.tsx'
import { ChatGroupSeat } from './ChatGroupSeat.tsx'
import { PendingSteeringBubble, PendingSubmissionBubble } from './MessageItem.tsx'
import { chatRenderKey } from './render-entry.ts'
import { RunningStatus } from './RunningStatus.tsx'
import { useChatWindow, type ChatWindowTurn } from './use-chat-window.ts'
import css from './ChatView.module.css'

type Entry = ChatFlowSlotProps['entries'][number]

interface TurnEntries {
  readonly window: ChatWindowTurn | undefined
  readonly entries: readonly Entry[]
}

/** A local submission echo, or a Host-pending steering item without a local submission. */
type PendingInput = ChatFlowSlotProps['pendingInputs'][number]

/** Whether the echo is a local submission rather than a Host-pending steering item. */
function isLocalSubmission(item: PendingInput): item is PendingSubmission {
  return 'requestId' in item
}

/** Whether the echo is a local submission that opens a new Turn. */
function isTranscriptEcho(item: PendingInput): boolean {
  return isLocalSubmission(item) && item.placement === 'transcript'
}

/** Render the flow without adding a DOM parent or changing keyed row positions. */
export const ChatFlow = memo(function ChatFlow({
  entries, pendingInputs, lastInputTurn, deferCollapse, historyWindow,
  useSession, useChat, useConversation, useChatNode, useChatNodeBottom, useChatNodeProcess, useChatGroup,
  usePresentation, useConnectionState,
  useStore, actions, renderSlot, renderFactorySlot, t, useGroupAction, useGroupHeaderAction,
  cwd, openFile, inspectCall, forkAt, loadImage, fileMentions,
}: ChatFlowSlotProps) {
  const nodeStore = useChat(snapshot => snapshot.nodes)
  const navigation = useChat(snapshot => snapshot.navigation)
  const grouped = useConversation(snapshot => snapshot.views.grouped('chat'))
  const structure = useMemo(() => {
    const anchors = new Map(navigation.items().map(item => [item.turn, item.anchorKey]))
    const groups: TurnEntries[] = []
    let turn: number | undefined
    let batch: Entry[] = []
    const flush = (): void => {
      const first = batch[0]
      if (first === undefined) return
      const tail = batch.findLast(entry => entry.kind === 'node' && nodeStore.get(entry.key)?.kind === 'turn-tail')
      groups.push({
        window: turn === undefined ? undefined : {
          turn, entries: batch.length,
          anchorKey: anchors.get(turn) ?? (first.kind === 'node' ? first.key : `group:${first.key}`),
          tailKey: tail?.key,
        },
        entries: batch,
      })
      batch = []
    }
    for (const entry of entries) {
      const node = entry.kind === 'node' ? nodeStore.get(entry.key) : undefined
      const location = node?.location
      const owner = entry.kind === 'group' ? grouped?.groupSource(entry.key).getSnapshot()?.data.turn
        : location?.kind === 'turn' || location?.kind === 'step' ? location.turn.turn : undefined
      if (turn !== owner) { flush(); turn = owner }
      batch.push(entry)
    }
    flush()
    return { groups, turns: groups.flatMap(group => group.window === undefined ? [] : [group.window]) }
  }, [entries, grouped, navigation, nodeStore])
  const restoreKey = historyWindow?.restoreKey
  const initialTurn = restoreKey === undefined ? undefined : structure.groups.find(group => group.entries.some(entry => (
    entry.kind === 'node' ? entry.key === restoreKey || (entry.groupPart !== undefined && JSON.stringify([entry.key, entry.groupPart]) === restoreKey)
      : `group:${entry.key}` === restoreKey || grouped?.groupSource(entry.key).getSnapshot()?.members.some(member => member.key === restoreKey)
  )))?.window?.turn
  const window = useChatWindow(historyWindow?.columnRef, structure.turns, initialTurn, historyWindow?.findOpen === true)
  const running = useSession(snapshot => snapshot.running)
  const disconnected = useConnectionState(state => state === 'disconnected' || state === 'connecting')
  const latestTurnAnchor = useChat(snapshot => snapshot.navigation.items().at(-1)?.anchorKey)
  const runningStartTime = useChatNode(latestTurnAnchor ?? '', (node) => {
    const location = node?.location
    return location?.kind === 'turn' || location?.kind === 'step'
      ? location.turn.status === 'open' ? location.turn.start?.time : undefined
      : undefined
  })
  const latestTurnOpen = useChatNode(latestTurnAnchor ?? '', (node) => {
    const location = node?.location
    return (location?.kind === 'turn' || location?.kind === 'step') && location.turn.status === 'open'
  })
  const holding = !running && latestTurnOpen
  const seatProps = {
    nodeStore, useChatNode, useChatNodeBottom, useChatNodeProcess, usePresentation,
    useStore, actions, renderSlot, t, useGroupAction, deferCollapse,
    cwd, openFile, inspectCall, forkAt, loadImage, fileMentions,
  }
  const renderEntry = (entry: Entry): ReactElement => {
    switch (entry.kind) {
      case 'node':
        return <ChatNodeSeat {...seatProps} key={chatRenderKey(entry)} nodeKey={entry.key}
          {...entry.groupPart === undefined ? {} : { groupPart: entry.groupPart }} />
      case 'group':
        return <ChatGroupSeat {...seatProps} key={chatRenderKey(entry)} groupKey={entry.key}
          useChatGroup={useChatGroup} useGroupHeaderAction={useGroupHeaderAction} />
      default:
        return assertNever(entry)
    }
  }
  const rows: ReactElement[] = []
  for (const group of structure.groups) {
    const turn = group.window
    if (!window.enabled || turn === undefined) {
      for (const entry of group.entries) rows.push(renderEntry(entry))
      continue
    }
    const mounted = window.keep(turn.turn)
    rows.push(<div key={`window:${turn.turn}`} className={`${css.flowItem} ${css.windowMarker}`}
      data-chat-window-turn={turn.turn} data-chat-turn={mounted ? undefined : turn.turn}
      data-chat-window-placeholder={mounted ? undefined : ''}
      data-chat-node-key={mounted ? undefined : turn.anchorKey}
      data-chat-anchor-key={mounted ? undefined : turn.anchorKey}
      data-chat-flow-key={mounted ? undefined : turn.tailKey}
      style={mounted ? undefined : { height: window.height(turn) }} aria-hidden="true" />)
    if (mounted) for (const entry of group.entries) rows.push(renderEntry(entry))
  }
  // Transcript echoes open the running Turn and precede the status; steering
  // and Inbox echoes follow it, so the status stays on the running Turn's tail.
  // The first transcript echo opens the next Turn, whose first claim takes the
  // steering already pending ahead of it before that prompt; those echoes lead
  // the same Turn in claim order.
  const firstTranscript = pendingInputs.findIndex(isTranscriptEcho)
  const leadingRows: ReactElement[] = []
  const openingRows: ReactElement[] = []
  const pendingRows: ReactElement[] = []
  for (const [index, item] of pendingInputs.entries()) {
    const row = isLocalSubmission(item)
      ? <PendingSubmissionBubble key={item.requestId} submission={item}
        loadImage={loadImage} renderFactorySlot={renderFactorySlot} t={t} />
      : <PendingSteeringBubble key={item.id} content={item.content}
        loadImage={loadImage} renderFactorySlot={renderFactorySlot} t={t} />
    if (index <= firstTranscript) leadingRows.push(row)
    else if (isTranscriptEcho(item)) openingRows.push(row)
    else pendingRows.push(row)
  }
  const tail = entries.at(-1)
  const node = tail?.kind === 'node' ? nodeStore.get(tail.key) : undefined
  // An empty opening control follows the echoes that lead its Turn.
  // All rows share this keyed list so inserting the control keeps the echoes mounted.
  if (node?.kind === 'turn-process' && node.location.kind === 'turn'
    && node.location.turn.status === 'open' && node.location.turn.turn !== lastInputTurn) {
    rows.splice(rows.length - 1, 0, ...leadingRows.splice(0))
  }
  // Rows enter before the keyed status and echoes after it, so React never moves its DOM node. The
  // running bit and the Turn's end arrive separately: after the bit clears, an open latest Turn keeps
  // the status slot (hidden) until its actions row takes the slot in the same commit.
  return [
    ...rows, ...leadingRows, ...openingRows,
    ...running || holding ? [<RunningStatus key="running" startTime={runningStartTime} paused={disconnected}
      holding={holding} t={t} />] : [],
    ...pendingRows,
    ...window.enabled ? [<div key="window:end" className={`${css.flowItem} ${css.windowMarker}`}
      data-chat-window-end="" aria-hidden="true" />] : [],
  ]
})
