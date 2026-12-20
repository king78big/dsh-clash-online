/**
 * 最小 ZIP 读取器。
 *
 * 只为一件小事存在：把官方 sing-box release 的 zip 里的那个可执行文件
 * 抠出来。Node 标准库没有解压能力，而为了解一个 zip 去依赖一个第三方包，
 * 会让这个插件的安装多一层「pnpm 忽略构建脚本」的坑 —— 那正是插件生态
 * 里最常见的装不上原因。
 *
 * 所以这里只实现「读取中央目录、找到条目、按 stored/deflate 解一个条目」，
 * 够用且没有攻击面扩张：
 *
 *   - 只支持单条目解压，不做目录遍历，不会写出用户没指定的路径
 *   - 路径来自 zip 内部的条目名，但调用方必须自己决定落地文件名
 *   - 只认 STORED(0) 与 DEFLATE(8)，其它压缩方式直接报错而不是猜
 */

import { inflateRawSync } from 'node:zlib'

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50

/**
 * 从 zip 里解出第一个文件名满足 `predicate` 的条目。
 *
 * @param {Buffer} buffer 整个 zip 的字节
 * @param {(name: string, size: number) => boolean} predicate 选哪个条目
 * @returns {{name: string, data: Buffer} | null} 找不到返回 null
 */
export function extractFirst(buffer, predicate) {
  const entry = listEntries(buffer).find((item) => predicate(item.name, item.size))
  if (!entry) return null
  return { name: entry.name, data: readEntry(buffer, entry) }
}

/**
 * 列出 zip 里的所有条目。只读中央目录 —— 那是唯一权威的索引，
 * 逐个扫 local header 会在遇到 data descriptor 时错位。
 *
 * @param {Buffer} buffer
 * @returns {Array<{name: string, method: number, size: number, compressedSize: number, offset: number}>}
 */
export function listEntries(buffer) {
  const eocd = findEocd(buffer)
  if (eocd < 0) throw new Error('这不是一个 zip：找不到中央目录结尾。')
  const count = buffer.readUInt16LE(eocd + 10)
  let cursor = buffer.readUInt32LE(eocd + 16)
  const entries = []
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > buffer.length) break
    if (buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) break
    const method = buffer.readUInt16LE(cursor + 10)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const size = buffer.readUInt32LE(cursor + 24)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const offset = buffer.readUInt32LE(cursor + 42)
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength)
    entries.push({ name, method, size, compressedSize, offset })
    cursor += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

/**
 * 读一个条目的内容。
 *
 * @param {Buffer} buffer
 * @param {{name: string, method: number, size: number, compressedSize: number, offset: number}} entry
 * @returns {Buffer}
 */
export function readEntry(buffer, entry) {
  const at = entry.offset
  if (buffer.readUInt32LE(at) !== LOCAL_SIGNATURE) {
    throw new Error(`zip 条目 ${entry.name} 的本地头损坏。`)
  }
  // 本地头的文件名/扩展区长度可能与中央目录不同，必须按本地头重新算。
  const nameLength = buffer.readUInt16LE(at + 26)
  const extraLength = buffer.readUInt16LE(at + 28)
  const start = at + 30 + nameLength + extraLength
  const raw = buffer.subarray(start, start + entry.compressedSize)
  if (entry.method === 0) return Buffer.from(raw)
  if (entry.method === 8) {
    const data = inflateRawSync(raw)
    if (data.length !== entry.size) {
      throw new Error(`zip 条目 ${entry.name} 解压后长度不符。`)
    }
    return data
  }
  throw new Error(`zip 条目 ${entry.name} 用了不支持的压缩方式 ${entry.method}。`)
}

/** 从尾部往前找中央目录结尾；注释最长 65535 字节。 */
function findEocd(buffer) {
  const limit = Math.max(0, buffer.length - 65557)
  for (let at = buffer.length - 22; at >= limit; at -= 1) {
    if (buffer.readUInt32LE(at) === EOCD_SIGNATURE) return at
  }
  return -1
}
