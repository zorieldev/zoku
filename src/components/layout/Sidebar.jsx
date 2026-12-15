import { memo } from 'react';
import { NavLink } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import ActivityCenter from './ActivityCenter';
import Tooltip from '../ui/Tooltip';
import { preloadRoute } from '../../utils/lazyPages';
import styles from './Sidebar.module.css';
import {
  BarChartIcon,
  ClockIcon,
  CompassIcon,
  DownloadIcon,
  HistoryIcon,
  HomeIcon,
  LibraryIcon,
  SettingsIcon,
} from '../icons';

const CORE_NAV_ITEMS = [
  { path: '/', end: true, labelKey: 'nav.home', Icon: HomeIcon },
  { path: '/recent', labelKey: 'nav.recent', Icon: ClockIcon },
  { path: '/library', labelKey: 'nav.library', Icon: LibraryIcon },
  { path: '/history', labelKey: 'nav.history', Icon: HistoryIcon },
];

const RADAR_NAV_ITEMS = [
  { path: '/discover', labelKey: 'nav.discover', Icon: CompassIcon },
  { path: '/stats', labelKey: 'nav.stats', Icon: BarChartIcon },
  { path: '/torrents', labelKey: 'nav.torrents', Icon: DownloadIcon },
];

const CONFIG_ITEM = {
  path: '/configuration',
  labelKey: 'nav.configuration',
  Icon: SettingsIcon,
};

function isSectionMatch(item, activeSection) {
  if (!activeSection) return false;
  if (item.end) return activeSection === item.path;
  return activeSection === item.path || activeSection.startsWith(`${item.path}/`);
}

function SidebarNavItem({ item, label, activeSection }) {
  const { Icon } = item;
  const matchesActiveSection = isSectionMatch(item, activeSection);

  return (
    <li className={styles.navItem}>
      <Tooltip content={label} position="right">
        <NavLink
          to={item.path}
          end={item.end}
          state={{ fromSidebar: true }}
          onPointerEnter={() => preloadRoute(item.path)}
          onFocus={() => preloadRoute(item.path)}
          className={({ isActive, isPending }) =>
            [
              styles.navLink,
              (isActive || isPending || matchesActiveSection) && styles.active,
              !isActive && !isPending && matchesActiveSection && styles.activeSection,
            ]
              .filter(Boolean)
              .join(' ')
          }
          aria-label={label}
        >
          <span className={styles.iconWrap} aria-hidden="true">
            <Icon size={24} strokeWidth={1.85} />
          </span>
        </NavLink>
      </Tooltip>
    </li>
  );
}

export const Sidebar = memo(function Sidebar({ activeSection = null }) {
  const { t } = useTranslation();
  const configLabel = t(CONFIG_ITEM.labelKey);

  return (
    <aside className={styles.sidebar}>
      <ActivityCenter />

      <div className={styles.divider} aria-hidden="true" />

      <nav className={styles.nav} aria-label={t('nav.landmarkLabel')}>
        <div className={styles.mainGroups}>
          <ul className={styles.navGroup}>
            {CORE_NAV_ITEMS.map((item) => (
              <SidebarNavItem
                key={item.path}
                item={item}
                label={t(item.labelKey)}
                activeSection={activeSection}
              />
            ))}
          </ul>

          <div className={styles.groupDivider} aria-hidden="true" />

          <ul className={styles.navGroup}>
            {RADAR_NAV_ITEMS.map((item) => (
              <SidebarNavItem
                key={item.path}
                item={item}
                label={t(item.labelKey)}
                activeSection={activeSection}
              />
            ))}
          </ul>
        </div>

        <ul className={styles.footerGroup}>
          <li className={styles.footerDivider} aria-hidden="true" />
          <SidebarNavItem
            item={CONFIG_ITEM}
            label={configLabel}
            activeSection={activeSection}
          />
        </ul>
      </nav>
    </aside>
  );
});

export default Sidebar;
