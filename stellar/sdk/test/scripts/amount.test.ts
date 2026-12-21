import { describe, expect, it } from 'vitest'

import { unitsOf } from '../../scripts/amount.js'

describe('unitsOf', () => {
  it.each([
    ['100', 1_000_000_000n],
    ['1.5', 15_000_000n],
    ['0.0000001', 1n],
    ['12.3456789', 123_456_789n],
  ])('reads %s as a decimal amount of 7-decimal units', (text, units) => {
    expect(unitsOf(text)).toBe(units)
  })

  it('refuses more than 7 decimals', () => {
    expect(() => unitsOf('1.00000001')).toThrow('"1.00000001" has more than 7 decimals')
  })

  it.each(['', 'abc', '1,5', '-1', '1e3', '.5', '1.', '0'])('refuses %j, which is not a positive decimal number', (text) => {
    expect(() => unitsOf(text)).toThrow(`"${text}" is not a positive decimal number`)
  })
})
