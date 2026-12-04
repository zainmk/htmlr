import { Extension, type Editor } from '@tiptap/react'
import { ListItem, TaskItem } from '@tiptap/extension-list'
import { Fragment, type Node as ProseMirrorNode, type ResolvedPos, type Schema } from '@tiptap/pm/model'
import { NodeSelection, Plugin, PluginKey, TextSelection, type EditorState, type Selection, type Transaction } from '@tiptap/pm/state'

/** Tab and Shift+Tab: they move one line, and they never leave the note.
 *
 *  TipTap binds them only inside list items, to commands that move a point together with every
 *  sub-point under it — and that hand the key back when they can't move it (the first sub-point
 *  under another, a line outside any list), at which point the browser moves focus out of the note,
 *  often up into Chrome's own tabs. Here the keys move just the line the cursor is on, as in Google
 *  Docs or Word: the sub-points under it stay exactly where they are on screen. And the keys are
 *  always kept, whether or not the line can move.
 *
 *  Keeping sub-points in place as their line moves out leaves them two levels in from the line above
 *  them, which nested lists can't say on their own. A gap item stands in for the missing level: a
 *  list item flagged data-htmlr-gap, with no bullet and an always-empty, hidden line. Every list
 *  command treats it as an ordinary item, so nothing else needs to know about it. Once it's no longer
 *  needed — a line moved in beside it, the sub-points under it gone, the cursor in its hidden line —
 *  it's folded away or turned back into an ordinary visible item (see gapFix). */

const ITEM_TYPES = ['listItem', 'taskItem'] as const
const LIST_TYPES = new Set(['bulletList', 'orderedList', 'taskList'])
/** How many levels in Tab can take a line. */
const MAX_DEPTH = 10

const isList = (node: ProseMirrorNode) => LIST_TYPES.has(node.type.name)
const isItem = (node: ProseMirrorNode) => (ITEM_TYPES as readonly string[]).includes(node.type.name)
const isGap = (node: ProseMirrorNode) => node.type.name === 'listItem' && node.attrs.gap === true

function childrenOf(node: ProseMirrorNode): ProseMirrorNode[] {
  const children: ProseMirrorNode[] = []
  node.forEach(child => { children.push(child) })
  return children
}

/** Appends blocks to an item's content, folding a list into the list just before it when they're
 *  the same kind, so moving lines around doesn't leave a trail of separate one-item lists. */
function appendBlocks(content: readonly ProseMirrorNode[], blocks: readonly ProseMirrorNode[]): ProseMirrorNode[] {
  const out = [...content]
  for (const block of blocks) {
    const last = out[out.length - 1]
    if (last && isList(block) && last.type === block.type) out[out.length - 1] = last.copy(last.content.append(block.content))
    else out.push(block)
  }
  return out
}

/** An item's own line (its first paragraph, and anything else before its first sub-list) and its
 *  sub-lists. Null when something other than a list follows the sub-lists — an arrangement the
 *  one-line moves don't try to take apart. */
function splitItem(item: ProseMirrorNode): { own: ProseMirrorNode[]; children: ProseMirrorNode[] } | null {
  const nodes = childrenOf(item)
  const first = nodes.findIndex((node, i) => i > 0 && isList(node))
  if (first === -1) return { own: nodes, children: [] }
  const children = nodes.slice(first)
  return children.every(isList) ? { own: nodes.slice(0, first), children } : null
}

/** Sub-lists held one level further in than the line above them, by a gap item in place of the line between. */
function gapList(schema: Schema, lists: ProseMirrorNode[]): ProseMirrorNode {
  const { bulletList, listItem, paragraph } = schema.nodes
  return bulletList.create(null, listItem.create({ gap: true }, [paragraph.create(), ...lists]))
}

/** Replaces a stretch of the note with rebuilt nodes, keeping the cursor or selection on the same
 *  text. The rebuilt nodes reuse the original lines, so each end of the selection is found again by
 *  its line — a plain replace would move anything inside the stretch to its edge. */
