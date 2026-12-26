import type { BindingMovePosition } from './contracts.js'

// null means an unknown ID; the original array means the order was already correct.
export function moveBindingOrder<T extends { id: string }>(
  items: T[],
  bindingId: string,
  anchorId: string,
  position: BindingMovePosition,
): T[] | null {
  const from = items.findIndex(({ id }) => id === bindingId)
  const anchor = items.findIndex(({ id }) => id === anchorId)
  const item = items[from]
  if (!item || anchor < 0) return null
  if (from === anchor) return items

  const target = anchor - Number(from < anchor) + Number(position === 'after')
  if (from === target) return items

  const reordered = items.slice()
  reordered.splice(from, 1)
  reordered.splice(target, 0, item)
  return reordered
}
