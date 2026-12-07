// SPDX-License-Identifier: AGPL-3.0-only

/** Types shared by the administration (operation). */

import type { StoredDoctorReport } from "../setup/doctor.ts";
import type { BuildProgress } from "../index/build.ts";

export interface AdminStatus {
  /** The service's version, read from `package.json` (K-097). */
  version: string;
  alias: string;
  index: string | null;
  /** The analyzer profile of the index (K-096): configured and built. */
  language: { configured: string; built: string | null };
  documents: number;
  mongo: { expectedDocuments: number; rooms: number };
  stream: { resumeToken: boolean; lastEventAt: string | null; lagSeconds: number | null; backlog: number };
  lastReconcile: { at: string | null; reports: number | null; error: string | null };
  /** The first index build the indexer is running (K-100); `null` is "none". */
  build: BuildProgress | null;
  /** Report from the loader in the browser; `null` while none has arrived. */
  client: { anchorFound: boolean; mode: string | null; seenAt: string | null } | null;
  reindex: { running: boolean; index?: string; indexed: number; total: number; error?: string } | null;
  /** Report of the setup (K-037); `null` means "not checked yet". */
  setup: StoredDoctorReport;
}

/** Operational status without the parts the route adds itself. */
export type AdminBaseStatus = Omit<AdminStatus, "version" | "client" | "reindex" | "setup">;

export interface ReindexController {
  /** Starts the rebuild; throws 409 if one is already running. */
  start(): Promise<{ index?: string }>;
  state(): NonNullable<AdminStatus["reindex"]>;
}
