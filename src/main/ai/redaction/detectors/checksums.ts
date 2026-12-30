export function passesLuhnCheck(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19 || /^(\d)\1+$/.test(digits)) return false
  let sum = 0
  let shouldDouble = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = digits.charCodeAt(i) - 48
    if (digit < 0 || digit > 9) return false
    if (shouldDouble) {
      digit *= 2
      if (digit > 9) digit -= 9
    }
    sum += digit
    shouldDouble = !shouldDouble
  }
  return sum % 10 === 0
}

// ISO 13616 moves the country and check digits to the end before the mod-97 test.
export function isValidIban(value: string): boolean {
  const compact = value.replaceAll(' ', '').toUpperCase()
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(compact)) return false
  const checkDigits = Number(compact.slice(2, 4))
  if (checkDigits < 2 || checkDigits > 98) return false
  let remainder = 0
  for (const char of compact.slice(4) + compact.slice(0, 4)) {
    const digit = Number.parseInt(char, 36)
    remainder = (remainder * (digit < 10 ? 10 : 100) + digit) % 97
  }
  return remainder === 1
}

const CREDIT_ALPHABET = '0123456789ABCDEFGHJKLMNPQRTUWXY'

// GB 32100 weights each of the first 17 symbols by successive powers of three.
export function isValidCreditCode(value: string): boolean {
  if (value.length !== 18) return false
  let sum = 0
  for (let i = 0; i < 17; i++) {
    const index = CREDIT_ALPHABET.indexOf(value[i])
    if (index < 0) return false
    sum += index * 3 ** i
  }
  return CREDIT_ALPHABET[(31 - (sum % 31)) % 31] === value[17]
}
