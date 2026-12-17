import type { Request, Response } from 'express';
import { z } from 'zod';
import {
  DEFAULT_FDV_RENDER_API_URL,
  adaptRenderDegustacionToSurveyRow,
  sanitizeFdvText,
  validateFdvRenderEndpoint,
} from '../services/fdvDegustacionesAdapter';
import type { RawSupabaseSurvey } from '../services/supabaseModule1';
import {
  normalizeCanonicalSucursal,
  type CanonicalSucursal,
} from '../utils/regionalSyncClassifier';
import { resolveAuthorizedSucursalScope } from './masterDataErpHandler';
import { serverLogger } from './logger';
import type { AuthenticatedServerUser } from './supabaseAdminAuth';

/**
 * Puente BFF autenticado (server-to-server) entre Trade Marketing y el backend
 * de la App de Vendedores (`https://dashboard-fdv-planificador.onrender.com/api/degustaciones`).
 *
 * Protocolo exacto verificado contra `dashboard-fdv-planificador/server.ts` (`isAuthorizedTradeBridgeRequest`):
 * - Jamás envía `Authorization: Bearer ...` al puente FDV (FDV reserva `Authorization` para sesiones JWT de vendedores
 *   y desactiva el Trade Bridge si detecta cabecera `Authorization`).
 * - Envía `Origin: <PUBLIC_APP_ORIGIN>` (`https://trade-marketing-qi6j.onrender.com`), autorizado oficialmente
 *   en `TRADE_MARKETING_BRIDGE_ORIGINS` del servidor FDV.
 * - Si existe `FDV_PLANIFICADOR_API_TOKEN` (o `SYNC_SECRET_TOKEN` / `TRADE_MARKETING_API_KEY`) en el servidor,
 *   adjunta además `X-Sync-Token` y `X-Trade-Sync-Key` (exclusivamente en servidor, cero secretos en frontend).
 * - Aplica aislamiento estricto multisede (`OCCIDENTE` vs `CENTRO`) validado contra la sesión del usuario.
 */

const SAFE_FDV_ID_REGEX = /^[a-zA-Z0-9._:-]{3,140}$/;
const DEFAULT_TRADE_PUBLIC_ORIGIN = 'https://trade-marketing-qi6j.onrender.com';

export const SyncFdvPlanificadorDecisionSchema = z.object({
  estado: z.enum(['APROBADA', 'RECHAZADA', 'REALIZADA', 'SOLICITADA', 'CANCELADA']),
  promotoraAsignada: z.string().trim().max(160).optional(),
  notasTradeMarketing: z.string().trim().max(600).optional(),
  sucursal: z.string().trim().max(60).optional(),
});

export interface FdvPlanificadorProxyConfig {
  endpointUrl: string;
  /** Token secreto compartido opcional (`SYNC_SECRET_TOKEN` / `TRADE_MARKETING_API_KEY` en FDV) */
  apiToken: string;
  /** Origen oficial de Trade Marketing autorizado en `TRADE_MARKETING_BRIDGE_ORIGINS` de FDV */
  bridgeOrigin: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export function resolveFdvPlanificadorProxyConfigFromEnv(
  env: Record<string, string | undefined> = process.env
): FdvPlanificadorProxyConfig {
  const configuredEndpoint = validateFdvRenderEndpoint(
    env.FDV_PLANIFICADOR_API_URL || env.VITE_FDV_PLANIFICADOR_API_URL || DEFAULT_FDV_RENDER_API_URL
  );
  const apiToken = String(
    env.FDV_PLANIFICADOR_API_TOKEN ||
      env.FDV_PLANIFICADOR_SYNC_TOKEN ||
      env.FDV_PLANIFICADOR_BEARER_TOKEN ||
      ''
  ).trim();
  const rawOrigin = String(env.PUBLIC_APP_ORIGIN || DEFAULT_TRADE_PUBLIC_ORIGIN).trim();
  let bridgeOrigin = DEFAULT_TRADE_PUBLIC_ORIGIN;
  try {
    const u = new URL(rawOrigin);
    if (u.protocol === 'https:') {
      bridgeOrigin = u.origin;
    }
  } catch {
    bridgeOrigin = DEFAULT_TRADE_PUBLIC_ORIGIN;
  }

  return {
    endpointUrl: configuredEndpoint || DEFAULT_FDV_RENDER_API_URL,
    apiToken,
    bridgeOrigin,
    timeoutMs: 14_000,
  };
}

function buildUpstreamBridgeHeaders(
  config: FdvPlanificadorProxyConfig,
  branch: CanonicalSucursal,
  extra?: Record<string, string>
): Record<string, string> {
  // IMPORTANTE: Nunca incluir `Authorization` aquí; `dashboard-fdv-planificador`
  // exige `!req.headers.authorization` para activar `isAuthorizedTradeBridgeRequest`.
  return {
    Accept: 'application/json',
    Origin: config.bridgeOrigin || DEFAULT_TRADE_PUBLIC_ORIGIN,
    'X-Active-Sucursal': branch,
    ...(config.apiToken
      ? {
          'X-Sync-Token': config.apiToken,
          'X-Trade-Sync-Key': config.apiToken,
        }
      : {}),
    ...extra,
  };
}

function resolveAllowedCanonicalBranches(
  actor: AuthenticatedServerUser,
  querySucursal?: unknown,
  queryRegion?: unknown,
  queryRegions?: unknown
):
  | { ok: true; branches: CanonicalSucursal[] }
  | { ok: false; status: number; code: string; error: string } {
  const scope = resolveAuthorizedSucursalScope(actor, querySucursal, queryRegion, queryRegions);
  if (!scope.ok) {
    return scope;
  }

  const branchSet = new Set<CanonicalSucursal>();
  if (scope.regions && scope.regions.length > 0) {
    for (const r of scope.regions) {
      const norm = normalizeCanonicalSucursal(r);
      if (norm) branchSet.add(norm);
    }
  } else if (scope.region) {
    const norm = normalizeCanonicalSucursal(scope.region);
    if (norm) branchSet.add(norm);
  } else if (scope.sucursal) {
    const norm = normalizeCanonicalSucursal(scope.sucursal);
    if (norm) branchSet.add(norm);
  }

  if (branchSet.size === 0) {
    return { ok: true, branches: ['OCCIDENTE', 'CENTRO'] };
  }

  return { ok: true, branches: Array.from(branchSet) };
}

function extractRawItemsFromFdvResponse(rawText: string): unknown[] {
  if (!rawText || rawText.length > 5 * 1024 * 1024) return [];
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      if (Array.isArray(obj.data)) return obj.data;
      if (Array.isArray(obj.degustaciones)) return obj.degustaciones;
      if (Array.isArray(obj.items)) return obj.items;
    }
  } catch {
    return [];
  }
  return [];
}

