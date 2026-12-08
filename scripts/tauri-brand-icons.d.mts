import type { TauriBrandProfile } from './tauri-brand-contract.mjs';

export const DOMON_ICON_FILENAMES: readonly string[];

export function renderBrandSvg(profile: TauriBrandProfile): string;
export function buildBrandIconBuffers(profile: TauriBrandProfile): Readonly<Record<string, Buffer>>;
export function generateBrandIconSet(
  profile: TauriBrandProfile,
  outDir: string,
): { readonly outDir: string; readonly files: readonly string[] };
export function verifyBrandIconSet(
  profile: TauriBrandProfile,
  iconsDir: string,
): {
  readonly ok: boolean;
  readonly mismatches: readonly { readonly file: string; readonly reason: 'missing' | 'content-mismatch' }[];
};
