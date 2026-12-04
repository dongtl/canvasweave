import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

export interface StorageLocation {
  backend: 'local' | 'oss'; key: string; bucket?: string; endpoint?: string;
  byteSize: number; sha256: string;
}
const validId = (id: string) => {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('无效的文件标识');
  return id;
};
const digest = (data: Buffer) => ({byteSize:data.length,sha256:createHash('sha256').update(data).digest('hex')});

export interface FileStore {
  save(id: string, data: Buffer): Promise<void>;
  read(id: string, location?: StorageLocation): Promise<Buffer>;
  remove(id: string, location?: StorageLocation): Promise<void>;
  location?(id: string, data: Buffer): StorageLocation;
}
export class LocalFileStore implements FileStore {
  constructor(private root: string) {}
  async initialize() { await mkdir(this.root, { recursive: true }); }
  private path(id: string, location?: StorageLocation) {
    const key = validId(id);
    if (location && (location.backend !== 'local' || location.key !== key)) {
      throw new Error('素材没有有效的本地文件位置');
    }
    return join(this.root, key);
  }
  location(id: string, data: Buffer): StorageLocation { return {backend:'local',key:validId(id),...digest(data)}; }
  async save(id: string, data: Buffer) {
    const temp = join(this.root, `.${validId(id)}.tmp`);
    await writeFile(temp, data, { flag: 'wx' });
    try { await rename(temp, this.path(id)); }
    catch (error) { await rm(temp, { force: true }); throw error; }
  }
  async read(id: string, location?: StorageLocation) { return readFile(this.path(id, location)); }
  async remove(id: string, location?: StorageLocation) { await rm(this.path(id, location), { force: true }); }
}