async function fetchBranchDegustacionesFromFdv(
  config: FdvPlanificadorProxyConfig,
  branch: CanonicalSucursal
): Promise<{ ok: boolean; status: number; rows: RawSupabaseSurvey[] }> {
  const fetcher = config.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1500, Math.min(25_000, config.timeoutMs ?? 14_000));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const url = `${config.endpointUrl}?sucursal=${encodeURIComponent(branch)}`;
    const res = await fetcher(url, {
      method: 'GET',
      headers: buildUpstreamBridgeHeaders(config, branch, { 'Cache-Control': 'no-cache' }),
      signal: controller.signal,
    });

    if (!res.ok) {
      return { ok: false, status: res.status, rows: [] };
    }

    const rawText = await res.text();
    const rawItems = extractRawItemsFromFdvResponse(rawText);
    const adapted: RawSupabaseSurvey[] = [];
    for (const item of rawItems) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const enrichedItem = {
        ...(item as Record<string, unknown>),
        sucursal: (item as Record<string, unknown>).sucursal ?? branch,
      };
      const row = adaptRenderDegustacionToSurveyRow(enrichedItem);
      if (row) {
        const rowBranch = normalizeCanonicalSucursal(row.sucursal ?? row.region);
        if (!rowBranch || rowBranch === branch) {
          adapted.push(row);
        }
      }
    }
    return { ok: true, status: res.status, rows: adapted };
  } finally {
    clearTimeout(timer);
  }
}

