import {
  bitable,
  checkers,
  FieldType,
  FilterConjunction,
  FilterOperator,
  type FilterInfoCondition,
  type IAttachmentField,
  type IGetRecordsFilterInfo,
  type IOpenAttachment,
  type IRecord,
} from '@lark-base-open/js-sdk'
import { cellToText, MAX_ATTACHMENTS, type FolderGroup, type RecordEntry } from './folder-matcher'

export interface FieldOption {
  id: string
  name: string
}

export interface PluginContext {
  tableId: string
  tableName: string
  modelFields: FieldOption[]
  attachmentFields: FieldOption[]
  modelFieldId: string
  attachmentFieldId: string
}

export interface UploadResult {
  uploaded: number
  /** 追加时表里已有同名同大小的图片，没有再传 */
  skipped: number
}

export interface UploadGateway {
  loadRecords(tableId: string, modelFieldId: string, attachmentFieldId: string, modelNames: string[]): Promise<RecordEntry[]>
  uploadFolder(tableId: string, folder: FolderGroup, overwrite: boolean, attachmentFieldId: string): Promise<UploadResult>
}

export async function getFeishuContext(): Promise<PluginContext> {
  const table = await bitable.base.getActiveTable()
  const [tableName, allFields] = await Promise.all([table.getName(), table.getFieldMetaList()])
  const modelFields = allFields
    .filter((field) => field.type === FieldType.Text || field.type === FieldType.Number)
    .map((field) => ({ id: field.id, name: field.name }))
  const attachmentFields = allFields
    .filter((field) => field.type === FieldType.Attachment)
    .map((field) => ({ id: field.id, name: field.name }))

  const modelFieldId = modelFields.find((field) => field.name === 'modelNum')?.id || modelFields[0]?.id || ''
  const attachmentFieldId = attachmentFields.find((field) => field.name === '上架图片')?.id || attachmentFields[0]?.id || ''

  return { tableId: table.id, tableName, modelFields, attachmentFields, modelFieldId, attachmentFieldId }
}

// ponytail: 单次筛选条件数的上限没查到官方值，先 50 个一批；超限报错会走下面的整表兜底
const FILTER_CHUNK = 50

/** 文件夹名里的 _ 可能是表里 / : * 等字符换来的（见 normalizeModel），取不含 _ 的最长一段去「包含」，取回的仍是超集 */
function longestPart(name: string): string {
  return name.split('_').reduce((longest, part) => (part.length > longest.length ? part : longest)) || name
}

/**
 * 只读型号对得上的记录：文本字段用「包含」（比精确匹配宽，带首尾空格的也能取回），
 * 数字字段用「等于」；取回后仍由 matchFolders 精确比对。筛选失败就退回读整张表。
 */
export async function loadFeishuRecords(
  tableId: string,
  modelFieldId: string,
  attachmentFieldId: string,
  modelNames: string[],
): Promise<RecordEntry[]> {
  const table = await bitable.base.getTableById(tableId)
  const toEntry = (record: IRecord): RecordEntry => {
    const attachments = record.fields[attachmentFieldId]
    return {
      recordId: record.recordId,
      modelText: cellToText(record.fields[modelFieldId]),
      existingCount: Array.isArray(attachments) ? attachments.length : 0,
    }
  }
  const readAll = async (filter?: IGetRecordsFilterInfo): Promise<IRecord[]> => {
    const records: IRecord[] = []
    let pageToken: number | undefined
    do {
      const response = await table.getRecordsByPage({ pageSize: 200, pageToken, filter })
      records.push(...response.records)
      pageToken = response.hasMore ? response.pageToken : undefined
    } while (pageToken !== undefined)
    return records
  }

  try {
    const isNumber = (await (await table.getField(modelFieldId)).getType()) === FieldType.Number
    const names = modelNames.filter(Boolean)
    const conditions: FilterInfoCondition[] = isNumber
      ? [...new Set(names.map(Number).filter(Number.isFinite))]
        .map((value) => ({ fieldId: modelFieldId, operator: FilterOperator.Is, value }))
      : [...new Set(names.map(longestPart))]
        .map((value) => ({ fieldId: modelFieldId, operator: FilterOperator.Contains, value }))
    const byId = new Map<string, IRecord>()
    for (let start = 0; start < conditions.length; start += FILTER_CHUNK) {
      const filter = { conjunction: FilterConjunction.Or, conditions: conditions.slice(start, start + FILTER_CHUNK) }
      for (const record of await readAll(filter)) byId.set(record.recordId, record)
    }
    return [...byId.values()].map(toEntry)
  } catch (error) {
    console.warn('按型号筛选读取失败，改为读取整张表', error)
    return (await readAll()).map(toEntry)
  }
}

/** 把 SDK 报错转成人话：OpenError.code 末三位 997 = 无权限，998 = 不存在 */
export function describeError(error: unknown): string {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
  if (typeof code === 'number' && code % 1000 === 997) return '没有权限，请确认你对这张表和附件字段有编辑权限'
  if (typeof code === 'number' && code % 1000 === 998) return '找不到这张表、附件字段或这条记录（可能刚被删除）'
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return '未知错误，请打开控制台查看详情'
}

