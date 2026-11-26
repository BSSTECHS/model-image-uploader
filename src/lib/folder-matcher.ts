export type FolderSelectionMode = 'parent' | 'single'

export type FolderStatus =
  | 'matched'
  | 'unmatched'
  | 'duplicate'
  | 'empty'
  | 'tooMany'
  | 'success'
  | 'error'

export interface FolderGroup {
  id: string
  name: string
  normalizedName: string
  files: File[]
  fileKeys: Set<string>
  skippedFiles: number
  status: FolderStatus
  message: string
  recordId?: string
  existingCount: number
  isRootGroup?: boolean
}

export interface RecordEntry {
  recordId: string
  modelText: string
  existingCount: number
}

const IMAGE_EXTENSION = /\.(?:jpe?g|png|gif|webp|bmp|svg|avif|tiff?|heic|heif)$/i
export const MAX_ATTACHMENTS = 100

export function normalizeModel(input: unknown): string {
  const value = input === null || input === undefined ? '' : String(input)
  const sanitized = value
    .normalize('NFC')
    .trim()
    .replace(/[<>:"/\\|?*]/g, '_')
  return Array.from(sanitized, (char) => char.charCodeAt(0) < 32 ? '_' : char).join('')
}

export function cellToText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (Array.isArray(value)) {
    return value.map((item) => cellToText(item)).join('')
  }
  if (typeof value === 'object') {
    const item = value as Record<string, unknown>
    if ('text' in item) return cellToText(item.text)
    if ('value' in item) return cellToText(item.value)
    return ''
  }
  return String(value)
}

export function modelKeys(value: unknown): string[] {
  const key = normalizeModel(cellToText(value))
  return key ? [key] : []
}

// 只认扩展名：浏览器会把 .psd 等也标成 image/*，那些不该进上架图片
export function isImage(file: File): boolean {
  return IMAGE_EXTENSION.test(file.name)
}

// 数字按大小排：1.jpg、2.jpg、10.jpg，和访达/资源管理器一致
const pathCollator = new Intl.Collator('zh-CN', { numeric: true })

function relativePath(file: File): string {
  return String(file.webkitRelativePath || '').replace(/\\/g, '/')
}

function fileKey(file: File): string {
  return `${relativePath(file) || file.name}|${file.size}|${file.lastModified}`
}

function emptyFolder(name: string, isRootGroup = false): FolderGroup {
  const normalizedName = normalizeModel(name)
  return {
    id: isRootGroup ? `__root__:${normalizedName}` : normalizedName,
    name,
    normalizedName: isRootGroup ? '' : normalizedName,
    files: [],
    fileKeys: new Set<string>(),
    skippedFiles: 0,
    status: 'empty',
    message: '未发现图片',
    existingCount: 0,
    isRootGroup,
  }
}

/**
 * 单个型号模式：A001/图片.jpg → A001。
 * 总文件夹模式：商品图片/A001/图片.jpg → A001；更深层子目录仍归入对应型号。
 * 重复添加同一目录时按完整相对路径、大小和修改时间去重；只增不减，删改过的文件夹要先移除再选。
 */
export function mergeSelectedFiles(
  current: FolderGroup[],
  selected: FileList | File[],
  mode: FolderSelectionMode = 'single',
): FolderGroup[] {
  const folders = current.map((folder) => ({
    ...folder,
    files: [...folder.files],
    fileKeys: new Set(folder.fileKeys),
  }))
  const byId = new Map(folders.map((folder) => [folder.id, folder]))

  for (const file of Array.from(selected)) {
    const segments = relativePath(file).split('/').filter(Boolean)
    if (!segments.length) continue
    // 隐藏文件和目录（macOS 的 ._xxx.jpg、.DS_Store、__MACOSX 里的东西）不是图片，直接忽略
    if (segments.some((segment) => segment.startsWith('.'))) continue

    const isRootGroup = mode === 'parent' && segments.length <= 2
    // 根目录的非图片文件（desktop.ini 等）不单列一行
    if (isRootGroup && !isImage(file)) continue
    const modelFolderName = mode === 'parent' && segments.length > 2 ? segments[1] : segments[0]
    const folderName = isRootGroup ? `${segments[0]}（根目录散图）` : modelFolderName
    if (!folderName) continue

    const candidate = emptyFolder(folderName, isRootGroup)
    const id = candidate.id
    let folder = byId.get(id)
    if (!folder) {
      folder = candidate
      folders.push(folder)
      byId.set(id, folder)
    }

    const key = fileKey(file)
    if (folder.fileKeys.has(key)) continue
    folder.fileKeys.add(key)

    if (!isImage(file)) {
      folder.skippedFiles += 1
      continue
    }

    folder.files.push(file)
  }

  return folders.map((folder) => ({
    ...folder,
    files: folder.files.sort((a, b) => pathCollator.compare(relativePath(a), relativePath(b))),
  }))
}

export function matchFolders(folders: FolderGroup[], records: RecordEntry[], fieldName = '型号字段'): FolderGroup[] {
  const recordMap = new Map<string, RecordEntry[]>()
  const lowerMap = new Map<string, string>()
  for (const record of records) {
    for (const key of modelKeys(record.modelText)) {
      const list = recordMap.get(key) || []
      list.push(record)
      recordMap.set(key, list)
      lowerMap.set(key.toLowerCase(), key)
    }
  }

  return folders.map((folder) => {
    const base: FolderGroup = {
      ...folder,
      recordId: undefined,
      status: 'unmatched',
      message: '',
      existingCount: 0,
    }

    if (!folder.files.length) {
      const skipped = folder.skippedFiles ? `（${folder.skippedFiles} 个非图片文件已跳过）` : ''
      return { ...base, status: 'empty', message: `文件夹里没有图片${skipped}` }
    }
    if (folder.isRootGroup) {
      return {
        ...base,
        status: 'unmatched',
        message: `根目录直接放了 ${folder.files.length} 张图，判断不了型号：移到对应型号子文件夹`,
      }
    }

    const matches = recordMap.get(folder.normalizedName) || []
    if (!matches.length) {
      const similar = lowerMap.get(folder.normalizedName.toLowerCase())
      const hint = similar ? `表里有「${similar}」，大小写不同` : '核对文件夹名和表里的型号是否一致'
      return { ...base, message: `「${fieldName}」里没有「${folder.name}」：${hint}` }
    }
    if (matches.length > 1) {
      return {
        ...base,
        status: 'duplicate',
        message: `「${fieldName}」为「${folder.name}」的记录有 ${matches.length} 条：删掉或改掉多余的`,
      }
    }

    const record = matches[0]
    if (folder.files.length > MAX_ATTACHMENTS) {
      return {
        ...base,
        recordId: record.recordId,
        existingCount: record.existingCount,
        status: 'tooMany',
        message: `有 ${folder.files.length} 张图，单个附件格最多 ${MAX_ATTACHMENTS} 个：减少图片`,
      }
    }

    return {
      ...base,
      recordId: record.recordId,
      existingCount: record.existingCount,
      status: 'matched',
      message: `已匹配 · 原有 ${record.existingCount} 个附件`,
    }
  })
}

export function applyOverwriteValidation(folders: FolderGroup[], overwrite: boolean): FolderGroup[] {
  return folders.map((folder) => {
    if (folder.status !== 'matched') return folder
    const total = folder.existingCount + folder.files.length
    if (!overwrite && total > MAX_ATTACHMENTS) {
      return {
        ...folder,
        status: 'tooMany',
        message: `原有 ${folder.existingCount} + 本次 ${folder.files.length} = ${total} 个，超过 ${MAX_ATTACHMENTS} 个上限：减少图片，或先在表里删掉旧附件`,
      }
    }
    return folder
  })
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}
