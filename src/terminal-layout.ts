type Pane =
  | { type: 'terminal'; handle: string; leafId: string; connected: boolean }
  | { type: 'pane-split'; first: Pane; second: Pane }

type Group = {
  type: 'group'
  activeTabId: string | null
  tabs: { tabId: string; activeLeafId: string; panes: Pane }[]
}

type Layout = Group | { type: 'split'; first: Layout; second: Layout }

function findPane(pane: Pane, leafId: string): string | null {
  if (pane.type === 'pane-split') {
    return findPane(pane.first, leafId) ?? findPane(pane.second, leafId)
  }
  return pane.leafId === leafId && pane.connected ? pane.handle : null
}

/** Reads the active tab and the active pane within it from Orca's CLI layout. */
export function activeTerminalFromLayout(response: {
  ok: boolean
  result?: { visualLayouts?: { root: Layout }[] }
}): string | null {
  const layouts = response.result?.visualLayouts
  if (!response.ok || layouts?.length !== 1) return null

  const { root } = layouts[0]
  // The CLI reports a selected tab per group, but omits which group has focus.
  if (root.type !== 'group') return null

  const tab = root.tabs.find(({ tabId }) => tabId === root.activeTabId)
  return tab ? findPane(tab.panes, tab.activeLeafId) : null
}