/** 给 SDK 调用的报错加上是哪一步出的错 */
async function step<T>(label: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    throw new Error(`${label}：${describeError(error)}`)
  }
}

function toAttachment(file: File, token: string): IOpenAttachment {
  return {
    name: file.name,
    size: file.size,
    type: file.type || 'application/octet-stream',
    token,
    timeStamp: file.lastModified,
  }
}

const sameFileKey = (name: string, size: number) => `${name}|${size}`

export async function uploadFolderToFeishu(
  tableId: string,
  folder: FolderGroup,
  overwrite: boolean,
  attachmentFieldId: string,
): Promise<UploadResult> {
  const { recordId } = folder
  if (!recordId) throw new Error('缺少匹配记录，已停止上传')
  if (!attachmentFieldId) throw new Error('未选择目标附件字段')
  if (!folder.files.length) throw new Error('文件夹里没有图片')

  const attachmentField = await step('找不到目标附件字段，未修改该记录', async () =>
    (await bitable.base.getTableById(tableId)).getField<IAttachmentField>(attachmentFieldId))
  // 空单元格 getValue 返回 null（类型标注没写），按无附件处理；读到不像附件的东西就停，免得写回时把原附件冲掉
  const readExisting = async (): Promise<IOpenAttachment[]> => {
    const value: unknown = await step('读取原附件失败，未修改该记录', () => attachmentField.getValue(recordId))
    if (value == null) return []
    if (!checkers.isAttachments(value)) throw new Error('读取原附件失败：返回格式不对，未修改该记录')
    return value
  }

  // 追加时跳过表里已有的同名同大小图片：中断后重跑、重复选同一批文件夹都不会传出重复图
  const before = overwrite ? [] : await readExisting()
  const existingKeys = new Set(before.map((item) => sameFileKey(item.name, item.size)))
  const files = folder.files.filter((file) => !existingKeys.has(sameFileKey(file.name, file.size)))
  const skipped = folder.files.length - files.length
  if (!files.length) return { uploaded: 0, skipped }

  const tokens: string[] = []
  const chunkSize = 10
  for (let start = 0; start < files.length; start += chunkSize) {
    const chunk = files.slice(start, start + chunkSize)
    const range = `第 ${start + 1}–${start + chunk.length} 张`
    const chunkTokens = await step(`图片传到飞书失败（${range}），未修改该记录`, () => bitable.base.batchUploadFile(chunk))
    if (!Array.isArray(chunkTokens) || chunkTokens.length !== chunk.length) {
      throw new Error(`图片传到飞书失败（${range}）：返回的附件数和图片数对不上，未修改该记录`)
    }
    tokens.push(...chunkTokens)
  }

  const uploaded = files.map((file, index) => toAttachment(file, tokens[index]))
  // 传图要几秒，写回前再读一次原附件，免得冲掉这期间别人加的
  const existing = overwrite ? [] : await readExisting()
  const total = existing.length + uploaded.length
  if (total > MAX_ATTACHMENTS) {
    throw new Error(`写入前复核：原有 ${existing.length} + 本次 ${uploaded.length} = ${total} 个，超过 ${MAX_ATTACHMENTS} 个上限，未修改该记录`)
  }
  const ok = await step('写入记录失败', () => attachmentField.setValue(recordId, [...existing, ...uploaded]))
  if (ok === false) throw new Error('写入记录失败：飞书没有确认写入')
  return { uploaded: uploaded.length, skipped }
}

export const feishuGateway: UploadGateway = {
  loadRecords: loadFeishuRecords,
  uploadFolder: uploadFolderToFeishu,
}

export const demoContext: PluginContext = {
  tableId: 'tbl_demo',
  tableName: '界面演示 · 商品资料表',
  modelFields: [
    { id: 'modelNum', name: 'modelNum' },
    { id: 'alternateModel', name: '备用型号（演示重匹配）' },
  ],
  attachmentFields: [
    { id: 'images', name: '上架图片' },
    { id: 'backupImages', name: '备用图片（演示重匹配）' },
  ],
  modelFieldId: 'modelNum',
  attachmentFieldId: 'images',
}

export const demoRecords: RecordEntry[] = [
  { recordId: 'rec_demo_1', modelText: 'A001', existingCount: 2 },
  { recordId: 'rec_demo_2', modelText: 'A002', existingCount: 0 },
  { recordId: 'rec_demo_3', modelText: 'DUP001', existingCount: 0 },
  { recordId: 'rec_demo_4', modelText: 'DUP001', existingCount: 1 },
  { recordId: 'rec_demo_5', modelText: 'SPACE 001', existingCount: 0 },
]

export function getDemoRecords(modelFieldId: string, attachmentFieldId: string): RecordEntry[] {
  return demoRecords.map((record) => ({
    ...record,
    modelText: modelFieldId === 'modelNum' ? record.modelText : `ALT-${record.modelText}`,
    existingCount: attachmentFieldId === 'images' ? record.existingCount : 0,
  }))
}
