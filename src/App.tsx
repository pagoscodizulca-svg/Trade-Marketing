/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { Suspense, useCallback, useEffect, useState } from 'react';
import { LogOut, ShieldCheck } from 'lucide-react';
import { RoleGuard } from './components/auth/RoleGuard';
import { TradeAuthGate } from './components/auth/TradeAuthGate';
import { AppProvider, useApp } from './context/AppContext';
import { Header, MODULE_ALLOWED_ROLES, MainNavTab } from './components/common/Header';
import { DegustacionesRealtimeToastStack } from './components/common/DegustacionesNotificationBell';
import type { VerifiedAuthProfile } from './services/authService';
import { RegionGateSelector } from './components/region/RegionGateSelector';
import { AnimatedTabContainer } from './components/ui/AnimatedTabContainer';
import { lazyWithRetry } from './lib/lazyWithRetry';
import { pathForTab, resolveRoute } from './utils/appRouter';
import { formatCanonicalSucursalBadge } from './utils/regionalSyncClassifier';

const PopAndIncidenciasView = lazyWithRetry(
  () =>
    import('./components/pop/PopAndIncidenciasView').then((m) => ({
      default: m.PopAndIncidenciasView,
    })),
  'PopAndIncidenciasView'
);
const ClienteReadOnlyPortalView = lazyWithRetry(
  () =>
    import('./components/cliente/ClienteReadOnlyPortalView').then((m) => ({
      default: m.ClienteReadOnlyPortalView,
    })),
  'ClienteReadOnlyPortalView'
);

// Carga diferida por módulo con reintento ante micro-cortes móviles y chunks obsoletos post-despliegue
const ContraloriaView = lazyWithRetry(
  () => import('./components/contraloria/ContraloriaView').then((m) => ({ default: m.ContraloriaView })),
  'ContraloriaView'
);
const ScheduleMatrixView = lazyWithRetry(
  () => import('./components/schedule/ScheduleMatrixView').then((m) => ({ default: m.ScheduleMatrixView })),
  'ScheduleMatrixView'
);
const FieldPromotoraView = lazyWithRetry(
  () => import('./components/field/FieldPromotoraView').then((m) => ({ default: m.FieldPromotoraView })),
  'FieldPromotoraView'
);
const ExecutiveDashboard = lazyWithRetry(
  () => import('./components/dashboard/ExecutiveDashboard').then((m) => ({ default: m.ExecutiveDashboard })),
  'ExecutiveDashboard'
);
const PromotoraRutaPortalView = lazyWithRetry(
  () =>
    import('./components/portal/PromotoraRutaPortalView').then((m) => ({
      default: m.PromotoraRutaPortalView,
    })),
  'PromotoraRutaPortalView'
);
const UserManagementView = lazyWithRetry(
  () =>
    import('./components/users/UserManagementView').then((m) => ({
      default: m.UserManagementView,
    })),
  'UserManagementView'
);
const MasterDataManagementView = lazyWithRetry(
  () =>
    import('./components/masters/MasterDataManagementView').then((m) => ({
      default: m.MasterDataManagementView,
    })),
  'MasterDataManagementView'
);

function isPromotoraPortalPath(pathname?: string): boolean {
  const rawPath =
    pathname ?? (typeof window !== 'undefined' ? window.location.pathname : '');
  const cleanPath = rawPath.replace(/\/+$/, '').toLowerCase();
  return cleanPath === '/portal' || cleanPath.startsWith('/portal/');
}

function navigateToTabPath(tab: MainNavTab): void {
  if (typeof window === 'undefined') return;
  const target = pathForTab(tab);
  const current = window.location.pathname.replace(/\/+$/, '').toLowerCase() || '/';
  if (current !== target) window.history.pushState({}, '', target);
}

