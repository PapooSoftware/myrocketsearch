// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The setup status report for the administration (K-037).
 *
 * GET delivers the last stored report, POST runs the check afresh and stores the
 * result. Separate because loading the page should not hit MongoDB and
 * OpenSearch every time: only the "check again" button (POST) does that, and so
 * does the start of the service.
 *
 * The routes deliberately live in this file and not in `src/admin/routes.ts`:
 * a parallel loop works on the metrics there, and two changes in the same file
 * are a merge without benefit.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { requireAdmin, type AuthService } from "../auth/user.ts";
import { ERROR_CODES, HttpError } from "../http/errors.ts";
import type { StateStore } from "../config/store.ts";
import type { DoctorReport, StoredDoctorReport } from "./doctor.ts";

/** Key in the state store; the same store the rebuild uses. */
export const DOCTOR_STATE_KEY = "setup.doctor";

export interface SetupRoutesOptions {
  basePath: string;
  /** The facade from `createSessionAuthorizer`, or the `AuthService`. */
  auth: Pick<AuthService, "resolveUser">;
  adminRoles: string[];
  state: StateStore;
  /** Runs the check; the caller selects the sources. */
  run: () => Promise<DoctorReport>;
}

export type { StoredDoctorReport };

const EMPTY: StoredDoctorReport = { ok: null, checkedAt: null, checks: [] };

/**
 * The stored report. A broken entry is no server error: the view then shows
 * "not checked yet" and the button fills it anew.
 */
export function readDoctorReport(state: StateStore): StoredDoctorReport {
  const raw = state.get(DOCTOR_STATE_KEY);
  if (raw === undefined) return EMPTY;
  try {
    const parsed = JSON.parse(raw) as Partial<DoctorReport>;
    if (typeof parsed.ok !== "boolean" || !Array.isArray(parsed.checks)) return EMPTY;
    return { ok: parsed.ok, checkedAt: typeof parsed.checkedAt === "string" ? parsed.checkedAt : null, checks: parsed.checks };
  } catch {
    return EMPTY;
  }
}

export function storeDoctorReport(state: StateStore, report: DoctorReport): void {
  state.set(DOCTOR_STATE_KEY, JSON.stringify(report));
}

async function identify(request: FastifyRequest, options: SetupRoutesOptions): Promise<void> {
  const user = await options.auth.resolveUser(request.headers, request.ip);
  requireAdmin(user, options.adminRoles);
}

export function registerSetupCheckRoutes(app: FastifyInstance, options: SetupRoutesOptions): void {
  app.get(`${options.basePath}/api/admin/setup-check`, async (request) => {
    await identify(request, options);
    return readDoctorReport(options.state);
  });

  // One run at a time: the button could be pressed several times, and every run
  // signs in anew and loads every service (finding of the cold review). A second
  // call during a running one receives its result.
  let running: Promise<DoctorReport> | undefined;

  app.post(`${options.basePath}/api/admin/setup-check`, async (request) => {
    await identify(request, options);
    if (running !== undefined) return running;
    running = (async () => {
      try {
        const report = await options.run();
        storeDoctorReport(options.state, report);
        return report;
      } catch (error) {
        // The check should not become an error itself: an unreachable service is
        // the result, not the abort.
        throw new HttpError(503, `The check could not run: ${(error as Error).message}`, ERROR_CODES.serviceUnavailable);
      } finally {
        running = undefined;
      }
    })();
    return running;
  });
}
