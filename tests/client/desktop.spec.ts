import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  basenameOfLocalPath,
  canNativeSaveAs,
  extractDroppedLocalFolder,
  hasDirectoryPicker,
  isDesktopApp,
  isDesktopScheme,
  pickLocalDirectory,
  saveReferenceFile,
  type DshDesktopWindowLike,
} from '../../src/client/desktop.ts'

describe('desktop client bridges', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('detects DSH Desktop scheme and preload APIs', () => {
    expect(isDesktopScheme({ location: { protocol: 'http:' } })).toBe(false)
    expect(isDesktopApp({ location: { protocol: 'http:' } })).toBe(false)
    expect(isDesktopScheme({ location: { protocol: 'dsh-app:' } })).toBe(true)
    expect(isDesktopApp({ location: { protocol: 'dsh-app:' } })).toBe(true)
    expect(isDesktopApp({ location: { protocol: 'http:' }, dshDesktop: { protocolVersion: 1 } })).toBe(true)
  })

  it('extracts folder display names across POSIX and Windows paths', () => {
    expect(basenameOfLocalPath('/Users/alice/Documents/Vault/')).toBe('Vault')
    expect(basenameOfLocalPath('/home/notes ')).toBe('notes ')
    expect(basenameOfLocalPath('C:\\Users\\Alice\\My Notes\\')).toBe('My Notes')
    expect(basenameOfLocalPath('C:\\')).toBe('')
    expect(basenameOfLocalPath('/')).toBe('')
  })

  it('prefers Desktop __DSH_DIRECTORY_PICKER__ over Web uiWorkspace.pickDirectory', async () => {
    const desktopPick = vi.fn(async () => '/Users/alice/Vault')
    const webPick = vi.fn(async () => '/fallback/path')
    const desktopWin: DshDesktopWindowLike = {
      location: { protocol: 'dsh-app:' },
      __DSH_DIRECTORY_PICKER__: { pick: desktopPick },
    }

    expect(hasDirectoryPicker({ pickDirectory: webPick }, desktopWin)).toBe(true)
    expect(await pickLocalDirectory({ pickDirectory: webPick }, desktopWin)).toBe('/Users/alice/Vault')
    expect(desktopPick).toHaveBeenCalledTimes(1)
    expect(webPick).not.toHaveBeenCalled()

    // Web fallback when Desktop preload picker is absent
    expect(hasDirectoryPicker({ pickDirectory: webPick }, { location: { protocol: 'http:' } })).toBe(true)
    expect(await pickLocalDirectory({ pickDirectory: webPick }, { location: { protocol: 'http:' } })).toBe('/fallback/path')
    expect(webPick).toHaveBeenCalledTimes(1)

    // Graceful null when neither picker is available
    expect(hasDirectoryPicker(undefined, { location: { protocol: 'http:' } })).toBe(false)
    expect(await pickLocalDirectory(undefined, { location: { protocol: 'http:' } })).toBeNull()
  })

  it('browses Host directories on Web even when the native method is present', async () => {
    const listing = { path: 'D:\\资料', entries: [], crumbs: [], truncated: false }
    const listDirectory = vi.fn(async () => listing)
    const pickDirectory = vi.fn(async () => null)
    const signal = new AbortController().signal
    expect(hasDirectoryPicker({ listDirectory })).toBe(true)
    expect(await pickLocalDirectory({ listDirectory, pickDirectory }, {}, listing.path, signal)).toBe(listing)
    expect(listDirectory).toHaveBeenCalledWith(listing.path, signal)
    expect(pickDirectory).not.toHaveBeenCalled()

    const win = { __DSH_DIRECTORY_PICKER__: { pick: pickDirectory } }
    expect(await pickLocalDirectory({ listDirectory }, win)).toBeNull()
    expect(listDirectory).toHaveBeenCalledTimes(1)
  })

  it('only falls back to the Host chooser for a native-only capability and respects cancellation', async () => {
    const native = { rpcError: { code: 'directory-picker/unavailable', details: { capability: 'native' } } }
    const pickDirectory = vi.fn(async () => '/host/docs')
    const listDirectory = vi.fn().mockRejectedValue(native)
    const workspace = { listDirectory, pickDirectory }
    expect(await pickLocalDirectory(workspace)).toBe('/host/docs')

    const denied = { rpcError: { code: 'directory-picker/unreadable' } }
    listDirectory.mockRejectedValueOnce(denied)
    await expect(pickLocalDirectory(workspace)).rejects.toBe(denied)

    const controller = new AbortController()
    const pending = pickLocalDirectory(workspace, {}, undefined, controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(pickDirectory).toHaveBeenCalledTimes(1)
  })

  it('detects dropped local folders in Desktop via __DSH_HOST_PATHS__ and ignores regular files', () => {
    const fakeFolder = { name: 'TeamDocs' } as File
    const fakePdf = { name: 'report.pdf' } as File
    const desktopWin: DshDesktopWindowLike = {
      location: { protocol: 'dsh-app:' },
      __DSH_HOST_PATHS__: {
        pathFor: (file: File) => (file === fakeFolder ? 'D:\\Work\\TeamDocs' : 'D:\\Work\\report.pdf'),
      },
    }

    const folderDrop = extractDroppedLocalFolder({
      items: [{
        kind: 'file',
        webkitGetAsEntry: () => ({ isDirectory: true, name: 'TeamDocs' }),
        getAsFile: () => fakeFolder,
      }],
      files: [fakeFolder],
    }, desktopWin)
    expect(folderDrop).toEqual({ rootPath: 'D:\\Work\\TeamDocs', name: 'TeamDocs' })
    expect(extractDroppedLocalFolder({
      items: [{ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }), getAsFile: () => fakeFolder }],
    }, { __DSH_HOST_PATHS__: { pathFor: () => '/home/notes ' } })).toEqual({
      rootPath: '/home/notes ', name: 'notes ',
    })

    // Regular file drop returns null so upload flow runs normally
    const fileDrop = extractDroppedLocalFolder({
      items: [{
        kind: 'file',
        webkitGetAsEntry: () => ({ isDirectory: false, name: 'report.pdf' }),
        getAsFile: () => fakePdf,
      }],
      files: [fakePdf],
    }, desktopWin)
    expect(fileDrop).toBeNull()

    // Web without __DSH_HOST_PATHS__ returns null
    expect(extractDroppedLocalFolder({
      items: [{
        kind: 'file',
        webkitGetAsEntry: () => ({ isDirectory: true, name: 'TeamDocs' }),
        getAsFile: () => fakeFolder,
      }],
    }, { location: { protocol: 'http:' } })).toBeNull()
  })

  it('saves reference files via ctx.fileActions Save As when available', async () => {
    const saveMock = vi.fn(async (source: { url: string; name?: string; read?: (s: AbortSignal) => Promise<Blob> }, mode: string) => {
      expect(mode).toBe('saveAs')
      expect(source.name).toBe('spec.pdf')
      expect(source.url).toBe('dsh-app://app/api/oh-my-knowledge/source?kbId=kb_1&path=spec.pdf&download=1')
      const blob = await source.read!(new AbortController().signal)
      expect(await blob.text()).toBe('%PDF-1.7')
      return { status: 'saved' as const, path: '/Users/alice/Downloads/spec.pdf' }
    })
    const fetchMock = vi.fn(async () => new Response('%PDF-1.7', {
      status: 200,
      headers: { 'content-type': 'application/pdf' },
    })) satisfies Partial<typeof fetch>

    expect(canNativeSaveAs({ canSaveAs: true, save: saveMock }, { location: { protocol: 'dsh-app:' } })).toBe(true)

    const result = await saveReferenceFile({
      url: '/api/oh-my-knowledge/source?kbId=kb_1&path=spec.pdf&download=1',
      filename: 'spec.pdf',
      mediaType: 'application/pdf',
      fileActions: { canSaveAs: true, save: saveMock },
      win: { location: { protocol: 'dsh-app:', href: 'dsh-app://app/' } },
      fetchImpl: fetchMock as typeof fetch,
    })
    expect(result).toEqual({ status: 'saved', path: '/Users/alice/Downloads/spec.pdf' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('saves via direct window.dshDesktop.fileActions using a revoked blob: URL', async () => {
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:dsh-app://app/test-uuid')
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const desktopSave = vi.fn(async (req: { url: string; mode: string; name?: string; mediaType?: string }) => {
      expect(req).toEqual({
        url: 'blob:dsh-app://app/test-uuid',
        mode: 'saveAs',
        name: 'slides.pptx',
        mediaType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      })
      return { status: 'cancelled' as const }
    })
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
      status: 200,
      headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
    }))

    const win: DshDesktopWindowLike = {
      location: { protocol: 'dsh-app:', href: 'dsh-app://app/' },
      dshDesktop: { protocolVersion: 1, fileActions: { save: desktopSave } },
    }
    expect(canNativeSaveAs(undefined, win)).toBe(true)

    const result = await saveReferenceFile({
      url: '/api/oh-my-knowledge/source?kbId=kb_1&path=slides.pptx&download=1',
      filename: 'slides.pptx',
      win,
      fetchImpl: fetchMock as typeof fetch,
    })
    expect(result).toEqual({ status: 'cancelled' })
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:dsh-app://app/test-uuid')
  })

  it('revokes blob: URL when Desktop save rejects and aborts before dialog on cancelled signal', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:dsh-app://app/reject-uuid')
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const desktopSave = vi.fn(async () => {
      throw new Error('Disk full')
    })
    const fetchMock = vi.fn(async () => new Response('data', { status: 200 }))
    const win: DshDesktopWindowLike = {
      location: { protocol: 'dsh-app:', href: 'dsh-app://app/' },
      dshDesktop: { protocolVersion: 1, fileActions: { save: desktopSave } },
    }

    await expect(saveReferenceFile({
      url: '/api/oh-my-knowledge/source?kbId=kb_1&path=doc.pdf&download=1',
      filename: 'doc.pdf',
      win,
      fetchImpl: fetchMock as typeof fetch,
    })).rejects.toThrow('Disk full')
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:dsh-app://app/reject-uuid')

    const aborted = new AbortController()
    aborted.abort()
    desktopSave.mockClear()
    await expect(saveReferenceFile({
      url: '/api/oh-my-knowledge/source?kbId=kb_1&path=doc.pdf&download=1',
      filename: 'doc.pdf',
      signal: aborted.signal,
      win,
      fetchImpl: fetchMock as typeof fetch,
    })).rejects.toThrow()
    expect(desktopSave).not.toHaveBeenCalled()
  })

  it('falls back to browser anchor download on Web', async () => {
    const clicked: Array<{ href: string; download: string }> = []
    const originalDoc = globalThis.document
    const fakeAnchor = {
      href: '',
      download: '',
      click() {
        clicked.push({ href: this.href, download: this.download })
      },
      remove: vi.fn(),
    }
    vi.stubGlobal('document', {
      createElement: () => fakeAnchor,
      body: { append: vi.fn() },
    })
    try {
      const result = await saveReferenceFile({
        url: '/api/oh-my-knowledge/source?kbId=kb_1&path=notes.pdf&download=1',
        filename: 'notes.pdf',
        win: { location: { protocol: 'http:', href: 'http://127.0.0.1:3000/' } },
      })
      expect(result).toEqual({ status: 'requested' })
      expect(clicked).toEqual([{
        href: '/api/oh-my-knowledge/source?kbId=kb_1&path=notes.pdf&download=1',
        download: 'notes.pdf',
      }])
      expect(fakeAnchor.remove).toHaveBeenCalledTimes(1)
    } finally {
      vi.stubGlobal('document', originalDoc)
    }
  })
})