function replaceKeepingSelection(tr: Transaction, from: number, to: number, nodes: ProseMirrorNode[]): void {
  const { selection } = tr
  const locate = (pos: number) => {
    if (pos <= from || pos >= to) return null
    const $pos = tr.doc.resolve(pos)
    return $pos.parent.isTextblock ? { line: $pos.parent, offset: $pos.parentOffset } : null
  }
  const anchor = locate(selection.anchor)
  const head = locate(selection.head)
  const stepsBefore = tr.steps.length
  tr.replaceWith(from, to, nodes)
  if (!anchor && !head) return

  const size = nodes.reduce((sum, node) => sum + node.nodeSize, 0)
  const find = (spot: ReturnType<typeof locate>, original: number): number => {
    let found = -1
    if (spot) {
      tr.doc.nodesBetween(from, from + size, (node, pos) => {
        if (found !== -1) return false
        if (node === spot.line) found = pos + 1 + spot.offset
        return found === -1
      })
    }
    return found !== -1 ? found : tr.mapping.slice(stepsBefore).map(original)
  }
  const newAnchor = find(anchor, selection.anchor)
  const newHead = find(head, selection.head)
  if (selection instanceof NodeSelection) {
    try {
      tr.setSelection(NodeSelection.create(tr.doc, Math.min(newAnchor, newHead)))
      return
    } catch {
      // not a selectable node there any more: fall back to a text selection
    }
  }
  tr.setSelection(TextSelection.between(tr.doc.resolve(newAnchor), tr.doc.resolve(newHead)))
}

interface Line {
  $from: ResolvedPos
  /** Depth of the list item the line belongs to. */
  depth: number
  item: ProseMirrorNode
  list: ProseMirrorNode
  /** The item's position among its list's items. */
  index: number
}

/** The list line the cursor (or a selection within one line) is on: the first paragraph of a list item. */
function lineAt(state: EditorState): Line | null {
  const { $from, $to } = state.selection
  if (!$from.sameParent($to) || !$from.parent.isTextblock) return null
  const depth = $from.depth - 1
  if (depth < 1) return null
  const item = $from.node(depth)
  if (!isItem(item) || $from.index(depth) !== 0) return null
  return { $from, depth, item, list: $from.node(depth - 1), index: $from.index(depth - 1) }
}

/** Tab: the line goes under the line above it. Its sub-points stay at their level, so they follow it
 *  as lines at its new level, under the same line it went under. The first line at its level, with
 *  nothing above to go under, goes in all the same, below a gap. */
function indentLine(state: EditorState, { $from, depth, item, list, index }: Line): Transaction | null {
  const parts = splitItem(item)
  if (!parts) return null
  let own = parts.own
  let children = parts.children
  const gap = children[0]?.firstChild
  if (gap && isGap(gap)) {
    // Sub-points held a level further in than this line: at its new level, it's the line they hang
    // from again. Taking them here, rather than leaving the gap to be folded away afterwards, lets
    // whatever came after the gap rejoin the list it was split from — numbering included.
    own = appendBlocks(own, childrenOf(gap).slice(1))
    const others = childrenOf(children[0]).slice(1)
    children = [...(others.length ? [children[0].copy(Fragment.fromArray(others))] : []), ...children.slice(1)]
  }
  const moved = item.copy(Fragment.fromArray(own))
  const tr = state.tr

  if (index === 0) {
    const { listItem, paragraph } = state.schema.nodes
    // A checklist can only hold tasks, so it can't hold a gap.
    if (!list.type.contentMatch.matchType(listItem)) return null
    const gap = listItem.create({ gap: true }, [paragraph.create(), ...appendBlocks([list.type.create(null, moved)], children)])
    gap.check()
    replaceKeepingSelection(tr, $from.before(depth), $from.after(depth), [gap])
    return tr
  }

  const above = list.child(index - 1)
  const content = appendBlocks(childrenOf(above), [list.type.create(null, moved), ...children])
  const rebuilt = above.copy(Fragment.fromArray(content))
  rebuilt.check()
  replaceKeepingSelection(tr, $from.posAtIndex(index - 1, depth - 1), $from.after(depth), [rebuilt])
  return tr
}

/** Shift+Tab: the line comes out a level, to follow the line it was under. Lines after it in its list
 *  stay at their level, so they become its sub-points; its own sub-points stay at their level too,
 *  held there by a gap item. */
