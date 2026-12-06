import { createElement, lazy } from "react";

function createPreloadablePage(loader) {
  let LoadedComponent = null;
  let pendingPromise = null;

  const preload = () => {
    if (!pendingPromise) {
      pendingPromise = loader()
        .then((mod) => {
          LoadedComponent = mod.default;
          return mod;
        })
        .catch((error) => {
          pendingPromise = null;
          throw error;
        });
    }
    return pendingPromise;
  };

  const LazyComponent = lazy(preload);

  function PreloadablePage(props) {
    if (LoadedComponent) {
      return createElement(LoadedComponent, props);
    }
    return createElement(LazyComponent, props);
  }

  PreloadablePage.preload = preload;
  return PreloadablePage;
}

export const StatsPage = createPreloadablePage(() => import("../pages/Stats"));
export const ConfigurationPage = createPreloadablePage(() => import("../pages/Configuration"));
export const HistoryPage = createPreloadablePage(() => import("../pages/History"));
export const TorrentRoutePage = createPreloadablePage(() => import("../pages/TorrentPage"));

const PRELOADERS_BY_PATH = {
  "/history": HistoryPage.preload,
  "/stats": StatsPage.preload,
  "/torrents": TorrentRoutePage.preload,
  "/configuration": ConfigurationPage.preload,
};

export function preloadRoute(path) {
  const loader = PRELOADERS_BY_PATH[path];
  if (!loader) return;
  void loader().catch(() => {});
}
