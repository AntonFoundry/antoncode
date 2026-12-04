/** English command copy owned by the `/btw` Host command. */
export const en = {
  description: 'Ask a side question without changing the main conversation',
  inputHint: '<question>',
  label: 'Side question',
  usage: 'Usage: /btw <question>',
  missingLlm: '`/btw` requires the llm service',
  unavailableRoute: 'No configured /btw model route is available. Configure a route or select inherit-parent fallback.',
  unavailableParentRoute: 'No configured /btw route is available and the parent has no model route.',
} as const