export function createFdvPlanificadorProxyHandlers(
  configOverride?: Partial<FdvPlanificadorProxyConfig>
) {
  const getConfig = (): FdvPlanificadorProxyConfig => {
    const envCfg = resolveFdvPlanificadorProxyConfigFromEnv();
    return {
      endpointUrl: configOverride?.endpointUrl ?? envCfg.endpointUrl,
      apiToken: configOverride?.apiToken !== undefined ? configOverride.apiToken : envCfg.apiToken,
      bridgeOrigin: configOverride?.bridgeOrigin ?? envCfg.bridgeOrigin,
      timeoutMs: configOverride?.timeoutMs ?? envCfg.timeoutMs,
      fetchImpl: configOverride?.fetchImpl,
    };
  };

  return {
    async handleListPlanificadorDegustaciones(req: Request, res: Response): Promise<void> {
      const actor = req.authUser;
      if (!actor) {
        res.status(401).json({ error: 'Sesión requerida.', code: 'AUTH_REQUIRED' });
        return;
      }

      const branchResolution = resolveAllowedCanonicalBranches(
        actor,
        req.query.sucursal,
        req.query.region,
        req.query.regions
      );
      if (!branchResolution.ok) {
        res
          .status(branchResolution.status)
          .json({ error: branchResolution.error, code: branchResolution.code });
        return;
      }

      const cfg = getConfig();
      res.setHeader('Cache-Control', 'no-store');

      try {
        const results = await Promise.all(
          branchResolution.branches.map((branch) =>
            fetchBranchDegustacionesFromFdv(cfg, branch).catch((err) => {
              serverLogger.warn('fdv_planificador_proxy_branch_failed', {
                branch,
                message: err instanceof Error ? err.message : String(err),
              });
              return { ok: false, status: 502, rows: [] as RawSupabaseSurvey[] };
            })
          )
        );

        const dedupById = new Map<string, RawSupabaseSurvey>();
        for (const branchRes of results) {
          for (const row of branchRes.rows) {
            if (!dedupById.has(row.id)) {
              dedupById.set(row.id, row);
            }
          }
        }

        const anyUpstreamOk = results.some((r) => r.ok);
        const data = Array.from(dedupById.values());
        res.status(200).json({
          ok: anyUpstreamOk,
          configured: true,
          authMode: cfg.apiToken ? 'sync_token_and_origin' : 'bridge_origin',
          source: 'fdv_planificador_proxy',
          branches: branchResolution.branches,
          total: data.length,
          data,
        });
      } catch (err) {
        serverLogger.error('fdv_planificador_proxy_list_failed', {
          userId: actor.id,
          message: err instanceof Error ? err.message : String(err),
        });
        res.status(502).json({
          error: 'No se pudo consultar la App de Vendedores (FDV Planificador).',
          code: 'FDV_PLANIFICADOR_UPSTREAM_ERROR',
        });
      }
    },

    async handleSyncPlanificadorDecision(req: Request, res: Response): Promise<void> {
      const actor = req.authUser;
      if (!actor) {
        res.status(401).json({ error: 'Sesión requerida.', code: 'AUTH_REQUIRED' });
        return;
      }

      const rawId = String(req.params.id ?? '').trim();
      if (!SAFE_FDV_ID_REGEX.test(rawId)) {
        res.status(400).json({
          error: 'Identificador de degustación inválido.',
          code: 'INVALID_DEGUSTACION_ID',
        });
        return;
      }

      const parsed = SyncFdvPlanificadorDecisionSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Payload de sincronización inválido.',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      const branchResolution = resolveAllowedCanonicalBranches(
        actor,
        parsed.data.sucursal,
        undefined,
        undefined
      );
      if (!branchResolution.ok) {
        res
          .status(branchResolution.status)
          .json({ error: branchResolution.error, code: branchResolution.code });
        return;
      }

      const requestedBranch = parsed.data.sucursal
        ? normalizeCanonicalSucursal(parsed.data.sucursal)
        : null;
      if (requestedBranch && !branchResolution.branches.includes(requestedBranch)) {
        res.status(403).json({
          error: `Acceso denegado: tu cuenta no puede sincronizar degustaciones de ${requestedBranch}.`,
          code: 'FORBIDDEN_REGION_ACCESS',
        });
        return;
      }

      const targetBranch: CanonicalSucursal =
        requestedBranch ?? branchResolution.branches[0] ?? 'OCCIDENTE';

      const cfg = getConfig();
      res.setHeader('Cache-Control', 'no-store');

      const fetcher = cfg.fetchImpl ?? fetch;
      const timeoutMs = Math.max(1500, Math.min(15_000, cfg.timeoutMs ?? 10_000));
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const upstreamRes = await fetcher(
          `${cfg.endpointUrl}/${encodeURIComponent(rawId)}`,
          {
            method: 'PUT',
            headers: buildUpstreamBridgeHeaders(cfg, targetBranch, {
              'Content-Type': 'application/json',
            }),
            body: JSON.stringify({
              estado: parsed.data.estado,
              sucursal: targetBranch,
              ...(parsed.data.promotoraAsignada !== undefined
                ? { promotoraAsignada: sanitizeFdvText(parsed.data.promotoraAsignada, 140) }
                : {}),
              ...(parsed.data.notasTradeMarketing !== undefined
                ? { notasTradeMarketing: sanitizeFdvText(parsed.data.notasTradeMarketing, 500) }
                : {}),
              updatedAt: new Date().toISOString(),
            }),
            signal: controller.signal,
          }
        );

        res.status(upstreamRes.ok ? 200 : 502).json({
          ok: upstreamRes.ok,
          configured: true,
          upstreamStatus: upstreamRes.status,
          id: rawId,
          sucursal: targetBranch,
        });
      } catch (err) {
        serverLogger.warn('fdv_planificador_proxy_sync_failed', {
          userId: actor.id,
          id: rawId,
          branch: targetBranch,
          message: err instanceof Error ? err.message : String(err),
        });
        res.status(502).json({
          ok: false,
          configured: true,
          error: 'No se pudo sincronizar la decisión hacia FDV Planificador.',
          code: 'FDV_PLANIFICADOR_SYNC_ERROR',
        });
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export const defaultFdvPlanificadorProxyHandlers = createFdvPlanificadorProxyHandlers();
