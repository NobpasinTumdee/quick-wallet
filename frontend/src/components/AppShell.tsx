import {
  CalendarCheck,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  CreditCard,
  Database,
  HandCoins,
  PiggyBank,
  LayoutDashboard,
  Landmark,
  LayoutGrid,
  LayoutPanelTop,
  LogOut,
  NotebookPen,
  ChartNoAxesCombined,
  Receipt,
  Repeat2,
  Settings,
  Target,
  TrendingUp,
  Wallet,
  type LucideIcon,
  Smartphone,
  FolderKanban,
} from 'lucide-react';
import { RefObject, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { refreshPrefixes } from '../api/cache';
import { prefetch, useExcelDB, useExcelQuery } from '../hooks/useExcelDB';
import { useLanguageSync } from '../hooks/useLanguage';
import { SIDEBAR_QUERY, useMediaQuery } from '../hooks/useMediaQuery';
import { useCreditCardDueAlert, useOverdueSubscriptionAlert } from '../hooks/useOverdueAlert';
import { useScrollToTop } from '../hooks/useScrollToTop';
import { useStoredBoolean } from '../hooks/useStoredBoolean';
import { currentPeriod, cx, formatPeriod, parsePeriod, shiftPeriod } from '../lib/format';
import { QuickLink, hasQuickLinkParams, parseQuickLink, resolveQuickLink, stripQuickLink } from '../lib/quickLink';
import { useMobileV2, useTopbarHeightVar } from '../lib/mobileLayout';
import {
  ANALYTICS_EDIT_PAGE,
  HOME_EDIT_PAGE,
  setLayoutEditing,
  useLayoutAvailable,
  useLayoutEditing,
} from '../lib/layout/homeEditStore';
import { resolveMobileNav } from '../lib/mobileNav';
import { NAV_LABEL_KEYS } from '../lib/navLabels';
import { TranslationKey } from '../locales';
import { Route, lastNavigationAt, openReview, useHashParam, useRoute } from '../lib/router';
import { ReviewSkeleton } from './skeleton/ReviewSkeleton';
import { CalendarSkeleton, PlanningSkeleton } from './skeleton/pageSkeletons';
import { runRouteRefresher } from '../lib/routeRefresh';
import { motionMode, setCustomizing } from '../lib/motion';
import { cancelPageEntry, playPageEntry } from '../lib/pageEntry';
import { BudgetsPage } from '../pages/BudgetsPage';
import { CreditCardsPage } from '../pages/CreditCardsPage';
import { SharedExpensesPage } from '../pages/SharedExpensesPage';
import { AnalyticsPage } from '../pages/AnalyticsPage';
import { DashboardPage } from '../pages/DashboardPage';
import { DebtManagerPage } from '../pages/DebtManagerPage';
import { GoalsPage } from '../pages/GoalsPage';
import { NotesPage } from '../pages/NotesPage';
import { MoreMenuPage } from '../pages/MoreMenuPage';
import { NotFoundPage } from '../pages/NotFoundPage';
import { InvestmentsPage } from '../pages/InvestmentsPage';
import { SettingsPage } from '../pages/SettingsPage';
import { SubscriptionsPage } from '../pages/SubscriptionsPage';
import { TransactionsPage } from '../pages/TransactionsPage';
import { WalletsPage } from '../pages/WalletsPage';
import { useAuth } from '../state/AuthContext';
import { useMoneyFormatter, useSettings } from '../state/SettingsContext';
import { DbHealth, Transaction, WalletBalance } from '../types';
import { Icon } from './Icon';
import { Logo } from './Logo';
import { GestureNavWidget, Shortcut } from './GestureNavWidget';
import { PeriodPill } from './PeriodPill';
import { QuickTransactionWidget } from './QuickTransactionWidget';
import { TransactionForm, TransactionPayload } from './TransactionForm';
import { FavouritesProvider } from '../state/FavouritesContext';
import { Alert, Button, RefreshButton } from './ui';
import { lazyWithRetry } from '../lib/lazyWithRetry';
import { DeepFrameSkeleton, WidgetsFrameSkeleton } from './skeleton/pageSkeletons';

/**
 * ---------------------------------------------------------------------------
 * WHY THESE CARRY A KEY AND NOT A LABEL
 * ---------------------------------------------------------------------------
 * This array is module-level — it is built once, when the module is first
 * imported, and never again. A translated string baked in here would therefore
 * be the language that happened to be active at import time, and would keep
 * that language for the rest of the session no matter what the user picked.
 *
 * Holding the *key* instead and resolving it with `t()` at render moves the
 * lookup inside React's render cycle, where `useTranslation` has already
 * subscribed the component to `languageChanged`. Switching language re-renders
 * and every label follows.
 *
 * The payoff is that one change covers four surfaces: the desktop sidebar, the
 * mobile tab bar, the gesture arc's shortcuts and the topbar title all read
 * their text from this one list.
 */
interface NavItem {
  route: Route;
  /** A key into the dictionary — see `src/locales/en.ts`. */
  labelKey: TranslationKey;
  icon: LucideIcon;
}

/**
 * The sidebar in two groups.
 *
 * ---------------------------------------------------------------------------
 * WHY TWO AND NOT ONE
 * ---------------------------------------------------------------------------
 * Eleven flat items is a wall: everything is equally prominent, so nothing is.
 * The split is by how often a screen is *opened*, not by what it is about —
 * MAIN is the daily loop (where do I stand, what did I spend, who owes me),
 * and MANAGE is the standing commitments you set up once and revisit when
 * something changes.
 *
 * ---------------------------------------------------------------------------
 * WHY MANAGE EXISTS AT ALL
 * ---------------------------------------------------------------------------
 * Because the tab bar is `display: none` above 1000px. A route missing from
 * this file is not demoted on a desktop, it is unreachable — no tab bar, no
 * gesture arc, no directory within reach. Cards, Budgets, Recurring and Debt
 * each own real money, so they get a quieter group rather than no door.
 */
const NAV_MAIN: NavItem[] = [
  { route: 'dashboard', labelKey: NAV_LABEL_KEYS.dashboard, icon: LayoutDashboard },
  { route: 'transactions', labelKey: NAV_LABEL_KEYS.transactions, icon: Receipt },
  { route: 'calendar', labelKey: NAV_LABEL_KEYS.calendar, icon: CalendarDays },
  { route: 'wallets', labelKey: NAV_LABEL_KEYS.wallets, icon: Wallet },
  { route: 'goals', labelKey: NAV_LABEL_KEYS.goals, icon: PiggyBank },
  { route: 'notes', labelKey: NAV_LABEL_KEYS.notes, icon: NotebookPen },
  { route: 'planning', labelKey: NAV_LABEL_KEYS.planning, icon: FolderKanban },
  { route: 'splits', labelKey: NAV_LABEL_KEYS.splits, icon: HandCoins },
  { route: 'investments', labelKey: NAV_LABEL_KEYS.investments, icon: TrendingUp },
  { route: 'analytics', labelKey: NAV_LABEL_KEYS.analytics, icon: ChartNoAxesCombined },
];

const NAV_MANAGE: NavItem[] = [
  { route: 'cards', labelKey: NAV_LABEL_KEYS.cards, icon: CreditCard },
  { route: 'budgets', labelKey: NAV_LABEL_KEYS.budgets, icon: Target },
  { route: 'subscriptions', labelKey: NAV_LABEL_KEYS.subscriptions, icon: Repeat2 },
  { route: 'debt', labelKey: NAV_LABEL_KEYS.debt, icon: Landmark },
];

/** Every sidebar destination, in order. Route lookups read this. */
const NAV: NavItem[] = [...NAV_MAIN, ...NAV_MANAGE];

/**
 * Settings lives in the topbar instead of the nav lists — icon only, on every
 * breakpoint. Kept in the same shape as a NAV row so the topbar title lookup
 * below can treat it as one.
 */
const SETTINGS_ITEM: NavItem = {
  route: 'settings',
  labelKey: NAV_LABEL_KEYS.settings,
  icon: Settings,
};

/**
 * The app directory. Also outside NAV, and for the opposite reason to Settings:
 * the sidebar lists every screen already, so a "More" entry there would be a
 * link to a list of the links beside it. It exists for the phone.
 */
const MORE_ITEM: NavItem = {
  route: 'more',
  labelKey: NAV_LABEL_KEYS.more,
  icon: LayoutGrid,
};

/**
 * Deep Analytics. Outside NAV like More and Settings: it is a mode of the
 * Analytics screen, entered from there, so the sidebar keeps Analytics lit
 * while it is open rather than listing it as a sibling.
 */
const DEEP_ITEM: NavItem = {
  route: 'deep-analytics',
  labelKey: NAV_LABEL_KEYS['deep-analytics'],
  icon: Database,
};

/**
 * Widgets & shortcuts. A sub-page of Settings, outside NAV for the same
 * reason Settings is; reached from the Settings screen and the More menu.
 */
const WIDGETS_ITEM: NavItem = {
  route: 'widgets',
  labelKey: NAV_LABEL_KEYS.widgets,
  icon: Smartphone,
};

/**
 * The explorer page — the heaviest screen in the app and the least visited,
 * so it is the one screen not bundled with the shell. Every other page here is
 * a static import because it is cheap and likely; this one pays for its own
 * download the first time someone opens it, and never otherwise.
 * `bundlecheck.mjs` fails the build if a static import ever pulls it back in.
 */
const DeepAnalyticsPage = lazyWithRetry(() => import('../pages/DeepAnalyticsPage'));
/* Rarely opened and self-contained, so it is its own chunk too. */
const WidgetsPage = lazyWithRetry(() => import('../pages/WidgetsPage'));
/* A finished month's review: opened from its banner, the month pill or Analytics. */
const MonthReviewPage = lazyWithRetry(() => import('../pages/MonthReviewPage'));
/* Projects and boards: the page, its store, drag code and CSS are one chunk. */
const PlanningPage = lazyWithRetry(() => import('../pages/PlanningPage'));
/* Everything dated on one calendar: the page, its maths and CSS are one chunk. */
const CalendarPage = lazyWithRetry(() => import('../pages/CalendarPage'));

/* Lights Analytics in the sidebar, like Deep Analytics; never listed itself. */
const REVIEW_ITEM: NavItem = {
  route: 'review',
  labelKey: NAV_LABEL_KEYS.review,
  icon: CalendarCheck,
};

/**
 * How the routes split on a phone.
 *
 * ---------------------------------------------------------------------------
 * WHY FOUR TABS AND FIVE ARC SLOTS
 * ---------------------------------------------------------------------------
 * Both numbers are physical, not editorial. Seven tabs across a 320px bar is
 * 45px each — under the 44px touch minimum once padding is removed. Six arc
 * items overlap at that width (see `arcRadius`). So nine slots is what a phone
 * holds, and the app has more screens than that.
 *
 * ---------------------------------------------------------------------------
 * WHY THE LAYOUT IS NOW THE USER'S
 * ---------------------------------------------------------------------------
 * It used to be two hardcoded arrays here, chosen by how often *we* guessed a
 * screen gets opened. That guess is wrong for anyone whose money works
 * differently — somebody paying down three loans wants Debt on the bar far more
 * than Invest. The split now comes from `settings.mobileNavConfig`, and the
 * defaults this file used to hardcode live in `DEFAULT_MOBILE_NAV`.
 *
 * Nothing reads that setting raw: `resolveMobileNav` repairs it first, which is
 * what guarantees four tabs, no duplicates, no dead buttons for retired routes,
 * and — the one rule a user cannot override — a way to reach the directory, and
 * therefore every screen.
 *
 * The desktop sidebar is unaffected: it renders NAV in full and always has.
 */

/** The sidebar's groups, in order. */
const SECTIONS: { titleKey: TranslationKey; items: NavItem[] }[] = [
  { titleKey: 'nav.sectionMain', items: NAV_MAIN },
  { titleKey: 'nav.sectionManage', items: NAV_MANAGE },
];

/**
 * Initials for the avatar placeholder.
 *
 * First letter of the first two words, so "Nobpasin Tumdee" gives NT. Spread
 * rather than charAt so a Thai or emoji first character survives — charAt
 * would return half a surrogate pair. Falls back to a dash, because an empty
 * circle reads as a broken image rather than as a person.
 */
function initialsOf(name: string | undefined): string {
  const words = (name ?? '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '\u2014';
  return words
    .slice(0, 2)
    .map((word) => [...word][0]?.toUpperCase() ?? '')
    .join('');
}

/** Resolves a route id to its NAV row. Settings and More live outside NAV. */
function navItemFor(route: Route): NavItem {
  return [...NAV, SETTINGS_ITEM, MORE_ITEM, DEEP_ITEM, WIDGETS_ITEM, REVIEW_ITEM].find((item) => item.route === route) ?? NAV[0];
}

/**
 * What each tab needs before it can paint. Warmed on hover — a pointer takes
 * 200-400ms to travel and click, which buys a meaningful head start on a
 * request that takes 1-3s.
 */
function warmRoute(route: Route, period: string): void {
  switch (route) {
    case 'dashboard':
      prefetch('/api/dashboard', { period });
      break;
    case 'wallets':
      prefetch('/api/wallets', { includeArchived: true });
      break;
    case 'cards':
      /* The unscoped ledger, because a statement straddles a month boundary and
         an installment plan runs years out — see useCreditCards. */
      prefetch('/api/wallets', { includeArchived: true });
      prefetch('/api/transactions', { limit: 2000 });
      break;
    case 'transactions':
      prefetch('/api/transactions', { period });
      prefetch('/api/wallets', { includeArchived: true });
      break;
    case 'investments':
      prefetch('/api/investments');
      prefetch('/api/wallets');
      prefetch('/api/watchlist');
      break;
    case 'analytics':
      /* Everything the widgets read is the dashboard payload plus a year of
         rows — no endpoint of its own. */
      prefetch('/api/dashboard', { period });
      prefetch('/api/transactions', { limit: 2000 });
      break;
    case 'goals':
      prefetch('/api/goals');
      prefetch('/api/wallets');
      break;
    case 'debt':
      prefetch('/api/debts');
      prefetch('/api/wallets');
      break;
    case 'budgets':
      prefetch('/api/budgets', { period });
      prefetch('/api/wallets');
      break;
    case 'splits':
      prefetch('/api/bill-splits');
      prefetch('/api/wallets');
      break;
    case 'subscriptions':
      prefetch('/api/subscriptions');
      prefetch('/api/wallets');
      break;
    case 'notes':
      prefetch('/api/notes');
      /* The Markdown reader is its own chunk; fetch it before a note is opened. */
      void import('./notes/MarkdownView').catch(() => undefined);
      break;
    case 'planning':
      void import('../pages/PlanningPage').catch(() => undefined);
      break;
    case 'calendar':
      /* The month it opens on is the pill's: the same key Home and Activity use. */
      prefetch('/api/transactions', { period });
      void import('../pages/CalendarPage').catch(() => undefined);
      break;
    default:
      break;
  }
}

/**
 * What the topbar's Refresh button re-fetches, per route.
 *
 * Deliberately the same map as `warmRoute` above, one level less precise: these
 * are cache-key *prefixes*, so `/api/transactions` also catches the cached
 * copies carrying query params. Settings is absent because its data does not
 * live in this cache — see `refreshCurrentRoute` below.
 */
const ROUTE_DATA: Record<Route, string[]> = {
  /* Goals ride along: the balance carousel's third reading subtracts what
     they have earmarked, and prefetching it here means the figure is there on
     arrival rather than a second later. */
  dashboard: ['/api/dashboard', '/api/goals'],
  wallets: ['/api/wallets'],
  cards: ['/api/wallets', '/api/transactions'],
  transactions: ['/api/transactions', '/api/wallets'],
  investments: ['/api/investments', '/api/wallets', '/api/watchlist'],
  analytics: ['/api/dashboard', '/api/transactions'],
  goals: ['/api/goals', '/api/wallets'],
  debt: ['/api/debts', '/api/wallets'],
  budgets: ['/api/budgets', '/api/wallets'],
  splits: ['/api/bill-splits', '/api/wallets'],
  subscriptions: ['/api/subscriptions', '/api/wallets'],
  settings: ['/api/health'],
  /* Nothing to refresh on screens that show no data. */
  more: [],
  /* The topbar's Refresh re-fetches whichever raw table is open — the key
     prefix matches every `?source=` variant in the cache. */
  'deep-analytics': ['/api/analytics/raw-data'],
  notes: ['/api/notes'],
  widgets: ['/api/widgetTokens', '/api/wallets'],
  review: ['/api/dashboard', '/api/transactions', '/api/subscriptions', '/api/goals'],
  /* Its own store (lib/planning/store.ts), refreshed through routeRefresh. */
  planning: [],
  /* Every source it reads; Planning's store refreshes through routeRefresh. */
  calendar: [
    '/api/transactions',
    '/api/subscriptions',
    '/api/wallets',
    '/api/debts',
    '/api/bill-splits',
    '/api/goals',
    '/api/notes',
    '/api/inbox',
    '/api/investments',
  ],
  notFound: [],
};

/** Warns when database.xlsx can't be written — almost always "open in Excel". */
function DbStatusBanner() {
  const { t } = useTranslation();
  const { data } = useExcelQuery<DbHealth>('/api/health', undefined, { refreshInterval: 20_000 });
  const [dismissed, setDismissed] = useState(false);

  if (!data || dismissed) return null;
  if (!data.fileLocked && !data.lastError) return null;

  return (
    <Alert
      tone={data.fileLocked ? 'warning' : 'error'}
      title={t(data.fileLocked ? 'settings.workbookLocked' : 'settings.workbookSaveFailed')}
      onDismiss={() => setDismissed(true)}
    >
      {data.hint ?? data.lastError}
    </Alert>
  );
}

/**
 * The tab bar's active pill, drawn once on the bar (its ::before) at the
 * active tab's box, so a change of tab glides it across instead of one
 * background switching off and another on. At rest it is exactly where the
 * active tab's own background was; the tab's background is cleared only while
 * the pill is placed (data-pill), and with no active tab — a page that is not
 * in the bar, or desktop where the bar is hidden — the bar is as before.
 */
function useTabbarPill(bar: RefObject<HTMLElement | null>, route: Route): void {
  useLayoutEffect(() => {
    const element = bar.current;
    if (!element) return undefined;
    const place = () => {
      const active = element.querySelector<HTMLElement>('.tabbar-item.is-active');
      const box = active?.getBoundingClientRect();
      if (!active || !box || !box.width) {
        element.removeAttribute('data-pill');
        return;
      }
      /* Layout size (fractional, and not shrunk by the tab's press scale)
         around the box's centre, which that scale does not move; measured
         from the bar's padding box, where ::before is placed. */
      const style = getComputedStyle(active);
      const width = parseFloat(style.width);
      const height = parseFloat(style.height);
      const frame = element.getBoundingClientRect();
      const x = box.left + box.width / 2 - width / 2 - frame.left - element.clientLeft;
      const y = box.top + box.height / 2 - height / 2 - frame.top - element.clientTop;
      element.style.setProperty('--pill-x', `${x}px`);
      element.style.setProperty('--pill-y', `${y}px`);
      element.style.setProperty('--pill-w', `${width}px`);
      element.style.setProperty('--pill-h', `${height}px`);
      /* Placed without a glide the first time; glides from then on. */
      if (!element.hasAttribute('data-pill')) {
        element.setAttribute('data-pill', '');
        requestAnimationFrame(() => {
          if (element.hasAttribute('data-pill')) element.setAttribute('data-pill', 'on');
        });
      }
    };
    place();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : null;
    observer?.observe(element);
    element.querySelectorAll('.tabbar-item').forEach((item) => observer?.observe(item));
    return () => observer?.disconnect();
  }, [bar, route]);
}

export function AppShell() {
  const { t } = useTranslation();
  const [route, go] = useRoute();
  /* The review's month rides in its hash; anything else falls back to last month. */
  const reviewParam = useHashParam('period');
  const planningProject = useHashParam('project');
  const reviewPeriod = parsePeriod(reviewParam) ?? shiftPeriod(currentPeriod(), -1);
  const { user, logout } = useAuth();
  const { settings, reload: reloadSettings } = useSettings();
  const money = useMoneyFormatter();
  const [period, setPeriod] = useState(currentPeriod());
  /* The new phone layout: a compact month pill instead of the stepper row,
     and Sign out moved to the foot of Settings. False on desktop and in
     Classic, which render exactly as before. */
  const mobileV2 = useMobileV2();
  const topbarRef = useRef<HTMLElement | null>(null);
  useTopbarHeightVar(topbarRef, mobileV2);

  /* A new screen starts at the top. Keyed on the route alone, so stepping the
     month picker — which changes `period`, not the route — leaves the reader
     where they were. */
  useScrollToTop(route);

  /* The phone's layout, repaired on the way in — see `resolveMobileNav`. Memoed
     on the stored value rather than on `settings`, so an unrelated preference
     change (currency, theme) does not rebuild the nav arrays. */
  const mobileNav = useMemo(
    () => resolveMobileNav(settings.mobileNavConfig),
    [settings.mobileNavConfig],
  );
  /* Split so the bar reads left-to-right around the button: two, button, two. */
  const tabLeft = useMemo(() => mobileNav.tabs.slice(0, 2).map(navItemFor), [mobileNav.tabs]);
  const tabRight = useMemo(() => mobileNav.tabs.slice(2).map(navItemFor), [mobileNav.tabs]);
  const navShortcuts = useMemo<Shortcut[]>(() => mobileNav.arc.map(navItemFor), [mobileNav.arc]);

  /* Raises the "you have unpaid subscriptions" toast once per app open. Lives
     here rather than on the Recurring page precisely because the point is to
     catch bills the user has not gone looking for. */
  /* Adopts the account's saved locale once settings arrive, so signing in on a
     device that has never seen this account still lands in their language. */
  useLanguageSync();

  useOverdueSubscriptionAlert();
  /* And the same for card bills. Separate hook, separate latch: the two depend
     on different requests that resolve at different times, so sharing one would
     let whichever arrived first swallow the other. */
  useCreditCardDueAlert();

  /* ---- Quick add ----
     The floating button lives at the shell level so it is reachable from every
     route, which means the full-form fallback has to live here too.

     `enabled: false` on the transactions collection is deliberate: this mount
     only ever *writes*. Subscribing would fetch an unscoped 500-row list on
     every app open for data nothing on screen is showing. Writes still reach
     every cached copy — `mutateMatching` patches by key prefix, so a row added
     from the Overview page appears in Activity's month-scoped list too. */
  /* Rail mode. Read synchronously from localStorage on first render, so the
     sidebar never paints wide and then snaps shut. */
  const [railed, , toggleRail] = useStoredBoolean('quick-wallet.sidebar-railed', false);

  const [quickFormOpen, setQuickFormOpen] = useState(false);
  /** What Home's quick-add buttons or a `?quick=` link preset; none from the "+" tap. */
  const [quickPrefill, setQuickPrefill] = useState<Partial<TransactionPayload> | undefined>(undefined);
  const quickWallets = useExcelDB<WalletBalance>('wallets');

  /* ---- Deep links from widgets and the app-icon shortcuts ----
     `?quick=expense|income|transfer&wallet=…&to=…`, read once. The shell only
     mounts when signed in, so a signed-out visitor signs in first and lands
     here with the link still in the address bar. The parameters are removed
     at once, so a refresh never reopens the form. The form waits for the
     wallet list, because it seeds its default wallet from it on open. */
  /* Read without side effects: StrictMode runs this initializer twice, and
     both runs must still see the link. The address bar is cleaned in the
     effect below. */
  const [pendingLink] = useState<QuickLink | null>(() => parseQuickLink(window.location.search));
  useEffect(() => {
    if (hasQuickLinkParams(window.location.search)) {
      window.history.replaceState(window.history.state, '', stripQuickLink(window.location.href));
    }
  }, []);
  const linkHandled = useRef(false);
  useEffect(() => {
    if (!pendingLink || linkHandled.current || quickWallets.initialLoading) return;
    linkHandled.current = true;
    const link = resolveQuickLink(pendingLink, quickWallets.items);
    setQuickPrefill({
      type: link.type,
      ...(link.walletId ? { walletId: link.walletId } : {}),
      ...(link.toWalletId ? { toWalletId: link.toWalletId } : {}),
    });
    setQuickFormOpen(true);
  }, [pendingLink, quickWallets.initialLoading, quickWallets.items]);
  const quickTransactions = useExcelDB<Transaction>('transactions', undefined, { enabled: false });

  /** The New transaction form, filled in (a favourite's "Save with changes" or "More"). */
  const openFormWith = useCallback((prefill: Partial<TransactionPayload>) => {
    setQuickPrefill(prefill);
    setQuickFormOpen(true);
  }, []);

  function saveQuickTransaction(payload: TransactionPayload) {
    // Optimistic, like every other write: the row is cached before this
    // resolves, so the sheet closes now and a failure toasts and rolls back.
    quickTransactions.create(payload).catch(() => undefined);
    setQuickFormOpen(false);
    return Promise.resolve();
  }

  /**
   * Re-fetches whatever the current screen is showing. Settings keeps its row
   * in SettingsContext rather than the request cache, so it needs its own
   * reload alongside the cached health check.
   */
  const refreshCurrentRoute = useCallback(async () => {
    const work: Promise<unknown>[] = [refreshPrefixes(ROUTE_DATA[route])];
    if (route === 'settings') work.push(reloadSettings());
    work.push(runRouteRefresher(route));
    await Promise.all(work);
  }, [route, reloadSettings]);

  const active = navItemFor(route);

  /* Deep Analytics is a mode of Analytics, so it lights Analytics in the
     sidebar — otherwise the one screen reached *from* there would show no
     active item anywhere. */
  const sidebarActive = (item: Route) =>
    route === item || (item === 'analytics' && (route === 'deep-analytics' || route === 'review'));

  /** One tab-bar link. Shared by both sides of the centre button. */
  const tab = (item: NavItem) => (
    <button
      key={item.route}
      type="button"
      className={cx('tabbar-item', route === item.route && 'is-active')}
      aria-current={route === item.route ? 'page' : undefined}
      // On touch there is no hover, but touchstart still lands ~100ms before
      // the click resolves.
      onTouchStart={() => warmRoute(item.route, period)}
      onClick={() => go(item.route)}
    >
      <span className="tab-icon">
        <Icon icon={item.icon} />
      </span>
      {t(item.labelKey)}
    </button>
  );
  const showPeriodPicker = route === 'dashboard' || route === 'budgets' || route === 'transactions';

  /* Customize: desktop with the sidebar only, on Home and (once its cards are
     on screen) on Analytics. When edit mode ends, focus comes back here
     rather than being dropped on <body>. */
  const sidebarLayout = useMediaQuery(SIDEBAR_QUERY);
  const editPage = route === 'analytics' ? ANALYTICS_EDIT_PAGE : HOME_EDIT_PAGE;
  const homeEditing = useLayoutEditing(editPage);
  const analyticsReady = useLayoutAvailable(ANALYTICS_EDIT_PAGE);
  const showCustomize = sidebarLayout && (route === 'dashboard' || (route === 'analytics' && analyticsReady));
  const customizeLabel = route === 'analytics' ? t('layout.customizeLabelAnalytics') : t('layout.customizeLabel');
  const customizeButton = useRef<HTMLButtonElement | null>(null);
  const wasEditing = useRef(homeEditing);
  /* Nothing makes an entrance while Customize is open (see lib/motion). */
  useEffect(() => {
    setCustomizing(homeEditing);
    return () => setCustomizing(false);
  }, [homeEditing]);

  /* ---- The page entry ----
     Only for a page the app was asked for a moment ago (lib/router records
     each navigate()): Back, forward, Android back and the iOS swipe leave the
     page still, as does the first page of a visit, a second change within
     400ms and anything while Customize is open. Before paint, so the first
     frame of the new page is already the entry's first frame. */
  const mainRef = useRef<HTMLElement | null>(null);
  const firstRoute = useRef(true);
  const lastRouteChange = useRef(-Infinity);
  useLayoutEffect(() => {
    const now = performance.now();
    const previous = lastRouteChange.current;
    lastRouteChange.current = now;
    cancelPageEntry();
    if (firstRoute.current) {
      firstRoute.current = false;
      return;
    }
    const asked = now - lastNavigationAt() < 500;
    if (!asked || now - previous < 400 || homeEditing) return;
    playPageEntry(mainRef.current, motionMode());
    // Once per route change; homeEditing is read, not watched.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route]);

  const tabbarRef = useRef<HTMLElement | null>(null);
  useTabbarPill(tabbarRef, route);

  useEffect(() => {
    if (wasEditing.current && !homeEditing) {
      const active = document.activeElement;
      if (!active || active === document.body || !active.isConnected) customizeButton.current?.focus();
    }
    wasEditing.current = homeEditing;
  }, [homeEditing]);

  return (
    /* Favourites: one store for the Home card, the forms and ?fav= links.
       It talks to the server only once something shows or edits them. */
    <FavouritesProvider
      wallets={quickWallets.items}
      walletsLoading={quickWallets.initialLoading}
      onOpenForm={openFormWith}
    >
      <div className={cx('shell', railed && 'is-railed')}>
        <aside className="sidebar">
          {/* ---- Profile ----
              Identity first, because the question a sidebar should answer before
              any navigation is "whose money am I looking at". */}
          <div className="sidebar-profile">
            <span className="sidebar-avatar" aria-hidden="true">{initialsOf(user?.displayName)}</span>
            <span className="sidebar-identity sidebar-label">
              <strong>{user?.displayName || t('nav.unknownUser')}</strong>
              {user?.username && <span>@{user.username}</span>}
            </span>

            {/* The collapse control lives in the panel's header rather than above
                the nav: it acts on the panel, and that is where a control which
                resizes it is looked for. */}
            <button
              type="button"
              className="sidebar-rail-toggle"
              onClick={toggleRail}
              aria-expanded={!railed}
              aria-label={railed ? t('nav.expandSidebar') : t('nav.collapseSidebar')}
              title={railed ? t('nav.expandSidebar') : t('nav.collapseSidebar')}
            >
              <Icon icon={railed ? ChevronRight : ChevronLeft} size="sm" />
            </button>
          </div>

          <nav className="sidebar-nav" aria-label={t('nav.mainNavigation')}>
            {SECTIONS.map((section) => (
              <div className="sidebar-section" key={section.titleKey}>
                {/* Hidden in rail mode by the stylesheet rather than removed: a
                    group label with no visible group is noise, but a screen
                    reader still wants the heading. */}
                <h2 className="sidebar-section-title sidebar-label">{t(section.titleKey)}</h2>
                {section.items.map((item) => (
                  <button
                    key={item.route}
                    type="button"
                    className={cx('sidebar-item', sidebarActive(item.route) && 'is-active')}
                    aria-current={sidebarActive(item.route) ? 'page' : undefined}
                    onMouseEnter={() => warmRoute(item.route, period)}
                    onFocus={() => warmRoute(item.route, period)}
                    onClick={() => go(item.route)}
                  >
                    <Icon icon={item.icon} />
                    <span className="sidebar-label">{t(item.labelKey)}</span>
                    {/* The rail's tooltip: shown only while collapsed, and hidden
                        from assistive tech because the label beside it already
                        says exactly this. */}
                    <span className="sidebar-tip" aria-hidden="true">{t(item.labelKey)}</span>
                  </button>
                ))}
              </div>
            ))}
          </nav>

          {/* ---- Pinned to the bottom ----
              Settings and Sign out are not destinations in the sense the screens
              above are: one configures the app, the other leaves it. The space
              `margin-top: auto` puts between them and the nav is the whole
              distinction. */}
          <div className="sidebar-foot">
            <button
              type="button"
              className={cx('sidebar-item', route === 'settings' && 'is-active')}
              aria-current={route === 'settings' ? 'page' : undefined}
              onClick={() => go('settings')}
            >
              <Icon icon={SETTINGS_ITEM.icon} />
              <span className="sidebar-label">{t('nav.settings')}</span>
              <span className="sidebar-tip" aria-hidden="true">{t('nav.settings')}</span>
            </button>

            <button type="button" className="sidebar-item is-signout" onClick={logout}>
              <Icon icon={LogOut} />
              <span className="sidebar-label">{t('nav.signOut')}</span>
              <span className="sidebar-tip" aria-hidden="true">{t('nav.signOut')}</span>
            </button>
          </div>
        </aside>

        <div className="main">
          <header className="topbar" ref={topbarRef}>
            {/* Only visible on phones, where the sidebar (and its brand) is hidden. */}
            <Logo size={30} className="topbar-logo" label={t('auth.appName')} />
            <div className="topbar-title">
              {mobileV2 && showPeriodPicker ? (
                /* Title and currency share the first line, so the month pill
                   and its way back to this month have the second to themselves. */
                <>
                  <div className="topbar-headline">
                    <h1>{t(active.labelKey)}</h1>
                    <span className="topbar-currency">
                      {money.converting ? `${money.base} → ${money.display}` : money.base}
                    </span>
                  </div>
                  <div className="topbar-sub">
                    <PeriodPill period={period} locale={settings.locale} onChange={setPeriod} onReview={openReview} />
                  </div>
                </>
              ) : (
                <h1>{t(active.labelKey)}</h1>
              )}
              {mobileV2 && showPeriodPicker ? null : (
                <span>
                  {money.converting ? `${money.base} → ${money.display}` : money.base} ·{' '}
                  {formatPeriod(route === 'review' ? reviewPeriod : period, settings.locale)}
                </span>
              )}
            </div>
            <div className="topbar-tools">
              {showCustomize && (
                /* The same markup <Button> renders; a plain element so it can hold a ref. */
                <button
                  ref={customizeButton}
                  type="button"
                  className="btn btn--ghost btn--sm topbar-customize"
                  aria-pressed={homeEditing}
                  disabled={homeEditing}
                  aria-label={customizeLabel}
                  title={customizeLabel}
                  onClick={() => setLayoutEditing(editPage, true)}
                >
                  <Icon icon={LayoutPanelTop} size="sm" />
                  <span>{t('layout.customize')}</span>
                </button>
              )}
              {showPeriodPicker && !mobileV2 && (
                /* Three controls grouped so they read as a single month stepper. */
                <div className="period-nav">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setPeriod((p) => shiftPeriod(p, -1))}
                    aria-label={t('common.previousMonth')}
                  >
                    <Icon icon={ChevronLeft} size="sm" />
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setPeriod(currentPeriod())}
                    disabled={period === currentPeriod()}
                  >
                    {t('common.today')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setPeriod((p) => shiftPeriod(p, 1))}
                    aria-label={t('common.nextMonth')}
                  >
                    <Icon icon={ChevronRight} size="sm" />
                  </Button>
                </div>
              )}
              {showPeriodPicker && !mobileV2 && period < currentPeriod() && (
                /* Only on a past month, so the current month's bar is unchanged. */
                <Button size="sm" variant="ghost" className="topbar-review" onClick={() => openReview(period)}>
                  <Icon icon={CalendarCheck} size="sm" />
                  <span>{t('review.pillLink')}</span>
                </Button>
              )}
              <RefreshButton onRefresh={refreshCurrentRoute} label={t('common.refreshPage')} />

              <Button
                size="sm"
                variant="ghost"
                className={cx('topbar-settings', route === 'settings' && 'is-active')}
                aria-label={t('nav.settings')}
                aria-current={route === 'settings' ? 'page' : undefined}
                title={t('nav.settings')}
                onClick={() => go('settings')}
              >
                <Icon icon={SETTINGS_ITEM.icon} size="sm" />
              </Button>

              {/* Mobile only — see .topbar-signout.

                  The sidebar carries this on desktop, and the sidebar is
                  display:none below 1000px, which left signing out genuinely
                  unreachable on a phone: not buried, absent. Rendered here rather
                  than added to the gesture arc because that menu commits on
                  release, and an action you cannot undo in one tap has no place
                  somewhere a slip of the thumb confirms it. */}
              {!mobileV2 && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="topbar-signout"
                  aria-label={t('nav.signOut')}
                  title={t('nav.signOut')}
                  onClick={logout}
                >
                  <Icon icon={LogOut} size="sm" />
                </Button>
              )}
            </div>
          </header>

          {/* The explorer uses the full width: a chart builder beside a control
              panel is exactly the screen a 1320px cap was not designed for. */}
          <main ref={mainRef} className={cx('page', route === 'deep-analytics' && 'page--wide')}>
            <DbStatusBanner />

            {route === 'dashboard' && (
              <DashboardPage
                period={period}
                onNavigate={go}
                onQuickAdd={(type) => {
                  setQuickPrefill({ type });
                  setQuickFormOpen(true);
                }}
              />
            )}
            {route === 'wallets' && <WalletsPage />}
            {route === 'cards' && <CreditCardsPage />}
            {route === 'transactions' && <TransactionsPage period={period} />}
            {route === 'investments' && <InvestmentsPage />}
            {route === 'budgets' && <BudgetsPage period={period} />}
            {route === 'splits' && <SharedExpensesPage />}
            {route === 'subscriptions' && <SubscriptionsPage onNavigate={go} />}
            {route === 'analytics' && <AnalyticsPage period={period} onNavigate={go} />}
            {route === 'goals' && <GoalsPage />}
            {route === 'notes' && <NotesPage />}
            {route === 'debt' && <DebtManagerPage />}
            {route === 'settings' && <SettingsPage />}
            {route === 'more' && (
              <MoreMenuPage
                onNavigate={go}
                /* The shell owns `period`, so warming is passed down rather than
                   the page reaching for it. A directory is the one screen where
                   prefetch reliably pays: you are one tap from somewhere. */
                onPrefetch={(next) => warmRoute(next, period)}
              />
            )}
            {route === 'deep-analytics' && (
              <Suspense fallback={<DeepFrameSkeleton />}>
                <DeepAnalyticsPage onNavigate={go} />
              </Suspense>
            )}
            {route === 'widgets' && (
              <Suspense fallback={<WidgetsFrameSkeleton />}>
                <WidgetsPage />
              </Suspense>
            )}
            {route === 'review' && (
              <Suspense fallback={<ReviewSkeleton />}>
                <MonthReviewPage period={reviewPeriod} onNavigate={go} />
              </Suspense>
            )}
            {route === 'planning' && (
              <Suspense fallback={<PlanningSkeleton board={Boolean(planningProject)} />}>
                <PlanningPage />
              </Suspense>
            )}
            {route === 'calendar' && (
              <Suspense fallback={<CalendarSkeleton />}>
                <CalendarPage period={period} onPeriodChange={setPeriod} />
              </Suspense>
            )}
            {route === 'notFound' && <NotFoundPage onNavigate={go} />}
          </main>
        </div>

        <QuickTransactionWidget
          wallets={quickWallets.items}
          onOpenFullForm={() => {
            setQuickPrefill(undefined);
            setQuickFormOpen(true);
          }}
        />

        <TransactionForm
          open={quickFormOpen}
          wallets={quickWallets.items.filter((w) => !w.archived)}
          prefill={quickPrefill}
          busy={quickTransactions.mutating}
          error={quickTransactions.mutationError}
          onClose={() => {
            setQuickFormOpen(false);
            quickTransactions.clearMutationError();
          }}
          onSubmit={saveQuickTransaction}
        />

        <nav ref={tabbarRef} className="tabbar" aria-label={t('nav.mainNavigation')}>
          {tabLeft.map(tab)}
          {/* An empty grid cell, not a wrapper: the centre button is a sibling of
              the bar, so it can sit above the backdrop its own menu raises. A
              child could not — .tabbar creates a stacking context. */}
          <span className="tabbar-slot" aria-hidden="true" />
          {tabRight.map(tab)}
        </nav>

        {/* Rendered beside the bar rather than inside it, and hidden with it on
            desktop. See the stacking note above. */}
        <GestureNavWidget shortcuts={navShortcuts} activeRoute={route} onNavigate={go} />
      </div>
    </FavouritesProvider>
  );
}
