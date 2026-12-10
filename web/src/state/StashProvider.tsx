// Stash state model + store.
//
// Replaces the legacy `const App = {}` global (app.js) with a React context.
// Holds the file-browser state and the load/navigate/select/view actions,
// backed by the ported data layer (api.ts, keys.ts) and the auth bridge.
//
// localStorage keys 'cloistr-starred' / 'cloistr-recent' are preserved verbatim
// for continuity with existing users' data.

import {
  createContext,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { API } from '@cloistr/stash-core/api'
import { Keys, RestoreTimeoutError } from '@cloistr/stash-core/keys'
import { Crypto } from '@cloistr/stash-core/crypto'
import { Events } from '@cloistr/stash-core/events'
import { authPort } from '@cloistr/stash-core/authBridge'
import { EventUnavailableError } from '@cloistr/stash-core/editEvent'
import {
  delay,
  createFolder as opCreateFolder,
  deleteFolders,
  fileIdOf,
  moveFile as opMoveFile,
  BlobDeleteError,
  permanentDeleteFile as opPermanentDeleteFile,
  permanentDeleteFiles as opPermanentDeleteFiles,
  renameFile as opRenameFile,
  renameFolder as opRenameFolder,
  restoreFile as opRestoreFile,
  setFileTags as opSetFileTags,
  RELAY_THROTTLE_MS,
  softDeleteFile,
} from '@cloistr/stash-core/operations'
import { useNostrAuth } from '@cloistr/auth'
import { busyWhileRunning } from '../pwaUpdate'
import { fetchDrive, filesFound, filesIn, foldersIn } from './driveSource'
import { uploadFiles as libUploadFiles, copyFile as libCopyFile, type UploadItem } from '@cloistr/stash-core/upload'
import { Search } from '@cloistr/stash-core/search'
import { Sharing, type DecryptedIncomingShare, type IncomingShare } from '@cloistr/stash-core/sharing'
import { withAccess, type RecentEntry } from './recent'
import { findNewShareNotifications, loadNotifications, saveNotifications, type ShareSummary } from './notificationStore'
import { logActivity } from '@cloistr/stash-core/activity'
import type { FolderPathItem, StashFile, StashFolder, StashNotification, StashView, SortField, SortDir, SortPrefs } from './types'


const STARRED_KEY = 'cloistr-starred'
const RECENT_KEY = 'cloistr-recent'
/** The records went, but a blob would not: the file is gone, its stored copy is not. */
const BLOB_LEFT = 'Deleted, but its encrypted data could not be removed from storage'
/** Poll for new received shares every 30 s (mirrors legacy startNotificationPolling). */
const NOTIFICATION_POLL_MS = 30_000
/** First check is deferred 5 s after auth, so the initial file load completes first. */
const NOTIFICATION_INITIAL_DELAY_MS = 5_000

export interface StashContextValue {
  // Data
  files: StashFile[]
  folders: StashFolder[]
  folderTreeData: StashFolder[]
  /** Files shown for the active special view (starred/recent/trash). */
  specialFiles: StashFile[]
  /** Unencrypted files detected after a load — non-empty triggers MigrationModal. */
  migrationFiles: StashFile[]
  dismissMigration: () => void
  // Navigation
  currentFolderId: string
  folderPath: FolderPathItem[]
  view: StashView
  searchQuery: string
  // Selection
  selectedFiles: ReadonlySet<string>
  selectedFolders: ReadonlySet<string>
  selectionMode: boolean
  starredFiles: ReadonlySet<string>
  // Status
  loading: boolean
  error: string | null
  // Actions
  loadFiles: () => Promise<void>
  loadFolderTree: () => Promise<void>
  navigateToFolder: (folderId: string, folderName: string) => Promise<void>
  navigateToRoot: () => Promise<void>
  navigateToFolderAbsolute: (folderId: string) => Promise<void>
  setView: (view: StashView) => Promise<void>
  setSearchQuery: (q: string) => void
  toggleStar: (sha256: string) => void
  recordFileAccess: (sha256: string) => void
  toggleFileSelection: (sha256: string) => void
  toggleFolderSelection: (folderId: string) => void
  selectAll: () => void
  clearSelection: () => void
  setSelectionMode: (on: boolean) => void
  deleteFile: (file: StashFile) => Promise<void>
  deleteFolder: (folderId: string) => Promise<void>
  deleteSelected: () => Promise<void>
  /** Move every selected file to targetFolderId ('' = root). Folders in the selection are not moved. */
  moveSelected: (targetFolderId: string) => Promise<void>
  /** Restore a file from trash (re-publish without deletedAt). */
  restoreFile: (file: StashFile) => Promise<void>
  /** Permanently delete a file via NIP-09 kind:5 event. */
  permanentDeleteFile: (file: StashFile) => Promise<void>
  /** Permanently delete every file in the trash via a single batch kind:5 event. */
  emptyTrash: () => Promise<void>
  renameFile: (file: StashFile, newName: string) => Promise<void>
  renameFolder: (folder: StashFolder, newName: string) => Promise<void>
  moveFile: (file: StashFile, targetFolderId: string) => Promise<void>  /**
   * Copy a file to a folder. Downloads the encrypted blob, decrypts it with
   * the source key, re-encrypts under a new fileId in the target folder, and
   * uploads. The original is not modified. targetFolderId null/'' = root.
   */
  copyFile: (file: StashFile, targetFolderId: string | null) => Promise<void>
  /** Set the user-defined tags on a file (replaces current set). */
  setFileTags: (file: StashFile, tags: string[]) => Promise<void>
  uploadItems: UploadItem[]
  uploadFiles: (files: File[]) => Promise<void>
  /** Clear the Uploads panel. */
  dismissUploads: () => void
  searchResults: StashFile[] | null
  runSearch: (query: string) => Promise<void>
  clearSearch: () => void
  sharedItems: DecryptedIncomingShare[]
  acceptShare: (share: DecryptedIncomingShare) => Promise<boolean>
  /** Create a new encrypted folder in the current directory. */
  createFolder: (name: string) => Promise<void>
  /**
   * Upload an entire directory tree dropped by the user.
   * Recursively creates encrypted sub-folders and uploads files into them.
   * Uses the FileSystem Access API (webkitGetAsEntry) entries.
   */
  uploadDirectory: (entries: FileSystemEntry[], parentFolderId?: string) => Promise<void>
  /** Active tag filter string; '' = show all. */
  activeTagFilter: string
  setTagFilter: (tag: string) => void
  /** All distinct tags across the visible file set. */
  allTags: string[]
  /** Current sort preferences. */
  sortPrefs: SortPrefs
  setSortPrefs: (prefs: SortPrefs) => void
  // Notifications (ported from app.js notifications subsystem)
  notifications: StashNotification[]
  unreadNotificationCount: number
  markNotificationRead: (id: string) => void
  markAllNotificationsRead: () => void
  /** Accept the share behind a notification; resolves true once its key is stored. */
  acceptNotification: (id: string) => Promise<boolean>
  declineNotification: (id: string) => void
  /**
   * Storage quota from the server. null while loading or when the server
   * returns no quota. Fields mirror the legacy quota API response.
   */
  /**
   * Own folders whose key on this device cannot be verified (no relay copy,
   * not the derived key). New files are not added to them; see
   * Keys.resolveOwnFolderKeyStatus.
   */
  unverifiedFolders: ReadonlySet<string>
  quota: {
    enabled: boolean
    usedHuman: string
    limitHuman: string
    percent: number
    unlimited: boolean
  } | null
}

export const StashContext = createContext<StashContextValue | null>(null)

/** An edit that could not load the current record changed nothing; say so, so the user knows a retry is safe. */
function editFailure(err: unknown, fallback: string): string {
  return err instanceof EventUnavailableError ? err.message : fallback
}

/**
 * Check own folder keys against their relay copies on every load: restores
 * missing ones and repairs any a share overwrote (see Keys.restoreOwnFolderKeys).
 */
async function restoreFolderKeys(folders: StashFolder[]): Promise<void> {
  if (!authPort.isConnected || !authPort.pubkey || folders.length === 0) return
  try {
    await Keys.restoreOwnFolderKeys(folders)
  } catch (err) {
    // A hung signer: flags stay as they were (unverified folders still refuse
    // uploads), and the listing still shows. Any other failure propagates.
    if (!(err instanceof RestoreTimeoutError)) throw err
    console.warn('restoreFolderKeys:', err.message)
  }
}

const snapshotUnverified = (): ReadonlySet<string> => new Set(Keys.unverifiedFolders)

// Keep root-key/config events and deleted/trashed files out of the my-files view
// (ported verbatim from app.js loadFiles).
function isVisibleFile(f: StashFile): boolean {
  if (f.deleted_at || f.deletedAt) return false
  if (!f.sha256 || f.sha256.length < 16) return false
  const id = (f.id || (f.file_id as string) || (f.fileId as string) || (f.d as string) || '') as string
  if (id === 'root-key') return false
  return true
}

function loadStarred(): Set<string> {
  try {
    const stored = localStorage.getItem(STARRED_KEY)
    if (stored) return new Set(JSON.parse(stored) as string[])
  } catch (err) {
    console.warn('Failed to load starred state:', err)
  }
  return new Set()
}

function loadRecent(): RecentEntry[] {
  try {
    const stored = localStorage.getItem(RECENT_KEY)
    if (stored) return JSON.parse(stored) as RecentEntry[]
  } catch (err) {
    console.warn('Failed to load recent state:', err)
  }
  return []
}

export function StashProvider({ children }: { children: ReactNode }) {
  const [files, setFiles] = useState<StashFile[]>([])
  const [folders, setFolders] = useState<StashFolder[]>([])
  const [folderTreeData, setFolderTreeData] = useState<StashFolder[]>([])
  const [unverifiedFolders, setUnverifiedFolders] = useState<ReadonlySet<string>>(() => new Set())
  const [specialFiles, setSpecialFiles] = useState<StashFile[]>([])
  const [currentFolderId, setCurrentFolderId] = useState('')
  const [folderPath, setFolderPath] = useState<FolderPathItem[]>([])
  const [view, setViewState] = useState<StashView>('my-files')
  const [searchQuery, setSearchQuery] = useState('')
  const [selectedFiles, setSelectedFiles] = useState<ReadonlySet<string>>(new Set())
  const [selectedFolders, setSelectedFolders] = useState<ReadonlySet<string>>(new Set())
  const [selectionMode, setSelectionMode] = useState(false)
  const [starredFiles, setStarredFiles] = useState<ReadonlySet<string>>(() => loadStarred())
  const [uploadItems, setUploadItems] = useState<UploadItem[]>([])
  const dismissUploads = useCallback(() => setUploadItems([]), [])
  const [searchResults, setSearchResults] = useState<StashFile[] | null>(null)
  const searchRunRef = useRef(0) // only the newest search may fill the screen
  const [sharedItems, setSharedItems] = useState<DecryptedIncomingShare[]>([])
  const [migrationFiles, setMigrationFiles] = useState<StashFile[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notifications, setNotifications] = useState<StashNotification[]>([])
  // The account whose notifications are loaded; saves go under it only.
  const notificationOwnerRef = useRef<string | null>(null)
  const [quota, setQuota] = useState<StashContextValue['quota']>(null)
  const [activeTagFilter, setTagFilterState] = useState<string>('')
  const [sortPrefs, setSortPrefsState] = useState<SortPrefs>(() => {
    try {
      const raw = localStorage.getItem('stash:sortPrefs')
      if (raw) return JSON.parse(raw) as SortPrefs
    } catch { /* ignore */ }
    return { field: 'name', dir: 'asc' }
  })

  /**
   * Retry ticker for the quota fetch.
   *
   * The quota effect bails when auth is not ready yet, and authPort is a module
   * singleton rather than React state, so nothing re-renders this provider when
   * the connection later comes up. With an empty dependency array the effect
   * therefore ran exactly once, lost the race on a cold load, and the storage
   * bar simply never appeared — silently, because the guard returns rather than
   * throwing.
   *
   * Bumping this on an interval while unresolved gives the effect a reason to
   * run again. It stops as soon as quota is set, so a settled app is not
   * polling the API forever.
   */
  const [quotaAttempt, setQuotaAttempt] = useState(0)

  const folderIdRef = useRef('')
  // The view on screen now; an action that finishes later reloads this one.
  const viewRef = useRef<StashView>('my-files')
  const treeRef = useRef<StashFolder[]>([])
  const treeOwnerRef = useRef<string | null>(null) // account treeRef was loaded for
  const recentRef = useRef<RecentEntry[]>(loadRecent())
  const starredRef = useRef<ReadonlySet<string>>(starredFiles)
  starredRef.current = starredFiles

  const loadFilesFor = useCallback(async (folderId: string) => {
    const pubkey = authPort.pubkey
    if (!authPort.isConnected || !pubkey) return

    setLoading(true)
    setError(null)
    try {
      const drive = await fetchDrive(pubkey)
      const loadedFolders = foldersIn(drive, folderId)
      const visibleFiles = filesIn(drive, folderId).filter(isVisibleFile)

      await restoreFolderKeys(loadedFolders)
      setUnverifiedFolders(snapshotUnverified())
      // Switched account while this loaded: the new account's load fills the screen.
      if (authPort.pubkey !== pubkey) return

      setFolders(loadedFolders)
      setFiles(visibleFiles)

      // Ported from legacy checkMigration(): scan for unencrypted files. The
      // legacy version checked `!f.encrypted && !f.encryption`; we keep the
      // same predicate. Only run for authenticated sessions — no point surfacing
      // the modal before the key store is ready.
      if (authPort.isConnected) {
        const unencrypted = visibleFiles.filter((f) => !f.encrypted && !f.encryption)
        setMigrationFiles(unencrypted)
      }
    } catch (err) {
      console.error('loadFiles: Failed -', err)
      if (authPort.pubkey !== pubkey) return
      setError('Failed to load files')
    } finally {
      setLoading(false)
    }
  }, [])

  const loadFiles = useCallback(() => loadFilesFor(folderIdRef.current), [loadFilesFor])

  const dismissMigration = useCallback(() => setMigrationFiles([]), [])

  // Load the file set backing a special view (starred / recent / trash) from the
  // full file list. Ported from app.js loadStarredFiles/loadRecentFiles/loadTrashFiles.
  const loadSpecialView = useCallback(async (which: StashView) => {
    const pubkey = authPort.pubkey
    if (!authPort.isConnected || !pubkey) return
    setLoading(true)
    setError(null)
    try {
      const allFiles = (await fetchDrive(pubkey)).files.filter((f) => f.id !== 'root-key')

      let result: StashFile[] = []
      if (which === 'trash') {
        result = allFiles
          .filter((f) => f.deleted_at || f.deletedAt)
          .sort((a, b) => Number(b.deleted_at || b.deletedAt || 0) - Number(a.deleted_at || a.deletedAt || 0))
      } else if (which === 'starred') {
        const starred = starredRef.current
        result = allFiles.filter((f) => starred.has(f.sha256) && !f.deleted_at && !f.deletedAt)
      } else if (which === 'recent') {
        const recent = recentRef.current
        const order = new Map(recent.map((r) => [r.sha256, r.accessedAt]))
        result = allFiles
          .filter((f) => order.has(f.sha256) && !f.deleted_at && !f.deletedAt)
          .sort((a, b) => (order.get(b.sha256) || 0) - (order.get(a.sha256) || 0))
          .slice(0, 50)
      }
      if (authPort.pubkey !== pubkey) return // switched account while this loaded
      setSpecialFiles(result)
    } catch (err) {
      console.error(`load ${which}: Failed -`, err)
      if (authPort.pubkey !== pubkey) return
      setError(`Failed to load ${which}`)
    } finally {
      setLoading(false)
    }
  }, [])

  const loadShared = useCallback(async () => {
    const pubkey = authPort.pubkey
    if (!authPort.isConnected) return
    setLoading(true)
    setError(null)
    try {
      const items = await Sharing.listIncomingShares()
      if (authPort.pubkey !== pubkey) return // switched account while this loaded
      setSharedItems(items)
    } catch (err) {
      console.error('loadShared failed', err)
      if (authPort.pubkey !== pubkey) return
      setError('Failed to load shares')
    } finally {
      setLoading(false)
    }
  }, [])

  const setView = useCallback(
    async (next: StashView) => {
      viewRef.current = next
      setViewState(next)
      if (next === 'my-files') {
        await loadFilesFor(folderIdRef.current)
      } else if (next === 'starred' || next === 'recent' || next === 'trash') {
        await loadSpecialView(next)
      } else if (next === 'shared') {
        await loadShared()
      }
    },
    [loadFilesFor, loadSpecialView, loadShared],
  )

  const loadFolderTree = useCallback(async () => {
    const pubkey = authPort.pubkey
    if (!authPort.isConnected || !pubkey) return
    // Another account's tree must not stay in the sidebar while this one loads.
    if (treeOwnerRef.current !== pubkey) {
      treeOwnerRef.current = pubkey
      treeRef.current = []
      setFolderTreeData([])
    }
    try {
      const tree = (await fetchDrive(pubkey)).folders
      if (authPort.pubkey !== pubkey) return // switched account while this loaded
      treeRef.current = tree
      setFolderTreeData(tree)
      await restoreFolderKeys(tree)
      setUnverifiedFolders(snapshotUnverified())
    } catch (err) {
      console.error('loadFolderTree: Failed -', (err as Error).message)
    }
  }, [])

  const getPathToFolder = useCallback((folderId: string): FolderPathItem[] => {
    if (!folderId) return []
    const path: FolderPathItem[] = []
    const folderMap = new Map(treeRef.current.map((f) => [f.id, f]))
    let currentId: string | undefined = folderId
    while (currentId) {
      const folder = folderMap.get(currentId)
      if (!folder) break
      path.unshift({ id: folder.id, name: folder.name })
      currentId = folder.parent_id
    }
    return path
  }, [])

  const navigateToFolder = useCallback(
    async (folderId: string, folderName: string) => {
      viewRef.current = 'my-files'
      setViewState('my-files')
      if (folderId === '') {
        folderIdRef.current = ''
        setCurrentFolderId('')
        setFolderPath([])
      } else {
        setFolderPath((prev) => [...prev, { id: folderId, name: folderName }])
        folderIdRef.current = folderId
        setCurrentFolderId(folderId)
      }
      await loadFilesFor(folderIdRef.current)
    },
    [loadFilesFor],
  )

  const navigateToRoot = useCallback(() => navigateToFolder('', 'My Stash'), [navigateToFolder])

  const navigateToFolderAbsolute = useCallback(
    async (folderId: string) => {
      viewRef.current = 'my-files'
      setViewState('my-files')
      folderIdRef.current = folderId
      setCurrentFolderId(folderId)
      setFolderPath(folderId === '' ? [] : getPathToFolder(folderId))
      await loadFilesFor(folderId)
    },
    [getPathToFolder, loadFilesFor],
  )

  const toggleStar = useCallback((sha256: string) => {
    setStarredFiles((prev) => {
      const next = new Set(prev)
      if (next.has(sha256)) next.delete(sha256)
      else next.add(sha256)
      try {
        localStorage.setItem(STARRED_KEY, JSON.stringify([...next]))
      } catch (err) {
        console.warn('Failed to save starred state:', err)
      }
      return next
    })
  }, [])

  const recordFilesAccess = useCallback((sha256s: string[]) => {
    recentRef.current = withAccess(recentRef.current, sha256s, Math.floor(Date.now() / 1000))
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(recentRef.current))
    } catch (err) {
      console.warn('Failed to save recent state:', err)
    }
  }, [])

  const recordFileAccess = useCallback((sha256: string) => recordFilesAccess([sha256]), [recordFilesAccess])

  const toggleFileSelection = useCallback((sha256: string) => {
    setSelectedFiles((prev) => {
      const next = new Set(prev)
      if (next.has(sha256)) next.delete(sha256)
      else next.add(sha256)
      return next
    })
  }, [])

  const toggleFolderSelection = useCallback((folderId: string) => {
    setSelectedFolders((prev) => {
      const next = new Set(prev)
      if (next.has(folderId)) next.delete(folderId)
      else next.add(folderId)
      return next
    })
  }, [])

  const clearSelection = useCallback(() => {
    setSelectedFiles(new Set())
    setSelectedFolders(new Set())
  }, [])

  const selectAll = useCallback(() => {
    if (view === 'my-files') {
      setSelectedFiles(new Set(files.map((f) => f.sha256)))
      setSelectedFolders(new Set(folders.map((f) => f.id)))
    } else {
      setSelectedFiles(new Set(specialFiles.map((f) => f.sha256)))
      setSelectedFolders(new Set())
    }
  }, [view, files, folders, specialFiles])

  const reloadCurrentView = useCallback(async () => {
    const current = viewRef.current
    if (current === 'my-files') await loadFilesFor(folderIdRef.current)
    else if (current === 'starred' || current === 'recent' || current === 'trash') await loadSpecialView(current)
  }, [loadFilesFor, loadSpecialView])

  const deleteFile = useCallback(
    async (file: StashFile) => {
      setLoading(true)
      setError(null)
      try {
        await softDeleteFile(file)
        logActivity('delete', { name: file.name ?? 'file' })
        await reloadCurrentView()
      } catch (err) {
        console.error('deleteFile failed', err)
        setError(editFailure(err, 'Failed to delete file'))
      } finally {
        setLoading(false)
      }
    },
    [reloadCurrentView],
  )

  const deleteFolder = useCallback(
    async (folderId: string) => {
      setLoading(true)
      setError(null)
      try {
        await deleteFolders([folderId])
        await Promise.all([reloadCurrentView(), loadFolderTree()])
      } catch (err) {
        console.error('deleteFolder failed', err)
        setError('Failed to delete folder')
      } finally {
        setLoading(false)
      }
    },
    [reloadCurrentView, loadFolderTree],
  )

  // Port of app.js bulkDelete: soft-delete each selected file (throttled to
  // respect relay rate limits), then one batched kind:5 event for folders.
  const deleteSelected = useCallback(async () => {
    const shas = [...selectedFiles]
    const folderIds = [...selectedFolders]
    if (shas.length === 0 && folderIds.length === 0) return

    setLoading(true)
    setError(null)
    try {
      const pool = [...files, ...specialFiles]
      for (const sha of shas) {
        const file = pool.find((f) => f.sha256 === sha)
        if (file) {
          await softDeleteFile(file)
          await delay(RELAY_THROTTLE_MS)
        }
      }
      await deleteFolders(folderIds)
      clearSelection()
      await Promise.all([reloadCurrentView(), loadFolderTree()])
    } catch (err) {
      console.error('deleteSelected failed', err)
      setError(editFailure(err, 'Failed to delete selection'))
    } finally {
      setLoading(false)
    }
  }, [selectedFiles, selectedFolders, files, specialFiles, clearSelection, reloadCurrentView, loadFolderTree])

  // Move every selected file to targetFolderId. Folders in the selection are
  // not moved (no folder-move operation exists). Mirrors deleteSelected's
  // throttling pattern to respect relay rate limits.
  const moveSelected = useCallback(
    async (targetFolderId: string) => {
      const shas = [...selectedFiles]
      if (shas.length === 0) return

      setLoading(true)
      setError(null)
      try {
        const pool = [...files, ...specialFiles]
        for (const sha of shas) {
          const file = pool.find((f) => f.sha256 === sha)
          if (file) {
            await opMoveFile(file, targetFolderId)
            await delay(RELAY_THROTTLE_MS)
          }
        }
        clearSelection()
        await reloadCurrentView()
      } catch (err) {
        console.error('moveSelected failed', err)
        setError(editFailure(err, 'Failed to move selection'))
      } finally {
        setLoading(false)
      }
    },
    [selectedFiles, files, specialFiles, clearSelection, reloadCurrentView],
  )

  const restoreFile = useCallback(
    async (file: StashFile) => {
      setLoading(true)
      setError(null)
      try {
        await opRestoreFile(file)
        await loadSpecialView('trash')
      } catch (err) {
        console.error('restoreFile failed', err)
        setError(editFailure(err, 'Failed to restore file'))
      } finally {
        setLoading(false)
      }
    },
    [loadSpecialView],
  )

  const permanentDeleteFile = useCallback(
    async (file: StashFile) => {
      setLoading(true)
      setError(null)
      try {
        await opPermanentDeleteFile(file)
        await loadSpecialView('trash')
      } catch (err) {
        console.error('permanentDeleteFile failed', err)
        if (err instanceof BlobDeleteError) {
          setError(BLOB_LEFT)
          await loadSpecialView('trash')
        } else setError('Failed to permanently delete file')
      } finally {
        setLoading(false)
      }
    },
    [loadSpecialView],
  )

  // Permanently delete every file in the trash with one batch kind:5 event.
  // Mirrors legacy emptyTrash() at app.js:3089.
  const emptyTrash = useCallback(async () => {
    const trashFiles = specialFiles.filter((f) => f.deleted_at || f.deletedAt)
    if (trashFiles.length === 0) return
    setLoading(true)
    setError(null)
    try {
      await opPermanentDeleteFiles(trashFiles)
      await loadSpecialView('trash')
    } catch (err) {
      console.error('emptyTrash failed', err)
      if (err instanceof BlobDeleteError) {
        setError(BLOB_LEFT)
        await loadSpecialView('trash')
      } else setError('Failed to empty trash')
    } finally {
      setLoading(false)
    }
  }, [specialFiles, loadSpecialView])

  const renameFile = useCallback(
    async (file: StashFile, newName: string) => {
      setError(null)
      try {
        await opRenameFile(file, newName)
        logActivity('rename', { oldName: file.name ?? 'file', newName })
        await reloadCurrentView()
      } catch (err) {
        console.error('renameFile failed', err)
        setError(editFailure(err, 'Failed to rename file'))
      }
    },
    [reloadCurrentView],
  )

  const renameFolder = useCallback(
    async (folder: StashFolder, newName: string) => {
      setError(null)
      try {
        await opRenameFolder(folder, newName)
        logActivity('folder_rename', { oldName: folder.name ?? 'folder', newName })
        await Promise.all([reloadCurrentView(), loadFolderTree()])
      } catch (err) {
        console.error('renameFolder failed', err)
        setError(editFailure(err, 'Failed to rename folder'))
      }
    },
    [reloadCurrentView, loadFolderTree],
  )

  const moveFile = useCallback(
    async (file: StashFile, targetFolderId: string) => {
      setError(null)
      try {
        await opMoveFile(file, targetFolderId)
        const destination = targetFolderId
          ? (treeRef.current.find((f) => f.id === targetFolderId)?.name ?? 'folder')
          : 'My Files'
        logActivity('move', { name: file.name ?? 'file', destination })
        await reloadCurrentView()
      } catch (err) {
        console.error('moveFile failed', err)
        setError(editFailure(err, 'Failed to move file'))
      }
    },
    [reloadCurrentView],
  )


  const copyFile = useCallback(
    async (file: StashFile, targetFolderId: string | null) => {
      setLoading(true)
      setError(null)
      try {
        await libCopyFile(file, targetFolderId)
        await reloadCurrentView()
      } catch (err) {
        console.error('copyFile failed', err)
        setError('Failed to copy file')
      } finally {
        setLoading(false)
      }
    },
    [reloadCurrentView],
  )

  const setFileTags = useCallback(
    async (file: StashFile, tags: string[]) => {
      setError(null)
      try {
        await opSetFileTags(file, tags)
        await reloadCurrentView()
      } catch (err) {
        console.error('setFileTags failed', err)
        setError(editFailure(err, 'Failed to update tags'))
      }
    },
    [reloadCurrentView],
  )

  const setTagFilter = useCallback((tag: string) => {
    setTagFilterState(tag)
  }, [])

  const setSortPrefs = useCallback((prefs: SortPrefs) => {
    setSortPrefsState(prefs)
    try {
      localStorage.setItem('stash:sortPrefs', JSON.stringify(prefs))
    } catch { /* ignore */ }
  }, [])
  const uploadFiles = useCallback(
    async (fileList: File[]) => {
      const list = Array.from(fileList)
      if (list.length === 0) return
      setUploadItems([])
      const upsert = (it: UploadItem) =>
        setUploadItems((prev) => {
          const idx = prev.findIndex((p) => p.id === it.id)
          if (idx === -1) return [...prev, it]
          const next = prev.slice()
          next[idx] = it
          return next
        })
      // The duplicate check reads the folder fresh: the list on screen can predate
      // a publish that landed late, and a retry of that "failed" upload would
      // then store the file twice.
      let existing = view === 'my-files' ? files : specialFiles
      const pubkey = authPort.pubkey
      if (pubkey) {
        try {
          existing = filesIn(await fetchDrive(pubkey), folderIdRef.current)
        } catch (err) {
          console.warn('uploadFiles: fresh listing failed, checking duplicates against the list on screen -', (err as Error).message)
        }
      }
      const results = await libUploadFiles(list, { folderId: folderIdRef.current || null, existing, onItem: upsert })
      recordFilesAccess(results.filter((r) => r.status === 'success' && r.sha256).map((r) => r.sha256!))
      for (const r of results) if (r.status === 'success') logActivity('upload', { name: r.name })
      await Promise.all([reloadCurrentView(), loadFolderTree()])
    },
    [view, files, specialFiles, reloadCurrentView, loadFolderTree, recordFilesAccess],
  )

  const runSearch = useCallback(async (query: string) => {
    const run = ++searchRunRef.current
    setSearchQuery(query)
    if (!query.trim()) {
      setSearchResults(null)
      return
    }
    try {
      const pubkey = authPort.pubkey
      const hits = await Search.search(query)
      const found = pubkey && hits.length ? filesFound(await fetchDrive(pubkey), hits) : []
      if (searchRunRef.current === run && authPort.pubkey === pubkey) setSearchResults(found)
    } catch (err) {
      console.error('search failed', err)
      if (searchRunRef.current === run) setSearchResults([])
    }
  }, [])

  const clearSearch = useCallback(() => {
    searchRunRef.current++
    setSearchQuery('')
    setSearchResults(null)
  }, [])

  // Resolves true once the share's key is stored; the caller tells the user
  // either way (a failure must not replace the Shared list with an error).
  const acceptShare = useCallback(
    async (share: DecryptedIncomingShare) => {
      try {
        await Sharing.acceptShare(share)
      } catch (err) {
        console.error('acceptShare failed', err)
        return false
      }
      // The key is stored; a failed refresh does not undo that.
      await Promise.all([loadFolderTree(), loadShared()]).catch((err) => console.error('refresh after accept failed', err))
      return true
    },
    [loadFolderTree, loadShared],
  )

  // Old-shape or sealed, by the drive's shape: stash-core Operations.createFolder.
  const createFolder = useCallback(
    async (name: string) => {
      await opCreateFolder(name, folderIdRef.current || null)
      logActivity('folder', { name: name.trim() })
      await Promise.all([loadFilesFor(folderIdRef.current), loadFolderTree()])
    },
    [loadFilesFor, loadFolderTree],
  )

  /**
   * Recursively upload a directory tree from DataTransferItem FileSystem API entries.
   *
   * For each FileSystemDirectoryEntry: create an encrypted folder, then recurse.
   * For each FileSystemFileEntry: read the File and upload it into the target folder.
   * Mirrors the pattern from the legacy folder upload spec.
   */
  const uploadDirectory = useCallback(
    async (entries: FileSystemEntry[], parentFolderId?: string) => {
      const pubkey = authPort.pubkey
      if (!authPort.isConnected || !pubkey) throw new Error('Not connected')

      const readFile = (fe: FileSystemFileEntry): Promise<File> =>
        new Promise((res, rej) => fe.file(res, rej))

      const readDirEntries = (reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> =>
        new Promise((res, rej) => reader.readEntries(res, rej))

      const readAllEntries = async (dir: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> => {
        const reader = dir.createReader()
        const all: FileSystemEntry[] = []
        for (;;) {
          const batch = await readDirEntries(reader)
          if (batch.length === 0) break
          all.push(...batch)
        }
        return all
      }

      const createFolderIn = (name: string, parentId: string | undefined): Promise<string> =>
        opCreateFolder(name, parentId || null)

      const processEntries = async (ents: FileSystemEntry[], folderId: string | undefined) => {
        const files: File[] = []
        for (const entry of ents) {
          if (entry.isFile) {
            try {
              files.push(await readFile(entry as FileSystemFileEntry))
            } catch (err) {
              console.warn('uploadDirectory: skipping file', entry.name, err)
            }
          } else if (entry.isDirectory) {
            const newId = await createFolderIn(entry.name, folderId)
            const children = await readAllEntries(entry as FileSystemDirectoryEntry)
            await processEntries(children, newId)
          }
        }
        if (files.length > 0) {
          const results = await libUploadFiles(files, { folderId: folderId || null })
          for (const r of results) if (r.status === 'success') logActivity('upload', { name: r.name })
        }
      }

      setLoading(true)
      setError(null)
      try {
        await processEntries(entries, (parentFolderId ?? folderIdRef.current) || undefined)
        await Promise.all([loadFilesFor(folderIdRef.current), loadFolderTree()])
      } catch (err) {
        console.error('uploadDirectory failed', err)
        setError('Folder upload failed')
      } finally {
        setLoading(false)
      }
    },
    [loadFilesFor, loadFolderTree],
  )

  // ── Notifications ──────────────────────────────────────────────────────────
  // Ported from app.js: loadNotifications / startNotificationPolling /
  // checkForNewShares / addNotification / markNotificationRead /
  // markAllNotificationsRead / acceptShare (notification variant) /
  // declineShare.

  const unreadNotificationCount = useMemo(
    () => notifications.filter((n) => !n.read).length,
    [notifications],
  )

  // Persist and update state in one call.
  const applyNotifications = useCallback((next: StashNotification[]) => {
    saveNotifications(notificationOwnerRef.current, next)
    setNotifications(next)
  }, [])

  const markNotificationRead = useCallback(
    (id: string) => {
      setNotifications((prev) => {
        const next = prev.map((n) => (n.id === id ? { ...n, read: true } : n))
        saveNotifications(notificationOwnerRef.current, next)
        return next
      })
    },
    [],
  )

  const markAllNotificationsRead = useCallback(() => {
    setNotifications((prev) => {
      const next = prev.map((n) => ({ ...n, read: true }))
      saveNotifications(notificationOwnerRef.current, next)
      return next
    })
  }, [])

  const acceptNotification = useCallback(
    async (id: string) => {
      // Same accept path as the Shared view: the share's key is stored, and
      // only then is the notification marked accepted.
      const shareId = notificationsRef.current.find((n) => n.id === id)?.data.shareId
      const owner = notificationOwnerRef.current
      let share: DecryptedIncomingShare | undefined
      try {
        share = (await Sharing.listIncomingShares()).find((s) => s.id === shareId)
      } catch (err) {
        console.error('acceptNotification: listing shares failed', err)
      }
      if (notificationOwnerRef.current !== owner) return false // switched account meanwhile
      if (!share || !share.decrypted) return false
      if (!(await acceptShare(share))) return false
      if (notificationOwnerRef.current !== owner) return false
      setNotifications((prev) => {
        const next = prev.map((n) =>
          n.id === id ? { ...n, read: true, accepted: true } : n,
        )
        saveNotifications(notificationOwnerRef.current, next)
        return next
      })
      return true
    },
    [acceptShare],
  )

  const declineNotification = useCallback(
    (id: string) => {
      setNotifications((prev) => {
        const next = prev.map((n) =>
          n.id === id ? { ...n, read: true, declined: true } : n,
        )
        saveNotifications(notificationOwnerRef.current, next)
        return next
      })
    },
    [],
  )

  // Polling: mirrors checkForNewShares() + startNotificationPolling() in app.js.
  // Uses a stable ref to avoid re-creating the interval when notifications change.
  const notificationsRef = useRef<StashNotification[]>(notifications)
  notificationsRef.current = notifications

  // Notifications belong to one account: load them for whoever is signed in,
  // and drop the previous account's, and its Shared listing, on a switch or sign-out.
  const { authState } = useNostrAuth()
  const account = authState?.isConnected ? (authState.pubkey ?? null) : null
  useEffect(() => {
    notificationOwnerRef.current = account
    const list = loadNotifications(account)
    notificationsRef.current = list
    setNotifications(list)
    setSharedItems([])
  }, [account])

  const checkForNewShares = useCallback(async () => {
    const pubkey = authPort.pubkey
    if (!authPort.isConnected || !pubkey) return

    try {
      const found = await findNewShareNotifications({
        pubkey,
        existingShareIds: new Set(
          notificationsRef.current
            .filter((n) => n.type === 'share_received' || n.type === 'share_folder')
            .map((n) => n.data.shareId),
        ),
        isCurrent: () => authPort.pubkey === pubkey,
        // Relay is the source of truth; API is the fallback.
        listShares: async (pk): Promise<ShareSummary[]> => {
          try {
            const relayShares = await Sharing.queryIncomingSharesFromRelay(pk)
            return relayShares.map((s: IncomingShare) => ({
              id: s.id,
              owner_pubkey: s.owner_pubkey,
              encrypted_content: s.encrypted_content,
            }))
          } catch {
            const response = (await API.listShares(pk, 'received')) as unknown as {
              received?: ShareSummary[]
              shares?: ShareSummary[]
            }
            return response.received ?? response.shares ?? []
          }
        },
        describe: (share) => Sharing.describeIncomingShare(share),
      })
      // Checked for an account that is no longer signed in, or whose list is not loaded.
      if (!found || notificationOwnerRef.current !== pubkey) return

      // Fire a Web Notifications API toast if permitted.
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        for (const notif of found) {
          const body =
            notif.type === 'share_folder'
              ? `${notif.data.from} shared folder "${notif.data.name}" with you`
              : `${notif.data.from} shared "${notif.data.name}" with you`
          // eslint-disable-next-line no-new
          new Notification('Cloistr Stash', { body, icon: '/favicon.svg' })
        }
      }

      if (found.length > 0) {
        applyNotifications([...found, ...notificationsRef.current])
      }
    } catch (err) {
      console.warn('checkForNewShares failed:', err)
    }
  }, [applyNotifications])

  // Start polling when connected; stop when disconnected.
  const isConnectedForPolling = authPort.isConnected
  useEffect(() => {
    if (!isConnectedForPolling) return

    const initialTimer = setTimeout(() => {
      void checkForNewShares()
    }, NOTIFICATION_INITIAL_DELAY_MS)

    const interval = setInterval(() => {
      void checkForNewShares()
    }, NOTIFICATION_POLL_MS)

    return () => {
      clearTimeout(initialTimer)
      clearInterval(interval)
    }
  }, [isConnectedForPolling, checkForNewShares])

  // ── End notifications ──────────────────────────────────────────────────────

  // Give the quota fetch below another chance while it has no result yet.
  // Bounded: it clears the moment quota resolves.
  useEffect(() => {
    if (quota) return
    const id = setInterval(() => setQuotaAttempt((n) => n + 1), 3000)
    return () => clearInterval(id)
  }, [quota])

  // Fetch storage quota when connected. Mirrors legacy App.displayStorageUsage
  // at app.js:6069, which drives the #storage-bar-fill / #storage-details DOM.
  useEffect(() => {
    if (!authPort.isConnected || !authPort.pubkey) return
    API.getQuota((url, method) => authPort.createHttpAuth(url, method))
      .then((q) => {
        const raw = q as Record<string, unknown>
        const enabled = !!raw.enabled
        const limitBytes = Number(raw.limit ?? 0)
        setQuota({
          enabled,
          usedHuman: String(raw.used_human ?? '0 B'),
          limitHuman: String(raw.limit_human ?? ''),
          percent: Math.min(100, Math.max(0, Number(raw.percent ?? 0))),
          unlimited: !enabled || limitBytes === 0,
        })
      })
      .catch((err) => {
        console.warn('Failed to fetch quota:', err)
      })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quotaAttempt])

  // Compute allTags from the current file set (my-files view + specialFiles).
  const allTags = useMemo<string[]>(() => {
    const set = new Set<string>()
    for (const f of [...files, ...specialFiles]) {
      for (const t of f.tags ?? []) set.add(t)
    }
    return [...set].sort()
  }, [files, specialFiles])

  const value = useMemo<StashContextValue>(
    () => ({
      files,
      folders,
      folderTreeData,
      specialFiles,
      currentFolderId,
      unverifiedFolders,
      folderPath,
      view,
      searchQuery,
      selectedFiles,
      selectedFolders,
      selectionMode,
      starredFiles,
      loading,
      error,
      loadFiles,
      loadFolderTree,
      navigateToFolder,
      navigateToRoot,
      navigateToFolderAbsolute,
      setView,
      setSearchQuery,
      toggleStar,
      recordFileAccess,
      toggleFileSelection,
      toggleFolderSelection,
      selectAll,
      clearSelection,
      setSelectionMode,
      deleteFile,
      deleteFolder,
      deleteSelected: busyWhileRunning(deleteSelected),
      restoreFile,
      permanentDeleteFile,
      emptyTrash: busyWhileRunning(emptyTrash),
      renameFile,
      renameFolder,
      moveFile,
      moveSelected: busyWhileRunning(moveSelected),
      copyFile: busyWhileRunning(copyFile),
      setFileTags,
      uploadItems,
      dismissUploads,
      uploadFiles: busyWhileRunning(uploadFiles),
      searchResults,
      runSearch,
      clearSearch,
      sharedItems,
      acceptShare,
      createFolder,
      uploadDirectory: busyWhileRunning(uploadDirectory),
      migrationFiles,
      dismissMigration,
      notifications,
      unreadNotificationCount,
      markNotificationRead,
      markAllNotificationsRead,
      acceptNotification,
      declineNotification,
      quota,
      activeTagFilter,
      setTagFilter,
      allTags,
      sortPrefs,
      setSortPrefs,
    }),
    [
      files,
      folders,
      folderTreeData,
      specialFiles,
      currentFolderId,
      unverifiedFolders,
      folderPath,
      view,
      searchQuery,
      selectedFiles,
      selectedFolders,
      selectionMode,
      starredFiles,
      loading,
      error,
      loadFiles,
      loadFolderTree,
      navigateToFolder,
      navigateToRoot,
      navigateToFolderAbsolute,
      setView,
      toggleStar,
      recordFileAccess,
      toggleFileSelection,
      toggleFolderSelection,
      selectAll,
      clearSelection,
      deleteFile,
      deleteFolder,
      deleteSelected,
      restoreFile,
      permanentDeleteFile,
      emptyTrash,
      renameFile,
      renameFolder,
      moveFile,
      moveSelected,
      copyFile,
      setFileTags,
      uploadItems,
      dismissUploads,
      uploadFiles,
      searchResults,
      runSearch,
      clearSearch,
      sharedItems,
      acceptShare,
      createFolder,
      uploadDirectory,
      migrationFiles,
      dismissMigration,
      notifications,
      unreadNotificationCount,
      markNotificationRead,
      markAllNotificationsRead,
      acceptNotification,
      declineNotification,
      quota,
      activeTagFilter,
      setTagFilter,
      allTags,
      sortPrefs,
      setSortPrefs,
    ],
  )

  return <StashContext.Provider value={value}>{children}</StashContext.Provider>
}
