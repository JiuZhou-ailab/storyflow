// input: Name of a file opened outside the embedded preview
// output: Format-specific icon with a generic fallback
// pos: FileViewer external preview placeholder
import { File, FileArchive, FileAudio, FileImage, FileSpreadsheet, FileText, FileVideo, Package, Presentation } from 'lucide-react'

export function externalFileIcon(fileName: string) {
  if (/\.(docx?|odt)$/i.test(fileName)) return FileText
  if (/\.(zip|tar|gz|rar|7z)$/i.test(fileName)) return FileArchive
  if (/\.(xlsx?|xlsm)$/i.test(fileName)) return FileSpreadsheet
  if (/\.pptx?$/i.test(fileName)) return Presentation
  if (/\.(mp3|wav|flac|aac)$/i.test(fileName)) return FileAudio
  if (/\.(avi|mkv)$/i.test(fileName)) return FileVideo
  if (/\.(heic|heif|tiff?)$/i.test(fileName)) return FileImage
  if (/\.(dmg|pkg|exe|msi)$/i.test(fileName)) return Package
  return File
}
