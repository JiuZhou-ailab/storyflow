// input: A manuscript's absolute path and an image address written in it
// output: An address the renderer can load
// pos: Maps images stored next to a manuscript to the authorized project media protocol

export function manuscriptImageSrc(documentPath: string, src: string): string {
  // Web, data and other absolute addresses load as they are.
  if (!src || /^([a-z][a-z\d+.-]*:|\/\/|#)/i.test(src)) return src
  let relative = src.replace(/[?#].*$/, '')
  try {
    relative = decodeURIComponent(relative)
  } catch {
    // A file name may contain a bare percent sign.
  }
  const segments = documentPath.replace(/\\/g, '/').split('/').slice(0, -1)
  for (const segment of relative.replace(/\\/g, '/').split('/')) {
    if (segment === '..') segments.pop()
    else if (segment && segment !== '.') segments.push(segment)
  }
  return `workspace-file://media/${encodeURIComponent(segments.join('/'))}`
}