const MainAppContent: React.FC<{
  authProfile: VerifiedAuthProfile;
  isLocalDevWorkstation: boolean;
  onSignOut: () => Promise<void>;
}> = ({ authProfile, isLocalDevWorkstation, onSignOut }) => {
  const defaultHomeTab: MainNavTab =
    authProfile.iamRole === 'contraloria' ? 'contraloria' : 'promotoras';

  const initialRoute = resolveRoute(typeof window !== 'undefined' ? window.location.pathname : '/');
  const [activeTab, setActiveTabState] = useState<MainNavTab>(() =>
    initialRoute.kind === 'tab' ? initialRoute.tab : defaultHomeTab
  );

  const setActiveTab = useCallback((nextTab: MainNavTab) => {
    setActiveTabState(nextTab);
    navigateToTabPath(nextTab);
  }, []);

  useEffect(() => {
    // URL canónica al entrar por "/"
    if (typeof window !== 'undefined' && resolveRoute(window.location.pathname).kind === 'home') {
      window.history.replaceState({}, '', pathForTab(activeTab));
    }
    const syncTabFromUrl = () => {
      const r = resolveRoute(window.location.pathname);
      if (r.kind === 'tab') setActiveTabState(r.tab);
      else if (r.kind === 'home') setActiveTabState(defaultHomeTab);
    };
    window.addEventListener('popstate', syncTabFromUrl);
    return () => window.removeEventListener('popstate', syncTabFromUrl);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultHomeTab]);
  const {
    degustacionNotifications,
    setFocusedTastingId,
    setFocusedTastingSnapshot,
    requiresSucursalSelection,
    isContraloriaOrAdmin,
    activeSucursal,
    activeCanonicalSucursal,
  } = useApp();
  const sucursalHeaderBadge = formatCanonicalSucursalBadge(activeCanonicalSucursal);

  const [comparativoOpenTick, setComparativoOpenTick] = useState<number>(0);

  const handleOpenComparativo = useCallback(() => {
    setComparativoOpenTick((prev) => prev + 1);
    setActiveTab('kpis_trazabilidad');
  }, [setActiveTab]);

  const handleOpenDegustacionFromToast = useCallback(
    (surveyId: string) => {
      const matched = degustacionNotifications.unreadItems.find((i) => i.id === surveyId) || null;
      void degustacionNotifications.markAsRead(surveyId);
      if (matched) {
        setFocusedTastingSnapshot(matched);
      }
      setFocusedTastingId(surveyId);
      setActiveTab('promotoras');
    },
    [degustacionNotifications, setFocusedTastingId, setFocusedTastingSnapshot]
  );

  const activeModuleTitle: Record<MainNavTab, string> = {
    promotoras: 'Módulo 1 · Promotoras y Fuerza de Ventas (FDV)',
    llenado_cronograma: 'Módulo 2 · Cronograma y Matriz de Productos',
    maestros: 'Data Maestra · Clientes, Cadenas Comerciales y Zonas',
    pop_incidencias: 'Operación Trade · Material POP e Incidencias en PDV',
    contraloria: 'Módulo 3 · Contraloría y Auditoría Interna',
    kpis_trazabilidad: 'Módulo 4 · KPIs y Trazabilidad Ejecutiva',
    gestion_usuarios: 'Personal y Accesos · Módulos por Sucursal e IAM Corporativo',
  };

  return (
    <div className="cz-workspace-canvas min-h-screen bg-[var(--cz-bg-canvas)] text-[var(--cz-text-primary)] flex flex-col md:flex-row font-sans selection:bg-red-600 selection:text-white relative overflow-x-hidden">
      
      {/* Panel Lateral Izquierdo con los 4 Módulos en Vertical (Negro, Rojo y Blanco) */}
      <Header
        activeTab={activeTab}
        setActiveTab={setActiveTab}
      />

      {/* Área Principal de Contenido (Lado Derecho — sin stacking context sellado) */}
      <div className="flex-1 min-w-0 flex flex-col justify-between relative">
        {/* Encabezado Superior del Sistema con Logo Oficial de Codizulca */}
        <header
          data-testid="dashboard-top-header"
          className="bg-zinc-950/90 border-b border-white/[0.07] backdrop-blur-xl sticky top-0 z-20 no-print"
        >
          <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 min-h-16 py-2 flex items-center justify-between gap-4">
            <div
              data-testid="dashboard-brand-identity"
              className="flex items-center gap-3.5 min-w-0 flex-1"
            >
              <div
                data-testid="dashboard-brand-logo"
                className="w-10 h-10 rounded-xl bg-white p-1 flex items-center justify-center shadow-[0_2px_12px_rgba(220,38,38,0.25)] border border-white/90 shrink-0"
              >
                <img
                  src="/codizulca-logo.png"
                  alt="Logo CODIZULCA C.A."
                  className="w-full h-full object-contain"
                />
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-sm sm:text-base font-extrabold text-white tracking-tight leading-tight">
                    CODIZULCA C.A.
                  </h1>
                  <span
                    data-testid="dashboard-rif-badge"
                    className="inline-flex items-center whitespace-nowrap shrink-0 text-[10px] font-mono font-semibold px-2 py-0.5 rounded-md bg-white/[0.06] text-zinc-300 border border-white/10"
                  >
                    RIF: J-07011928-0
                  </span>
                </div>
                <p className="text-xs text-zinc-400 truncate mt-0.5">
                  {activeModuleTitle[activeTab]}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2.5 shrink-0">
              {sucursalHeaderBadge && (
                <span
                  data-testid="active-sucursal-header-badge"
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-extrabold tracking-wide border shadow-sm ${
                    activeCanonicalSucursal === 'CENTRO'
                      ? 'bg-amber-500/15 text-amber-200 border-amber-400/45'
                      : 'bg-red-600/20 text-red-200 border-red-500/50'
                  }`}
                >
                  <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                  <span>{sucursalHeaderBadge}</span>
                </span>
              )}

              {isLocalDevWorkstation && (
                <button
                  type="button"
                  onClick={() => void onSignOut()}
                  title="Cambiar a sesión autenticada con Supabase Auth (JWT)"
                  className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-red-600/15 hover:bg-red-600/25 border border-red-500/40 text-[11px] font-bold text-white transition cursor-pointer"
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-red-500" />
                  <span>Modo Local · Autenticar</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => void onSignOut()}
                title={
                  isLocalDevWorkstation
                    ? 'Volver al inicio de sesión corporativo'
                    : `Cerrar sesión (${authProfile.email})`
                }
                aria-label={
                  isLocalDevWorkstation
                    ? 'Volver al inicio de sesión corporativo'
                    : 'Cerrar sesión'
                }
                className="p-2 rounded-xl bg-zinc-900 hover:bg-red-950/60 border border-white/10 hover:border-red-700 text-zinc-300 hover:text-red-300 transition cursor-pointer"
              >
                <LogOut className="w-4 h-4" />
              </button>
            </div>
          </div>
        </header>

        {/* Barra persistente de contexto regional / Sucursal Activa */}
        <RegionGateSelector
          mode="bar"
          onOpenComparativo={isContraloriaOrAdmin ? handleOpenComparativo : undefined}
        />

        {/* Alertas Visuales Instantáneas (Toast) al recibir nuevas degustaciones */}
        <DegustacionesRealtimeToastStack
          toasts={degustacionNotifications.activeToasts}
          onDismiss={degustacionNotifications.dismissToast}
          onOpenDegustacion={handleOpenDegustacionFromToast}
        />

        <main className="flex-1 w-full max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-6">
          <Suspense
            fallback={
              <div className="flex items-center justify-center py-24 text-sm text-zinc-400 font-mono" role="status" aria-live="polite">
                <span className="w-2.5 h-2.5 rounded-full bg-red-600 animate-ping mr-2.5" />
                Cargando módulo corporativo...
              </div>
            }
          >
            <AnimatedTabContainer
              tabKey={`${activeTab}:${activeSucursal || 'GLOBAL'}`}
              data-testid="main-module-tab-transition"
            >
            {/* Modulo 1: Promotoras y FDV */}
            {activeTab === 'promotoras' && (
              <RoleGuard
                allowedRoles={MODULE_ALLOWED_ROLES.promotoras}
                variant="route"
                deniedTitle="Módulo operativo de Trade Marketing y Supervisión"
                deniedDescription="El acceso a Promotoras y FDV está reservado para Coordinación Trade, Supervisión de Campo y Administración General."
                onReturnHome={() => setActiveTab(defaultHomeTab)}
              >
                {requiresSucursalSelection ? (
                  <RegionGateSelector
                    mode="gate"
                    onOpenComparativo={isContraloriaOrAdmin ? handleOpenComparativo : undefined}
                  />
                ) : (
                  <FieldPromotoraView />
                )}
              </RoleGuard>
            )}

            {/* Modulo 2: Llenado por productos(Cronograma) */}
            {activeTab === 'llenado_cronograma' && (
              <RoleGuard
                allowedRoles={MODULE_ALLOWED_ROLES.llenado_cronograma}
                variant="route"
                deniedTitle="Módulo de Planificación y Matriz de Productos"
                deniedDescription="La edición de cronogramas e insumos está reservada para Coordinación Trade, Supervisión de Campo y Administración General."
                onReturnHome={() => setActiveTab(defaultHomeTab)}
              >
                {requiresSucursalSelection ? (
                  <RegionGateSelector
                    mode="gate"
                    onOpenComparativo={isContraloriaOrAdmin ? handleOpenComparativo : undefined}
                  />
                ) : (
                  <ScheduleMatrixView />
                )}
              </RoleGuard>
            )}

            {/* Data Maestra: Clientes / PDVs, Cadenas Comerciales, Zonas y FDV */}
            {activeTab === 'maestros' && (
              <RoleGuard
                allowedRoles={MODULE_ALLOWED_ROLES.maestros}
                variant="route"
                deniedTitle="Módulo de Gestión de Maestros"
                deniedDescription="La administración de clientes, cadenas comerciales, zonas y vendedores está reservada para Coordinación Trade y Super Admin."
                onReturnHome={() => setActiveTab(defaultHomeTab)}
              >
                {requiresSucursalSelection ? (
                  <RegionGateSelector
                    mode="gate"
                    onOpenComparativo={isContraloriaOrAdmin ? handleOpenComparativo : undefined}
                  />
                ) : (
                  <MasterDataManagementView />
                )}
              </RoleGuard>
            )}

            {/* Operación Trade: Material POP e Incidencias */}
            {activeTab === 'pop_incidencias' && (
              <RoleGuard
                allowedRoles={MODULE_ALLOWED_ROLES.pop_incidencias}
                variant="route"
                deniedTitle="Material POP e Incidencias"
                deniedDescription="Este módulo está reservado para Coordinación Trade, Contraloría (lectura) y Super Admin."
                onReturnHome={() => setActiveTab(defaultHomeTab)}
              >
                {requiresSucursalSelection ? (
                  <RegionGateSelector
                    mode="gate"
                    onOpenComparativo={isContraloriaOrAdmin ? handleOpenComparativo : undefined}
                  />
                ) : (
                  <PopAndIncidenciasView />
                )}
              </RoleGuard>
            )}

            {/* Modulo 3: Contraloría */}
            {activeTab === 'contraloria' && (
              <RoleGuard
                allowedRoles={MODULE_ALLOWED_ROLES.contraloria}
                variant="route"
                deniedTitle="Módulo de Contraloría Interna"
                deniedDescription="Tu perfil de Supervisión de Campo no tiene acceso al módulo financiero de Contraloría Interna."
                onReturnHome={() => setActiveTab(defaultHomeTab)}
              >
                {requiresSucursalSelection ? (
                  <RegionGateSelector
                    mode="gate"
                    onOpenComparativo={isContraloriaOrAdmin ? handleOpenComparativo : undefined}
                  />
                ) : (
                  <ContraloriaView />
                )}
              </RoleGuard>
            )}

            {/* Modulo 4: KPI y Trazabilidad */}
            {activeTab === 'kpis_trazabilidad' && (
              <RoleGuard
                allowedRoles={MODULE_ALLOWED_ROLES.kpis_trazabilidad}
                variant="route"
                onReturnHome={() => setActiveTab(defaultHomeTab)}
              >
                <ExecutiveDashboard requestedComparativoTick={comparativoOpenTick} />
              </RoleGuard>
            )}

            {/* Personal y Accesos: Módulos por Sucursal & IAM Corporativo */}
            {activeTab === 'gestion_usuarios' && (
              <RoleGuard
                allowedRoles={MODULE_ALLOWED_ROLES.gestion_usuarios}
                variant="route"
                deniedTitle="Módulo de Personal por Sucursal y Seguridad IAM"
                deniedDescription="Este módulo está reservado para Coordinación Regional (su sucursal) y Administración General."
                onReturnHome={() => setActiveTab(defaultHomeTab)}
              >
                {requiresSucursalSelection ? (
                  <RegionGateSelector
                    mode="gate"
                    onOpenComparativo={isContraloriaOrAdmin ? handleOpenComparativo : undefined}
                  />
                ) : (
                  <UserManagementView />
                )}
              </RoleGuard>
            )}
            </AnimatedTabContainer>
          </Suspense>
        </main>

        {/* Codizulca Corporate Footer (Negro, Rojo y Blanco) */}
        <footer className="cz-obsidian-anchor bg-[#09090B] border-t border-[#27272A] py-5 mt-8 text-xs text-zinc-400 relative overflow-hidden no-print">
          <div className="absolute top-0 inset-x-0 h-[2px] bg-gradient-to-r from-transparent via-red-600 to-transparent opacity-80" />
          <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 flex flex-col sm:flex-row items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <div className="w-7 h-7 rounded-lg bg-white p-0.5 flex items-center justify-center shadow-sm border border-white/80 shrink-0">
                <img
                  src="/codizulca-logo.png"
                  alt="Logo CODIZULCA C.A."
                  className="w-full h-full object-contain"
                />
              </div>
              <div>
                <span className="font-black text-white uppercase tracking-wider">CODIZULCA C.A.</span>
                <span className="text-zinc-400 hidden sm:inline"> · Comercializadora y Distribuidora del Zulia C.A.</span>
              </div>
            </div>
            <div className="font-mono text-zinc-300 text-[11px] flex flex-wrap items-center gap-2.5">
              <span className="px-2 py-0.5 rounded bg-zinc-900 border border-white/10 text-white font-bold">RIF: J-07011928-0</span>
              <span className="text-red-500 font-bold">·</span>
              <span>Sistema Corporativo de Trade Marketing & Contraloría</span>
            </div>
          </div>
        </footer>
      </div>

    </div>
  );
};

export default function App() {
  const [isPortalRoute, setIsPortalRoute] = useState<boolean>(() => isPromotoraPortalPath());

  useEffect(() => {
    const handleRouteChange = () => {
      setIsPortalRoute(isPromotoraPortalPath());
    };
    window.addEventListener('popstate', handleRouteChange);
    return () => {
      window.removeEventListener('popstate', handleRouteChange);
    };
  }, []);

  if (isPortalRoute) {
    return (
      <Suspense
        fallback={
          <div className="min-h-screen bg-[#09090b] text-white flex items-center justify-center text-sm font-mono">
            Cargando Portal de Promotoras (/portal)...
          </div>
        }
      >
        <PromotoraRutaPortalView />
      </Suspense>
    );
  }

  return (
    <TradeAuthGate>
      {({ profile, isLocalDevWorkstation, onSignOut }) => {
        const route = resolveRoute(window.location.pathname);
        if (route.kind === 'standalone' && route.route === 'cliente') {
          return (
            <Suspense
              fallback={
                <div className="min-h-screen bg-[#09090b] text-white flex items-center justify-center text-sm font-mono">
                  Cargando Portal Cliente...
                </div>
              }
            >
              <ClienteReadOnlyPortalView onSignOut={() => void onSignOut()} />
            </Suspense>
          );
        }
        return (
          <AppProvider
            key={`${profile.userId}:${profile.sucursal || 'GLOBAL'}`}
            verifiedProfile={profile}
          >
            <MainAppContent
              authProfile={profile}
              isLocalDevWorkstation={isLocalDevWorkstation}
              onSignOut={onSignOut}
            />
          </AppProvider>
        );
      }}
    </TradeAuthGate>
  );
}
