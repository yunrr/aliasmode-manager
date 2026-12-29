export function renameBindingGroup(
  bindings: { group?: string }[], from: string, to: string,
): 'renamed' | 'unchanged' | 'NOT_FOUND' | 'GROUP_DUPLICATE' {
  const matches = bindings.filter((binding) => binding.group === from)
  if (matches.length === 0) return 'NOT_FOUND'
  if (from === to) return 'unchanged'
  if (bindings.some((binding) => binding.group === to)) return 'GROUP_DUPLICATE'
  for (const binding of matches) binding.group = to
  return 'renamed'
}
