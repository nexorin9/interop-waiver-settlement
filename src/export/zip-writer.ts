/**
 * 最小 ZIP 写入器（零依赖）。
 *
 * xlsx 本质是一个 ZIP 容器：医保办要拿到的《互认减免核对表》xlsx 版就是
 * 这个容器。读侧在 `src/adapters/zip.ts`，写侧在本文件——**读写的容器格式
 * 必须一致**，所以两侧共用同一套约定：deflate 压缩、不写修改时间。
 *
 * **不写修改时间**是硬要求：核对表是逐条可举证的产物，同一批数据两次导出
 * 必须逐字节一致（哈希对得上才能证明「导出的就是这一批」）。ZIP 头里写了
 * 时间戳就做不到这一点，所以这里固定写 0。
 *
 * 不做通用 zip 工具：不处理 zip64、不处理加密、不写目录项。
 */
import { deflateRawSync } from 'node:zlib';

/** CRC32 表（一次性建好，之后每字节只查表）。 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC32（ZIP 条目校验用）。 */
export function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** 一个待写入的 ZIP 条目。 */
export interface ZipEntry {
  /** 条目名（如 `xl/worksheets/sheet1.xml`）。 */
  name: string;
  /** 条目内容。 */
  data: Buffer | string;
}

/**
 * 把若干文件打成一个 ZIP（deflate，固定压缩级别，不写时间戳）。
 *
 * 同样的输入 → 同样的字节：压缩级别固定、条目顺序即入参顺序、时间戳恒为 0。
 */
export function zip(files: readonly ZipEntry[]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const data = typeof file.data === 'string' ? Buffer.from(file.data, 'utf8') : file.data;
    const compressed = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);

    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6); // UTF-8 文件名标志位
    header.writeUInt16LE(8, 8); // deflate
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBuf.length, 26);
    local.push(header, nameBuf, compressed);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(compressed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBuf.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBuf);

    offset += 30 + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, centralBuf, eocd]);
}