function outdentLine(state: EditorState, { $from, depth, item, list, index }: Line): Transaction | null {
  const parts = splitItem(item)
  if (!parts) return null
  const { schema } = state
  const siblings = childrenOf(list)
  const listOf = (items: ProseMirrorNode[]) => (items.length ? [list.copy(Fragment.fromArray(items))] : [])
  const before = listOf(siblings.slice(0, index))
  const after = listOf(siblings.slice(index + 1))
  const kept = parts.children.length ? [gapList(schema, parts.children)] : []

  let from: number, to: number, nodes: ProseMirrorNode[]
  const parent = $from.node(depth - 2)
  if (depth >= 2 && isItem(parent)) {
    // Out to the list the line above it is in. Anything else that was under that line after this
    // list comes along too, as it's below this line on screen.
    const outer = $from.node(depth - 3)
    const parentContent = childrenOf(parent)
    const listIndex = $from.index(depth - 2)
    const moved = item.copy(Fragment.fromArray(appendBlocks(parts.own, [...kept, ...after, ...parentContent.slice(listIndex + 1)])))
    const remaining = parent.copy(Fragment.fromArray([...parentContent.slice(0, listIndex), ...before]))
    if (outer.type.contentMatch.matchType(item.type)) {
      nodes = [remaining, moved]
      from = $from.before(depth - 2)
      to = $from.after(depth - 2)
    } else {
      // A task coming out among bullets (or a bullet among tasks) stays what it is, in a list of its
      // own kind between the two halves of the outer list.
      const outerItems = childrenOf(outer)
      const outerIndex = $from.index(depth - 3)
      const rest = outerItems.slice(outerIndex + 1)
      nodes = [
        outer.copy(Fragment.fromArray([...outerItems.slice(0, outerIndex), remaining])),
        list.type.create(null, moved),
        ...(rest.length ? [outer.copy(Fragment.fromArray(rest))] : []),
      ]
      from = $from.before(depth - 3)
      to = $from.after(depth - 3)
    }
  } else {
    // Out of the list altogether: the line becomes ordinary text, splitting the list around it.
    nodes = appendBlocks([], [...before, ...parts.own, ...kept, ...after])
    from = $from.before(depth - 1)
    to = $from.after(depth - 1)
  }
  for (const node of nodes) node.check()
  const tr = state.tr
  replaceKeepingSelection(tr, from, to, nodes)
  return tr
}

function listDepth(line: Line): number {
  let lists = 0
  for (let d = line.depth - 1; d > 0; d--) if (isList(line.$from.node(d))) lists++
  return lists
}

function moveLine(editor: Editor, direction: 'in' | 'out'): true {
  const { state } = editor
  const line = lineAt(state)
  // Deep enough: a line held down on Tab stops here rather than marching off the side of the note.
  if (line && direction === 'in' && listDepth(line) >= MAX_DEPTH) return true
  if (line) {
    try {
      const tr = direction === 'in' ? indentLine(state, line) : outdentLine(state, line)
      if (tr) {
        editor.view.dispatch(tr.scrollIntoView())
        return true
      }
    } catch (err) {
      console.error('htmlr: moving the line failed; moving it with its sub-points instead', err)
    }
  }
  // Several lines selected, or an item laid out in a way the one-line moves leave alone: the usual
  // list commands, which move whole items, sub-points included.
  for (const type of ITEM_TYPES) {
    if (direction === 'in' ? editor.commands.sinkListItem(type) : editor.commands.liftListItem(type)) break
  }
  return true
}

type Fix = (tr: Transaction) => void

/** What, if anything, a gap item needs: to become an ordinary item, to go, or to hand its sub-lists
 *  to the line above it at its level. Every fix leaves the note looking as it did. */
