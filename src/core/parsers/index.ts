import { parseEpub } from './epub';
import type { ParsedBook } from './types';

export type { ParsedBook } from './types';

/** 按扩展名选择解析器。后续支持 TXT / HTML / DOCX 时在这里加分支 */
export async function parseBookFile(file: File): Promise<ParsedBook> {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'epub':
      return parseEpub(file);
    default:
      throw new Error(`暂不支持的格式：.${ext}`);
  }
}
