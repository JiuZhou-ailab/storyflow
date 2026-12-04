import { open } from 'node:fs/promises';

/** Append a record while the caller holds the file's mutation lock. */
export async function appendJsonlRecord(filePath: string, entry: object): Promise<void> {
  const line = JSON.stringify(entry) + '\n';
  const file = await open(filePath, 'a+');
  try {
    const { size } = await file.stat();
    let separator = '';
    if (size > 0) {
      const lastByte = Buffer.alloc(1);
      const { bytesRead } = await file.read(lastByte, 0, 1, size - 1);
      // Preserve the existing tail, whether it is complete or truncated.
      if (bytesRead === 1 && lastByte[0] !== 0x0a) separator = '\n';
    }
    await file.appendFile(separator + line, 'utf-8');
  } finally {
    await file.close();
  }
}
