import { createBrowserRouter, createRoutesFromElements, RouterProvider, Route } from "react-router-dom";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import "./App.css";
import { StoreProvider } from "./context/StoreContext";
import { AnimeProvider } from "./context/AnimeContext";
import { LibraryProvider } from "./context/LibraryContext";
import { PlaybackProvider } from "./context/PlaybackContext";
import { RatingProvider } from "./context/RatingContext";
import { TorrentProvider } from "./context/TorrentContext";
import { RecentAnimeProvider } from "./context/RecentAnimeContext";
import { UpdaterProvider } from "./context/UpdaterContext";
import Layout from "./components/layout/Layout";
import { TitleBar } from "./components/layout/TitleBar";
import { GlobalSync } from "./components/core/GlobalSync";
import { WelcomeSetupModal } from "./components/core/WelcomeSetupModal";
import UpdateModal from "./components/core/UpdateModal";
import LoadingSpinner from "./components/ui/LoadingSpinner";
import SettingsExitGuard, { UnsavedNavigationGuard } from "./components/core/SettingsExitGuard";
import { useStore } from "./hooks/useStore";

import { useBlockWebNavigation } from "./hooks/useBlockWebNavigation";

// Importaciones directas para evitar parpadeos
import Dashboard from "./pages/Dashboard";
import Discover from "./pages/Discover";
import AnimeDetails from "./pages/AnimeDetails";
import Recent from "./pages/Recent";
import Library from "./pages/Library";
import {
  ConfigurationPage,
  HistoryPage,
  StatsPage,
  TorrentRoutePage,
  preloadRoute,
} from "./utils/lazyPages";

const STAGGERED_SIDEBAR_ROUTES = ["/history", "/stats", "/torrents", "/configuration"];

function AppShell() {
  const { t } = useTranslation();
  const { data, loading, loadError } = useStore();

  const isAutoOnboarding =
    !loading &&
    !loadError &&
    !data.settings?.onboardingComplete &&
    !data.settings?.onboardingDismissed;

  useEffect(() => {
    if (loading || isAutoOnboarding) return undefined;
    let cancelled = false;
    let stepTimerId = null;
    let idleId = null;
    let index = 0;

    const scheduleNext = () => {
      if (cancelled || index >= STAGGERED_SIDEBAR_ROUTES.length) return;
      const runStep = () => {
        if (cancelled) return;
        preloadRoute(STAGGERED_SIDEBAR_ROUTES[index]);
        index += 1;
        if (index < STAGGERED_SIDEBAR_ROUTES.length) {
          stepTimerId = window.setTimeout(scheduleNext, 350);
        }
      };

      if (typeof window.requestIdleCallback === "function") {
        idleId = window.requestIdleCallback(runStep);
      } else {
        stepTimerId = window.setTimeout(runStep, 200);
      }
    };

    const initialTimerId = window.setTimeout(scheduleNext, 4000);
    return () => {
      cancelled = true;
      window.clearTimeout(initialTimerId);
      if (stepTimerId !== null) window.clearTimeout(stepTimerId);
      if (idleId !== null && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleId);
      }
    };
  }, [loading, isAutoOnboarding]);

  if (loading) {
    return (
      <div className="appBootShell">
        <TitleBar />
        <div className="appBootLoader" role="status" aria-busy="true">
          <LoadingSpinner size={48} label={t("common.loadingUpper")} />
        </div>
      </div>
    );
  }

  if (isAutoOnboarding) {
    return (
      <div className="appOnboardingShell">
        <TitleBar hideBrand />
        <WelcomeSetupModal />
      </div>
    );
  }

  return (
    <>
      <GlobalSync />
      <Layout />
      <UpdateModal />
    </>
  );
}

function AppLayout() {
  return (
    <PlaybackProvider>
      <SettingsExitGuard>
        <UpdaterProvider>
          <UnsavedNavigationGuard />
          <AppShell />
        </UpdaterProvider>
      </SettingsExitGuard>
    </PlaybackProvider>
  );
}

const router = createBrowserRouter(createRoutesFromElements(
  <Route path="/" element={<AppLayout />}>
    <Route index element={<Dashboard />} />
    <Route path="discover" element={<Discover />} />
    <Route path="library" element={<Library />} />
    <Route path="recent" element={<Recent />} />
    <Route path="history" element={<HistoryPage />} />
    <Route path="torrents" element={<TorrentRoutePage />} />
    <Route path="stats" element={<StatsPage />} />
    <Route path="configuration" element={<ConfigurationPage />} />
    <Route path="anime/:id/ratings" element={<AnimeDetails />} />
    <Route path="anime/:id" element={<AnimeDetails />} />
  </Route>
));

function App() {
  useBlockWebNavigation();

  return (
    <StoreProvider>
      <RatingProvider>
        <AnimeProvider>
          <TorrentProvider>
            <LibraryProvider>
              <RecentAnimeProvider>
                <RouterProvider router={router} />
              </RecentAnimeProvider>
            </LibraryProvider>
          </TorrentProvider>
        </AnimeProvider>
      </RatingProvider>
    </StoreProvider>
  );
}

export default App;
