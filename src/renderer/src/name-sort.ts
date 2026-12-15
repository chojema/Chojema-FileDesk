// Use the same Latin-before-Hangul order regardless of the system language.
export const names = new Intl.Collator('en-US', { numeric: true, sensitivity: 'base' })

// Map Explorer's common ASCII symbols onto the collator's own punctuation
// order. This keeps numeric runs and Unicode text intact for comparison.
const symbols = [...'!#$%&(),.;@[]^_`{}~+=']
const ordered = [...symbols].sort(names.compare)
const replacements = new Map(symbols.map((symbol, i) => [symbol, ordered[i]]))
const punctuation = /[!#$%&(),.;@\[\]^_`{}~+=]/g

export function nameSortKey(name: string): string {
  return name.replace(punctuation, symbol => replacements.get(symbol)!)
}
