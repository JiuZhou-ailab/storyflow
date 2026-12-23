import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { storeAttachmentFiles } from '../attachment-storage'

const attachmentsDir = process.argv[2]
const name = 'source.docx'
const path = join(attachmentsDir, name)
const data = await readFile(path)
await storeAttachmentFiles({
  attachment: {
    type: 'office',
    path,
    name,
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    size: data.length,
    base64: data.toString('base64'),
  },
  attachmentsDir,
  id: 'test',
  safeName: name,
  validateWritePath: async path => path,
  imageProcessor: {
    getMetadata: async () => null,
    process: async () => { throw new Error('not an image') },
  },
  logger: console,
})
