// Types for upgrade-manifest.mjs, which its test imports.
export interface Change {
  slug: string;
  file: string;
  change: Record<string, unknown>;
}
export type Manifest = { release: string; changes: string[] } & Record<string, unknown[]>;
export const UPGRADE: string;
export const CHANGES: string;
export const SECTIONS: Record<string, { required: string[]; optional: string[] }>;
export const GOES_RED_KINDS: string[];
export const MOVES: RegExp[];
export const DEPENDENCY_PINS: RegExp[];
export const MAJOR_KINDS: string[];
export function parseVersion(version: string): [number, number, number, number] | null;
export function compareVersions(a: string, b: string): number;
export function nextMinor(version: string): string;
export function defaultError(kind: string, release: string): string;
export function validateChange(slug: string, change: unknown): string[];
export function readChanges(dir?: string): Change[];
export function assemble(changes: Change[], current: string, root: string, derived?: Map<string, Step[]>): Map<string, Manifest>;
export function render(manifest: Manifest): string;
export const GATED_FROM: string;
export const BACKFILLED: string[];
export interface Step {
  when: string;
  do: string;
  apply?: string;
}
export interface RaisedPeer {
  peer: string;
  range: string;
  floor: string;
  optional: boolean;
}
export interface PeerManifest {
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}
export function peerIntervals(range: unknown): { floor: string; ceiling: string | null }[] | null;
export function peerRange(range: unknown): { floor: string; ceiling: string | null } | null;
export function droppedPeerMajors(before: unknown, after: unknown): string[];
export function peerMoves(before: PeerManifest, after: PeerManifest): { raised: RaisedPeer[]; other: boolean };
export function peerStep(name: string, raised: RaisedPeer): Step;
export function peerFloorSteps(root: string, current: string): Map<string, Step[]>;
