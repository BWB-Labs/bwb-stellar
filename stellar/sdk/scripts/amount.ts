/**
 * A positive decimal amount ("1.5") in units of `decimals` decimals (15_000_000n for 7).
 * Throws on anything else, and on more decimals than the unit holds.
 */
export function unitsOf(text: string, decimals = 7): bigint {
  const [, whole, fraction = ''] = /^(\d+)(?:\.(\d+))?$/.exec(text) ?? []
  if (whole === undefined) throw new Error(`"${text}" is not a positive decimal number`)
  if (fraction.length > decimals) throw new Error(`"${text}" has more than ${decimals} decimals`)
  const units = BigInt(whole + fraction.padEnd(decimals, '0'))
  if (units === 0n) throw new Error(`"${text}" is not a positive decimal number`)
  return units
}
