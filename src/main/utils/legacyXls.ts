const compoundFileHeader = Buffer.from('d0cf11e0a1b11ae1', 'hex')

/** Returns null when the bytes do not identify a readable BIFF workbook. */
export async function tryExtractLegacyXlsText(bytes: Uint8Array): Promise<string | null> {
  // Excel 5–2003 uses a compound file. Earlier workbooks start with a raw BIFF BOF record.
  const rawBiff = bytes[0] === 0x09 && [0x00, 0x02, 0x04, 0x08].includes(bytes[1])
  if (!rawBiff && !Buffer.from(bytes.subarray(0, 8)).equals(compoundFileHeader)) return null

  // The full build includes the code pages used by pre-Unicode workbooks.
  const { default: xlsx } = await import('@e965/xlsx/dist/xlsx.full.min.js')
  let workbook
  try {
    workbook = xlsx.read(bytes, { type: 'array' })
  } catch {
    // Word and PowerPoint files also use the compound header. Let the original reader inspect them.
    return null
  }
  return workbook.SheetNames.flatMap((name) => {
    const rows = xlsx.utils.sheet_to_csv(workbook.Sheets[name], { blankrows: false })
    return rows ? [`${name}\n${rows}`] : []
  }).join('\n\n')
}