function fixForGap(doc: ProseMirrorNode, gap: ProseMirrorNode, pos: number): Fix | null {
  const show: Fix = tr => { tr.setNodeMarkup(pos, undefined, { ...gap.attrs, gap: false }) }
  const [line, ...rest] = childrenOf(gap)
  // Something was put on its line, or under it that isn't a list: it's a real item now.
  if (line.content.size > 0 || !rest.every(isList)) return show

  const $pos = doc.resolve(pos)
  const list = $pos.parent
  if (rest.length === 0) {
    // Nothing left under it to hold in place.
    if (list.childCount > 1) return tr => { tr.delete(pos, pos + gap.nodeSize) }
    const listPos = $pos.before()
    if (doc.resolve(listPos).parent.childCount > 1) return tr => { tr.delete(listPos, listPos + list.nodeSize) }
    return show
  }

  const index = $pos.index()
  if (index > 0) {
    // A line just above it at its level: the sub-points can hang from that, as they look to anyway.
    const prev = list.child(index - 1)
    const merged = prev.copy(Fragment.fromArray(appendBlocks(childrenOf(prev), rest)))
    return tr => replaceKeepingSelection(tr, pos - prev.nodeSize, pos + gap.nodeSize, [merged])
  }
  // The same, when that line ends a separate list right before this one. With the gap gone, the
  // lists either side of it were only apart because of it: they're one list again (which, for a
  // numbered list, carries the numbering on as it did before the gap split it).
  const listPos = $pos.before()
  const $list = doc.resolve(listPos)
  const parent = $list.parent
  const listIndex = $list.index()
  const prevList = listIndex > 0 ? parent.child(listIndex - 1) : null
  if (prevList && isList(prevList)) {
    const last = prevList.lastChild!
    const merged = last.copy(Fragment.fromArray(appendBlocks(childrenOf(last), rest)))
    const others = childrenOf(list).slice(1)
    const next = listIndex + 1 < parent.childCount ? parent.child(listIndex + 1) : null
    const joinNext = next !== null && isList(next)
    const nodes = appendBlocks([], [
      prevList.copy(prevList.content.replaceChild(prevList.childCount - 1, merged)),
      ...(others.length ? [list.copy(Fragment.fromArray(others))] : []),
      ...(joinNext ? [next] : []),
    ])
    const end = listPos + list.nodeSize + (joinNext ? next.nodeSize : 0)
    return tr => replaceKeepingSelection(tr, listPos - prevList.nodeSize, end, nodes)
  }
  return null
}

function gapFix(doc: ProseMirrorNode, selection: Selection, scanDoc: boolean): Fix | null {
  // The cursor got into a gap's hidden line (undo, a deletion next to it): show the line, so the
  // cursor and whatever's typed there are visible.
  for (const $pos of [selection.$from, selection.$to]) {
    const depth = $pos.depth - 1
    if (depth > 0 && isGap($pos.node(depth)) && $pos.index(depth) === 0) {
      const pos = $pos.before(depth)
      const gap = $pos.node(depth)
      return tr => { tr.setNodeMarkup(pos, undefined, { ...gap.attrs, gap: false }) }
    }
  }
  if (!scanDoc) return null
  let fix: Fix | null = null
  doc.descendants((node, pos) => {
    if (fix || node.isTextblock || node.isLeaf) return false
    if (isGap(node)) fix = fixForGap(doc, node, pos)
    return !fix
  })
  return fix
}

const gapPlugin = new Plugin({
  key: new PluginKey('listGaps'),
  appendTransaction(transactions, _oldState, state) {
    const docChanged = transactions.some(tr => tr.docChanged)
    if (!docChanged && !transactions.some(tr => tr.selectionSet)) return null
    let tr: Transaction | null = null
    // One fix at a time, each looked for afresh: every fix removes or un-flags a gap, so this ends.
    for (let pass = 0; pass < 100; pass++) {
      const fix = gapFix(tr?.doc ?? state.doc, tr?.selection ?? state.selection, docChanged)
      if (!fix) break
      tr ??= state.tr
      fix(tr)
    }
    return tr
  },
})

/** The list item, able to be a gap, and without TipTap's Tab bindings (ListIndent's take their place). */
export const IndentableListItem = ListItem.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      gap: {
        default: false,
        keepOnSplit: false,
        parseHTML: (element: HTMLElement) => element.hasAttribute('data-htmlr-gap'),
        renderHTML: (attributes: Record<string, unknown>) => (attributes.gap ? { 'data-htmlr-gap': 'true' } : {}),
      },
    }
  },
  addKeyboardShortcuts() {
    const shortcuts = { ...this.parent?.() }
    delete shortcuts.Tab
    delete shortcuts['Shift-Tab']
    return shortcuts
  },
})

/** The task item, without TipTap's Tab bindings. */
export const IndentableTaskItem = TaskItem.extend({
  addKeyboardShortcuts() {
    const shortcuts = { ...this.parent?.() }
    delete shortcuts.Tab
    delete shortcuts['Shift-Tab']
    return shortcuts
  },
})

export const ListIndent = Extension.create({
  name: 'listIndent',
  // After the code block's own Tab handling (priority 100), which indents code; nothing else wants
  // the key, and this always keeps it, so Tab never reaches the browser.
  priority: 50,

  addKeyboardShortcuts() {
    return {
      Tab: () => moveLine(this.editor, 'in'),
      'Shift-Tab': () => moveLine(this.editor, 'out'),
    }
  },

  addProseMirrorPlugins() {
    return [gapPlugin]
  },
})
