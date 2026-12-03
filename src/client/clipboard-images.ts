import { imageMimeTypeForPath } from '../shared/path.ts'

const DATA_IMAGE_SRC_REGEX = /<img\b[^>]*\bsrc=["'](data:image\/([a-zA-Z0-9+.-]+);base64,([A-Za-z0-9+/=\s]+))["'][^>]*>/gi

function extensionForSubtype(subtype: string): string {
  const clean = subtype.toLowerCase()
  switch (clean) {
    case 'png': return '.png'
    case 'jpeg':
    case 'jpg': return '.jpg'
    case 'gif': return '.gif'
    case 'webp': return '.webp'
    case 'avif': return '.avif'
    case 'svg+xml': return '.svg'
    default: return ''
  }
}

function decodeBase64ToBytes(rawBase64: string): Uint8Array | undefined {
  const cleaned = rawBase64.replace(/\s+/g, '')
  if (cleaned === '' || typeof atob !== 'function') return undefined
  let binary: string
  try {
    binary = atob(cleaned)
  } catch (_invalidBase64) {
    return undefined
  }
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

/** Minimal structural interface satisfied by browser `DataTransfer` payloads. */
export interface ClipboardDataLike {
  readonly items?: ArrayLike<{
    readonly kind: string
    readonly type: string
    getAsFile(): File | null
  }> | null
  readonly files?: ArrayLike<File> | null
  getData(format: string): string
}

/**
 * Extract pasted or dropped image files from a browser `DataTransfer`.
 * Checks `items` (`kind === 'file'`), `files`, and standalone `<img src="data:image/...;base64,...">` in `text/html`.
 * @param dataTransfer - clipboard or drag `DataTransfer` payload.
 * @returns ordered, deduplicated list of image `File` objects.
 */
export function extractClipboardImages(dataTransfer: ClipboardDataLike | null | undefined): File[] {
  if (dataTransfer == null) return []

  const results: File[] = []
  const seen = new Set<string>()

  const addFile = (file: File | null | undefined) => {
    if (file == null || file.size === 0) return
    const isImageMime = file.type.toLowerCase().startsWith('image/')
    const isImageExt = imageMimeTypeForPath(file.name) !== undefined
    if (!isImageMime && !isImageExt) return
    const key = `${file.name}:${file.size}:${file.type}:${file.lastModified}`
    if (seen.has(key)) return
    seen.add(key)
    results.push(file)
  }

  if (dataTransfer.items != null) {
    for (let i = 0; i < dataTransfer.items.length; i += 1) {
      const item = dataTransfer.items[i]
      if (item !== undefined && item.kind === 'file') {
        addFile(item.getAsFile())
      }
    }
  }

  if (dataTransfer.files != null) {
    for (let i = 0; i < dataTransfer.files.length; i += 1) {
      addFile(dataTransfer.files[i])
    }
  }

  if (results.length > 0) return results

  // Fallback for rich-text/office clipboards that copy a standalone `data:image/...;base64,...` without file items.
  // Skip when `text/plain` carries non-empty text so mixed text+icon HTML pastes never lose the copied text.
  let plainText = ''
  try {
    plainText = dataTransfer.getData('text/plain')
  } catch (_unavailablePlainText) {
    plainText = ''
  }
  if (plainText.trim() !== '') return results

  let html = ''
  try {
    html = dataTransfer.getData('text/html')
  } catch (_unavailableHtmlData) {
    html = ''
  }
  if (html !== '' && html.includes('data:image/')) {
    DATA_IMAGE_SRC_REGEX.lastIndex = 0
    let match: RegExpExecArray | null
    let idx = 1
    while ((match = DATA_IMAGE_SRC_REGEX.exec(html)) !== null) {
      const subtype = match[2] ?? ''
      const b64 = match[3] ?? ''
      const ext = extensionForSubtype(subtype)
      if (ext === '') continue
      const bytes = decodeBase64ToBytes(b64)
      if (bytes === undefined || bytes.byteLength === 0) continue
      const mimeType = `image/${subtype.toLowerCase()}`
      const copy = new Uint8Array(bytes.byteLength)
      copy.set(bytes)
      results.push(new File([copy], `pasted-image-${idx}${ext}`, { type: mimeType }))
      idx += 1
    }
  }

  return results
}
