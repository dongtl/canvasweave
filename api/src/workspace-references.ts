import type {Asset} from './contracts.js';
import {fail, nonempty, object} from './domain.js';

/** Review observations have their own identity; node AssetRef versions stay numeric. */
export function validateWorkspaceReferences(value: unknown, assets: Asset[], taskId: string): void {
  const owned = new Map(assets.filter(asset => asset.taskId === taskId).map(asset => [asset.id, asset]));
  const visit = (value: unknown, depth: number): void => {
    if (depth > 40) fail('INVALID_ASSET', 'Workspace reference nesting is too deep');
    if (Array.isArray(value)) { for (const item of value) visit(item, depth + 1); return; }
    if (!object(value)) return;
    if (value.taskId !== undefined && value.taskId !== taskId) fail('INVALID_ASSET', 'Workspace reference does not belong to this task');
    if (Object.hasOwn(value, 'assetId')) {
      const asset = nonempty(value.assetId, 128) ? owned.get(value.assetId) : undefined;
      if (!asset) return fail('INVALID_ASSET', 'Workspace reference does not match a task asset');
      if (value.documentImage === true && !asset.mimeType.startsWith('image/')) {
        fail('INVALID_ASSET', 'Extract the document image as a separate task asset before saving an image review');
      }
      const observationVersion = asset.version === undefined && typeof value.version === 'string' && value.version === asset.createdAt;
      if ((value.version !== undefined && !observationVersion &&
        (!Number.isSafeInteger(value.version) || Number(value.version) < 1 || value.version !== asset.version)) ||
        (value.mimeType !== undefined && value.mimeType !== asset.mimeType)) {
        fail('INVALID_ASSET', 'Workspace reference version or media type does not match the task asset');
      }
      // Storage bytes are authoritative. Legacy extracted images may only have imageSha256.
      const storage = object(asset.metadata.storage) ? asset.metadata.storage : undefined;
      const expectedHash = storage?.sha256 ?? asset.metadata.imageSha256;
      const hashFields = ['sourceHash', 'sha256'].filter(key => Object.hasOwn(value, key));
      if ((observationVersion && !hashFields.length) || hashFields.some(key =>
        typeof value[key] !== 'string' || !/^[a-f0-9]{64}$/.test(value[key]) || value[key] !== expectedHash)) {
        fail('INVALID_ASSET', 'Workspace reference hash does not match the stored task asset');
      }
    }
    for (const item of Object.values(value)) visit(item, depth + 1);
  };
  visit(value, 0);
}
