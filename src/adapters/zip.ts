/**
 * 最小 ZIP 读取器（零依赖）。
 *
 * 只覆盖 OOXML 工作簿真正用到的那部分能力：读中央目录、按名字取条目、
 * 按 stored / deflate 解压。xlsx 本质是一个 ZIP 容器，医保办从平台拿到的
 * 减免明细就是这个容器；能不能打开它，决定了后面所有判定有没有输入。
 *
 * 不做通用 zip 工具：不处理 zip64、不处理加密、不写文件。
 */
import { inflateRawSync } from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const MAX_COMMENT = 0xffff;

export class NotAZipError extends Error {
  constructor(message = 'not_a_zip: 文件不是 ZIP 容器（xlsx 魔数缺失）') {
    super(message);
    this.name = 'NotAZipError';
  }
}

/** 判断字节流是否是 ZIP 容器（OOXML 的魔数是 "PK\x03\x04"）。 */
export function looksLikeZip(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

/**
 * 读取 ZIP 全部条目，返回「条目名 → 解压后内容」。
 * 抛 NotAZipError 表示这不是 ZIP；抛 Error 表示 ZIP 结构损坏（两者处置不同）。
 */
export function readZipEntries(buf: Buffer): Map<string, Buffer> {
  if (!looksLikeZip(buf)) throw new NotAZipError();
  const eocd = findEndOfCentralDirectory(buf);
  const entryCount = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const entries = new Map<string, Buffer>();

  for (let i = 0; i < entryCount; i += 1) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== CEN_SIG) {
      throw new Error('bad_zip: 中央目录条目损坏');
    }
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLen);

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`bad_zip: 条目 ${name} 的本地头损坏`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compressedSize);
    entries.set(name, method === 0 ? Buffer.from(raw) : inflateRawSync(raw));

    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function findEndOfCentralDirectory(buf: Buffer): number {
  const minStart = Math.max(0, buf.length - 22 - MAX_COMMENT);
  for (let i = buf.length - 22; i >= minStart; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  throw new Error('bad_zip: 找不到中央目录结束记录');
}
