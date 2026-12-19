// Match requested output quantities, not arbitrary numbers in an object's description.
const small = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const tens = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const wordNumber = `a hundred|one hundred|(?:${tens.join('|')})(?:[ -](?:${small.slice(1, 10).join('|')}))?|${small.join('|')}`;
const quantity = `(?:-?\\d[\\d,]*(?:\\.\\d+)?|${wordNumber})`;
const outputs = '(?:iterations?|variations?|variants?|versions?|models?|designs?|options?|renders?|times)';

function toNumber(value: string): number {
  if (/^-?\d/.test(value)) return Number(value.replaceAll(',', ''));
  if (value.endsWith('hundred')) return 100;
  const parts = value.split(/[ -]/);
  const units = small.indexOf(parts[0]);
  return units >= 0 ? units : (tens.indexOf(parts[0]) + 2) * 10 + (small.indexOf(parts[1]) > 0 ? small.indexOf(parts[1]) : 0);
}

/** Ambiguous quantities ask the person rather than choosing a guessed total. */
export function autoBatchIterations(prompt: string): number | null {
  const text = prompt.trim().toLowerCase();
  const counts = new Set<number>();
  const patterns = [
    new RegExp(`^(${quantity})\\s*\\|`, 'g'),
    new RegExp(`(?<![\\w.-])(${quantity})\\s+${outputs}\\b`, 'g'),
    new RegExp(`\\b${outputs}\\s*[:=]\\s*(${quantity})\\b`, 'g'),
    // A quantity at the beginning or after a request verb: "five brass robots".
    new RegExp(`(?:^|\\b(?:create|generate|make|render|produce|give me|i want|i need|batch of)\\s+)(${quantity})\\s+(?!steps?\\b|arms?\\b|legs?\\b|eyes?\\b|pixels?\\b|mm\\b|cm\\b|inches?\\b|different angles?\\b)[a-z]`, 'g'),
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) counts.add(toNumber(match[1]));
  }
  if (counts.size > 0) {
    for (const match of text.matchAll(new RegExp(`\\b(?:and|plus)\\s+(${quantity})\\s+(?!arms?\\b|legs?\\b|eyes?\\b)[a-z]`, 'g'))) counts.add(toNumber(match[1]));
  }
  return counts.size === 1 ? [...counts][0] : null;
}

export function validAutoBatchIterations(value: string): number | null {
  if (!/^\d+$/.test(value.trim())) return null;
  const count = Number(value);
  return Number.isInteger(count) && count >= 1 && count <= 10000 ? count : null;
}
