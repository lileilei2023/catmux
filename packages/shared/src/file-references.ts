const PATH_SUFFIX = 'html?|md|markdown|pdf|png|jpe?g|gif|webp|avif|bmp|ico|svg|csv|tsv|xlsx?|ods|docx?|pptx?|mp4|mov|webm|m4v|mp3|wav|m4a|ogg|oga|flac|aac';
const suffix = new RegExp('\\.(' + PATH_SUFFIX + ')$', 'i');
export const isDeliverable = (file: string): boolean => suffix.test(file);

export function mediaKind(file: string): 'image' | 'pdf' | 'video' | 'audio' | null {
  if (/\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i.test(file)) return 'image';
  if (/\.pdf$/i.test(file)) return 'pdf';
  if (/\.(mp4|mov|webm|m4v)$/i.test(file)) return 'video';
  if (/\.(mp3|wav|m4a|ogg|oga|flac|aac)$/i.test(file)) return 'audio';
  return null;
}

/** The path inside a Markdown destination or a bare path (optionally with a line anchor). */
export function fileReference(target: string): string | null {
  let file = target.trim().replace(/^<|>$/g, '').replace(/^@(?!\/)/, '');
  if (file.startsWith('@/')) file = file.slice(1);
  file = file.replace(/(?::\d+|#L\d+(?:-L\d+)?)$/, '');
  if (/%[0-9a-f]{2}/i.test(file)) {
    try { file = decodeURIComponent(file); } catch { return null; }
  }
  if (!isDeliverable(file) || /[\\\x00-\x1f\x7f]/.test(file) || /^(?:[a-z]+:|\/\/)/i.test(file)) return null;
  return file;
}

export function fileReferences(text: string): string[] {
  const found = new Set<string>();
  // Mask Markdown links and inline code so their labels/paths are not seen a second time.
  const bare = text.replace(/\[[^\]\n]*\]\((<[^>\n]+>|[^)\n]+)\)|`([^`\n]+)`|<((?:\/|~\/)[^>\n]+)>/g,
    (_match, dest, code, angle) => {
      const file = fileReference(dest ?? code ?? angle);
      if (file) found.add(file);
      return ' ';
    });
  for (const { file } of bareFileReferences(bare)) found.add(file);
  return [...found];
}

const barePattern = new RegExp('(^|[\\s"\'（【(，、：；])(@?(?:~/|/|\\./)?[^\\s"\u0060\'<>()[\\]{}，。！？；、：]+\\.(?:' +
  PATH_SUFFIX + ')(?::\\d+|#L\\d+(?:-L\\d+)?)?)(?=$|[\\s.,;!?，。！？；、：）】)\\]])', 'gim');

export function bareFileReferences(text: string): Array<{ at: number; label: string; file: string }> {
  return [...text.matchAll(barePattern)].flatMap(match => {
    const file = fileReference(match[2]);
    return file ? [{ at: match.index + match[1].length, label: match[2], file }] : [];
  });
}
