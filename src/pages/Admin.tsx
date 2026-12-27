/**
 * Admin Panel — CRYPTONIXX (Phase 3).
 *
 * Role-gated: the page verifies the current user's role itself by
 * reading their own Firestore profile (`getUserProfile`) and shows an
 * "Access denied — admin only" screen to anyone who is not an admin —
 * the user list and audit data are never fetched or rendered for them.
 * (Firestore rules enforce the same gate server-side.)
 *
 * Sections: stat cards (total / online / offline), searchable user
 * management (click a user for balance + role controls), and the
 * admin audit log.
 *
 * FIRST-ADMIN BOOTSTRAP (kept in code + report only, never in the UI):
 * the owner signs in as a normal user, then his `users/{uid}` document's
 * `role` field is set to `admin` in the Firebase console (Firestore
 * Database → users → his uid). He then signs in with that same
 * email/password and opens https://cryptonixx-admin.vercel.app/ — the
 * ONLY admin URL. The user website ships no admin code at all.
 * See `src/services/admin.ts`.
 *
 * This page is exported only — the coordinator wires the route and
 * the navbar link. It also renders the deposit review queue, the
 * fully admin-managed Payment Settings (dynamic deposit methods),
 * market management + Auto Mode (`MarketControls`) and candle
 * control for every market (`CandleControls`, with the live UP/DOWN
 * totals embedded above its market selector — the owner removed the
 * separate Live Totals option 2026-12-20), and the Withdraw
 * Request queue (manual withdrawals, 2026-12-21).
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import {
  Activity,
  Bell,
  BellOff,
  BellRing,
  Download,
  Bot,
  ChartCandlestick,
  CreditCard,
  KeyRound,
  LayoutDashboard,
  LifeBuoy,
  LogOut,
  Menu,
  Plus,
  RefreshCw,
  ScrollText,
  Search,
  ShieldAlert,
  Store,
  TicketPercent,
  Upload,
  Wallet,
  X,
  type LucideIcon,
} from 'lucide-react'
import { useAuth } from '../context/AuthContext'
import {
  ensureUserProfile,
  getUserProfileFromServer,
  subscribeUserProfile,
} from '../services/auth'
import {
  adminGateReducer,
  gateRetryDelayMs,
  initialAdminGateView,
} from '../services/adminGate'
import {
  getUserStats,
  listAuditLog,
  listUsers,
  type AdminAuditRecord,
  type AdminUserRow,
  type UserStats,
} from '../services/admin'
import AuditLog from '../components/admin/AuditLog'
import DepositRequestsControls from '../components/admin/DepositRequestsControls'
import WithdrawRequestsControls from '../components/admin/WithdrawRequestsControls'
import PaymentSettingsControls from '../components/admin/PaymentSettingsControls'
import IndicatorControls from '../components/admin/IndicatorControls'
import CandleControls from '../components/admin/CandleControls'
import MarketControls from '../components/admin/MarketControls'
import ChartUploadControls from '../components/admin/ChartUploadControls'
import NotificationControls from '../components/admin/NotificationControls'
import StatCards from '../components/admin/StatCards'
import UserDetailPanel from '../components/admin/UserDetailPanel'
import UserTable from '../components/admin/UserTable'
import { serverNowMs } from '../services/serverClock'
import {
  resolveInstallGuidance,
  isInstalledAppDisplay,
  isIosDevice,
  promptInstall,
  subscribeInstallPrompt,
} from '../services/installApp'
import InstallAppButton from '../components/InstallAppButton'
import SupportMessagesControls from '../components/admin/SupportMessagesControls'
import ChangePasswordControls from '../components/admin/ChangePasswordControls'
import SignIn from './SignIn'
import DuplicateEmailAlerts from '../components/admin/DuplicateEmailAlerts'
import RepeatedTradeAlerts from '../components/admin/RepeatedTradeAlerts'
import GuestCleanupCard from '../components/admin/GuestCleanupCard'
import DownloadSettingsControls from '../components/admin/DownloadSettingsControls'
import PromoCodeControls from '../components/admin/PromoCodeControls'
import { subscribeAllLiveTrades } from '../services/liveTrades'
import { detectRepeatedCandleAlerts } from '../services/repeatedCandleAlerts'
import {
  hasUnseen,
  loadAdminSeen,
  markSeen,
  saveAdminSeen,
  EMPTY_SEEN,
  type AdminSeenState,
  type BadgeSectionId,
} from '../services/adminBadges'
import { collection, limit, onSnapshot, orderBy, query } from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import {
  depositAlert,
  duplicateEmailAlert,
  loadNotifiedIds,
  multipleLoginAlert,
  newAlerts,
  notificationPermission,
  registerAdminPushToken,
  registerAdminServiceWorker,
  repeatedTradesAlert,
  saveNotifiedIds,
  shouldShowPermissionPrompt,
  showAdminNotification,
  supportAlert,
  withdrawalAlert,
  type AdminAlert,
  type AdminNotificationPermission,
} from '../services/adminNotifications'

const inputClassName =
  'w-full rounded-xl border border-ink-600 bg-ink-900 px-3 py-2.5 pl-10 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none'


/**
 * Sidebar navigation (the owner, 2026-12-20): Dashboard first (the
 * stat cards + users view from his screenshot), a 3-line hamburger
 * on the left, and every option neatly organised with its OWN name —
 * selecting an option opens only that section. Markets and Auto
 * Mode are separate options/views. Hash deep-links (/nkadmin#candle)
 * keep the section across refresh.
 */
type AdminSectionId =
  | 'dashboard'
  | 'add'
  | 'candle'
  | 'chart-upload'
  | 'markets'
  | 'auto'
  | 'deposits'
  | 'withdrawals'
  | 'payments'
  | 'promo'
  | 'notifications'
  | 'support'
  | 'indicators'
  | 'app-download'
  | 'password'
  | 'audit'

const ADMIN_NAV: {
  label: string
  items: { id: AdminSectionId; label: string; icon: LucideIcon }[]
}[] = [
  {
    label: 'Overview',
    items: [
      { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
      { id: 'add', label: 'Add & Manage', icon: Plus },
    ],
  },
  {
    label: 'Trading Control',
    items: [
      { id: 'candle', label: 'Candle Control', icon: ChartCandlestick },
      { id: 'chart-upload', label: 'Chart Upload', icon: Upload },
      { id: 'markets', label: 'Markets', icon: Store },
      { id: 'auto', label: 'Auto Mode', icon: Bot },
    ],
  },
  {
    label: 'Money',
    items: [
      { id: 'deposits', label: 'Deposit Request', icon: Wallet },
      { id: 'withdrawals', label: 'Withdraw Request', icon: Wallet },
      { id: 'payments', label: 'Payment Settings', icon: CreditCard },
      { id: 'promo', label: 'Promo Code', icon: TicketPercent },
    ],
  },
  {
    label: 'Site',
    items: [
      { id: 'notifications', label: 'Notifications', icon: Bell },
      { id: 'support', label: 'Support', icon: LifeBuoy },
      { id: 'indicators', label: 'Indicators', icon: Activity },
      { id: 'app-download', label: 'App Download', icon: Download },
    ],
  },
  {
    label: 'Account',
    items: [
      { id: 'password', label: 'Change Password', icon: KeyRound },
      { id: 'audit', label: 'Audit Log', icon: ScrollText },
    ],
  },
]

function sectionFromHash(): AdminSectionId {
  if (typeof window === 'undefined') return 'dashboard'
  const raw = window.location.hash.replace('#', '')
  // The Live Totals option was removed (2026-12-20): its totals now
  // live inside Candle Control, so an old #live-totals link lands
  // there instead of on a dead section.
  if (raw === 'live-totals') return 'candle'
  const id = raw as AdminSectionId
  return ADMIN_NAV.some((g) => g.items.some((i) => i.id === id))
    ? id
    : 'dashboard'
}

export default function Admin({
  onGoSignIn,
}: {
  /** Open Sign In — the denied screen offers it so a non-admin can sign in with another account. */
  onGoSignIn: () => void
}) {
  // `authResolved` (not `loading` — the app has no loading screen):
  // the gate must not judge the placeholder local guest, or an admin
  // opening /nkadmin directly would flash "Access denied" before
  // Firebase lands. While auth is unresolved the panel stays on
  // "Checking access…".
  const { user, authResolved, signOut } = useAuth()
  // Gate state machine (src/services/adminGate.ts): denied ONLY on a
  // definitive answer — server profile role 'user', or a definitive
  // guest session. Auth still resolving, profile read errors, a
  // missing profile doc and stale cached snapshots all stay on
  // "Checking access…" with retries, so a genuine admin never sees
  // a denied flash and never needs reloads. The diagnostic detail
  // (own role / retry reason) shows on checking and denied alike;
  // only the signed-in user's own role/uid are ever shown, to
  // themselves.
  const [gateView, dispatchGate] = useReducer(
    adminGateReducer,
    initialAdminGateView,
  )
  const gate = gateView.state
  const gateDetail = gateView.detail
  const uid = user?.uid ?? null
  const isAnonymousUser = user?.isAnonymous === true
  // Latest Firebase user for the gate effect (profile repair) without
  // re-running the effect on user-object identity churn.
  const userRef = useRef(user)
  useEffect(() => {
    userRef.current = user
  }, [user])
  const [stats, setStats] = useState<UserStats | null>(null)
  const [users, setUsers] = useState<AdminUserRow[]>([])
  const [audit, setAudit] = useState<AdminAuditRecord[]>([])
  const [search, setSearch] = useState('')
  const [selectedUid, setSelectedUid] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [lastRefreshedAt, setLastRefreshedAt] = useState<number | null>(null)

  // Verify the role ourselves, from the live Firestore profile —
  // never trust a cached/stale value when deciding whether to show
  // admin data. Waits for `authResolved` so the placeholder local
  // guest is never judged (see above).
  //
  // the owner's requirement (2026-12-20, round 2): on any phone, desktop
  // or tab where an admin account (ANY admin — purely role-based, no
  // email-specific logic) is signed in, /nkadmin must confirm and
  // open automatically with no reloads; if no email account is
  // signed in, it shows denied. Round 1 still left him reloading
  // 2–3 times: the first profile snapshot on a cold tab is an
  // empty/stale CACHE snapshot, and on a slow connection the server
  // snapshot landed after the grace timers, which then denied him.
  //
  // So now, for a signed-in EMAIL user, two definitive paths run in
  // parallel and neither can deny on cache/error/timeout:
  //  1. a live profile subscription (role granted/revoked in the
  //     console flips the open page; errors resubscribe with
  //     backoff), and
  //  2. a server-confirmation loop: getDocFromServer with bounded
  //     retry until the server answers definitively — role 'admin'
  //     opens the panel, role 'user' denies, a missing doc is
  //     repaired via ensureUserProfile (creates role 'user', so a
  //     non-admin is then denied definitively; an existing admin
  //     doc is returned untouched), and errors (token not attached
  //     yet, offline) retry after a token refresh.
  // Denied is rendered ONLY for a definitive guest/signed-out
  // session or a server profile role 'user' (see adminGate.ts).
  useEffect(() => {
    if (!authResolved) {
      dispatchGate({ type: 'auth-pending' })
      return
    }
    if (!uid || uid.startsWith('local-guest-') || isAnonymousUser) {
      // No email account signed in (local guest, Firebase anonymous
      // guest, or signed out): denied promptly, per the owner's rule.
      // Guests are local-only (no anonymous Firebase account is
      // created), and authResolved waits for the definitive
      // auth state, so a guest here is definitive.
      dispatchGate({ type: 'guest-definitive' })
      return
    }
    dispatchGate({ type: 'identity-changed' })
    let cancelled = false
    let settled = false
    let attempt = 0
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    let confirmTimer: ReturnType<typeof setTimeout> | null = null
    let unsubscribe: (() => void) | null = null

    const subscribe = () => {
      if (cancelled) return
      unsubscribe?.()
      unsubscribe = subscribeUserProfile(
        uid,
        (profile, meta) => {
          if (cancelled) return
          attempt = 0
          if (profile && !meta.fromCache) settled = true
          dispatchGate({
            type: 'profile',
            role: profile ? (profile.role === 'admin' ? 'admin' : 'user') : null,
            fromCache: meta.fromCache,
          })
        },
        () => {
          if (cancelled) return
          dispatchGate({ type: 'profile-error' })
          // Actually resubscribe (the errored listener is dead),
          // with backoff, until the profile resolves definitively.
          retryTimer = setTimeout(subscribe, gateRetryDelayMs(attempt))
          attempt += 1
        },
      )
    }
    subscribe()

    // Definitive server confirmation, in parallel with the
    // subscription: whichever answers first settles the gate, so a
    // signed-in admin is recognised in one server round-trip even
    // when the subscription's first snapshots are cache-only or
    // erroring. Retries continue (bounded backoff, capped) until a
    // definitive answer — never a timeout denial.
    let confirmAttempt = 0
    const confirmFromServer = async () => {
      if (cancelled || settled) return
      try {
        const profile = await getUserProfileFromServer(uid)
        if (cancelled || settled) return
        if (profile) {
          settled = true
          dispatchGate({
            type: 'profile',
            role: profile.role === 'admin' ? 'admin' : 'user',
            fromCache: false,
          })
          return
        }
        // Server definitively has no profile doc: repair it the
        // same way sign-in does. An admin doc can never be missing
        // here (the role lives on it), so the created role-'user'
        // profile settles a non-admin as denied; if the doc
        // appeared meanwhile, ensure returns it untouched.
        const current = userRef.current
        if (current && current.uid === uid && !current.isAnonymous) {
          const ensured = await ensureUserProfile(current)
          if (cancelled || settled) return
          settled = true
          dispatchGate({
            type: 'profile',
            role: ensured.role === 'admin' ? 'admin' : 'user',
            fromCache: false,
          })
          return
        }
        throw new Error('profile-missing')
      } catch {
        if (cancelled || settled) return
        dispatchGate({ type: 'profile-error' })
        // A permission error here usually means the auth token was
        // not attached/refreshed yet — force a refresh before the
        // next attempt so the retry carries a valid token.
        try {
          await userRef.current?.getIdToken(true)
        } catch {
          // Offline: the retry below still runs when back online.
        }
        if (cancelled || settled) return
        confirmTimer = setTimeout(
          () => void confirmFromServer(),
          gateRetryDelayMs(confirmAttempt),
        )
        confirmAttempt += 1
      }
    }
    void confirmFromServer()

    return () => {
      cancelled = true
      if (retryTimer) clearTimeout(retryTimer)
      if (confirmTimer) clearTimeout(confirmTimer)
      unsubscribe?.()
    }
  }, [authResolved, uid, isAnonymousUser])

  /** Manual re-check from the denied screen (fresh SERVER read). */
  const checkAgain = useCallback(async () => {
    if (!uid || uid.startsWith('local-guest-')) return
    dispatchGate({ type: 'identity-changed' })
    try {
      const profile = await getUserProfileFromServer(uid)
      dispatchGate({
        type: 'profile',
        role: profile ? (profile.role === 'admin' ? 'admin' : 'user') : null,
        fromCache: false,
      })
    } catch {
      // Still not definitive: stay on checking; the live
      // subscription above keeps retrying with backoff.
      dispatchGate({ type: 'profile-error' })
    }
  }, [uid])

  const refresh = useCallback(async () => {
    if (!user || gate !== 'admin') return
    setLoading(true)
    setError(null)
    try {
      // allSettled: one failing read (e.g. audit log) must never
      // freeze the Registered Users list and hide new accounts.
      const [statsRes, usersRes, auditRes] = await Promise.allSettled([
        getUserStats(user.uid),
        listUsers(user.uid),
        listAuditLog(user.uid, 50),
      ])
      if (statsRes.status === 'fulfilled') setStats(statsRes.value)
      if (usersRes.status === 'fulfilled') setUsers(usersRes.value)
      if (auditRes.status === 'fulfilled') setAudit(auditRes.value)
      if (usersRes.status === 'rejected') throw usersRes.reason
      setLastRefreshedAt(serverNowMs())
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load admin data.')
    } finally {
      setLoading(false)
    }
  }, [user, gate])

  useEffect(() => {
    if (gate !== 'admin') return
    void refresh()
    // Keep online/offline status fresh while the panel is open.
    const timer = setInterval(() => void refresh(), 30_000)
    return () => clearInterval(timer)
  }, [gate, refresh])

  const filteredUsers = useMemo(() => {
    const needle = search.trim().toLowerCase()
    if (!needle) return users
    return users.filter(
      (u) =>
        u.displayName.toLowerCase().includes(needle) ||
        u.email.toLowerCase().includes(needle),
    )
  }, [users, search])

  const selectedUser = users.find((u) => u.uid === selectedUid) ?? null

  // If checking drags on (very slow network), say so instead of
  // leaving a bare spinner line — still never a denied flash.
  const [checkingSlow, setCheckingSlow] = useState(false)
  useEffect(() => {
    if (gate !== 'checking') {
      setCheckingSlow(false)
      return
    }
    const timer = setTimeout(() => setCheckingSlow(true), 15_000)
    return () => clearTimeout(timer)
  }, [gate])

  // Sidebar navigation state: active section (hash deep-linked),
  // desktop collapse (icons only) and phone drawer.
  const [activeSection, setActiveSection] =
    useState<AdminSectionId>(sectionFromHash)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  useEffect(() => {
    const onHashChange = () => setActiveSection(sectionFromHash())
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])
  // Browser notifications (the owner, 2026-12-26): after logging in
  // to the Admin Panel, ask notification permission — whoever
  // allows gets browser notifications for new deposit / withdraw
  // requests, support messages, duplicate-email attempts,
  // repeated same-candle trades and multiple-login flags (also
  // while the tab is in the background, via the service worker);
  // whoever does not allow gets none, red dots still work.
  // True closed-browser push additionally needs a server-side
  // push sender (FCM + Cloud Functions) — see adminNotifications.ts.
  const [notifPermission, setNotifPermission] =
    useState<AdminNotificationPermission>('default')
  const [notifPromptDismissed, setNotifPromptDismissed] = useState(false)
  // PWA install (the owner, 2026-12-26: the APP should get offline
  // notifications; web not working offline is fine). Capture the
  // browser install prompt; installed (standalone) app gets the
  // same permission flow, ready for push delivery.
  const [installPrompt, setInstallPrompt] = useState(false)
  const [installGuidance, setInstallGuidance] = useState<string | null>(null)
  const [installDismissed, setInstallDismissed] = useState(false)
  // Same as user panel (the owner, 2026-12-26: "admin panel er o
  // download ta amon kore dew"): pressing Install starts Chrome's
  // install dialog immediately via the early-captured prompt;
  // guidance only when Chrome has not offered one (iOS etc.).
  // Install option always visible on the web, hidden in the app.
  const [isInstalledApp, setIsInstalledApp] =
    useState(isInstalledAppDisplay)
  useEffect(() => subscribeInstallPrompt(setInstallPrompt), [])
  useEffect(() => {
    const onInstalled = () => setIsInstalledApp(true)
    window.addEventListener('appinstalled', onInstalled)
    return () => window.removeEventListener('appinstalled', onInstalled)
  }, [])
  const permissionRef = useRef<AdminNotificationPermission>('default')
  const notifiedRef = useRef<Set<string>>(new Set())
  const baselineRef = useRef<Set<string>>(new Set())
  const latestAlertsRef = useRef<Record<string, AdminAlert[]>>({})
  useEffect(() => {
    permissionRef.current = notifPermission
  }, [notifPermission])
  useEffect(() => {
    if (gate !== 'admin' || !uid) return
    setNotifPermission(notificationPermission())
    notifiedRef.current = loadNotifiedIds(uid)
    baselineRef.current = new Set()
    latestAlertsRef.current = {}
    void registerAdminServiceWorker()
    // Already allowed on an earlier visit: refresh the FCM token
    // registration (dormant until a VAPID key is configured).
    if (notificationPermission() === 'granted') {
      void registerAdminPushToken(uid)
    }
  }, [gate, uid])
  const dispatchAlerts = useCallback(
    (source: string, alerts: AdminAlert[]) => {
      latestAlertsRef.current[source] = alerts
      const isBaseline = !baselineRef.current.has(source)
      baselineRef.current.add(source)
      const fresh = newAlerts(alerts, notifiedRef.current, isBaseline)
      if (isBaseline) {
        // Pre-existing items: silent baseline, never spam.
        alerts.forEach((a) => notifiedRef.current.add(a.id))
        if (uid) saveNotifiedIds(uid, notifiedRef.current)
        return
      }
      if (permissionRef.current !== 'granted') return
      fresh.slice(0, 3).forEach((a) => void showAdminNotification(a))
      fresh.forEach((a) => notifiedRef.current.add(a.id))
      if (uid && fresh.length > 0) saveNotifiedIds(uid, notifiedRef.current)
    },
    [uid],
  )
  const enableNotifications = useCallback(async () => {
    if (!('Notification' in window)) {
      setNotifPermission('unsupported')
      return
    }
    const result = await Notification.requestPermission()
    setNotifPermission(result)
    permissionRef.current = result
    if (result !== 'granted' || !uid) return
    await registerAdminServiceWorker()
    void registerAdminPushToken(uid)
    // Anything that arrived while permission was undecided now
    // notifies once (capped); baseline items were already marked.
    const pending = Object.values(latestAlertsRef.current).flatMap((alerts) =>
      newAlerts(alerts, notifiedRef.current, false),
    )
    pending.slice(0, 3).forEach((a) => void showAdminNotification(a))
    pending.forEach((a) => notifiedRef.current.add(a.id))
    saveNotifiedIds(uid, notifiedRef.current)
    if (pending.length === 0) {
      void showAdminNotification({
        id: 'test',
        kind: 'support',
        title: 'Admin notifications on',
        body: 'New deposit, withdraw, support and security alerts will appear here.',
        hash: '#dashboard',
        createdMs: null,
      })
    }
  }, [uid])

  // Red-dot notifications (the owner, 2026-12-26): a new deposit
  // request, withdraw request or support message puts a red dot
  // on that sidebar option; opening the section (seen) clears it.
  // Seen marks persist per admin (adminBadges.ts).
  const [seen, setSeen] = useState<AdminSeenState>(EMPTY_SEEN)
  const [latestBadgeMs, setLatestBadgeMs] = useState<
    Record<BadgeSectionId, number | null>
  >({ deposits: null, withdrawals: null, support: null, duplicateEmails: null, repeatedTrades: null })
  useEffect(() => {
    if (gate === 'admin' && uid) setSeen(loadAdminSeen(uid))
  }, [gate, uid])
  useEffect(() => {
    if (gate !== 'admin') return
    let unsubs: (() => void)[] = []
    try {
      const { db } = getFirebase()
      const watch = (
        collectionName: string,
        section: BadgeSectionId,
        isUnseenItem: (data: Record<string, unknown>) => boolean,
        buildAlert: (
          id: string,
          data: Record<string, unknown>,
        ) => AdminAlert | null,
      ) =>
        onSnapshot(
          query(
            collection(db, collectionName),
            orderBy('createdAt', 'desc'),
            limit(50),
          ),
          (snapshot) => {
            let latest: number | null = null
            snapshot.forEach((d) => {
              const data = d.data() as Record<string, unknown>
              if (!isUnseenItem(data)) return
              const ts = data.createdAt as { toMillis?: () => number } | undefined
              const ms =
                ts && typeof ts.toMillis === 'function' ? ts.toMillis() : null
              if (ms !== null && (latest === null || ms > latest)) latest = ms
            })
            setLatestBadgeMs((prev) =>
              prev[section] === latest ? prev : { ...prev, [section]: latest },
            )
            const alerts: AdminAlert[] = []
            snapshot.forEach((d) => {
              const alert = buildAlert(d.id, d.data() as Record<string, unknown>)
              if (alert) alerts.push(alert)
            })
            dispatchAlerts(section, alerts)
          },
          () => {
            // Rules not published yet — no dot, never a crash.
          },
        )
      unsubs = [
        watch('depositRequests', 'deposits', (d) => d.status === 'pending', depositAlert),
        watch('withdrawRequests', 'withdrawals', (d) => d.status === 'pending', withdrawalAlert),
        watch('supportMessages', 'support', (d) => d.status === 'new', supportAlert),
        // Duplicate-email sign-up attempts dot the Dashboard option.
        watch('duplicateEmailAttempts', 'duplicateEmails', (d) => d.seen !== true, duplicateEmailAlert),
      ]
    } catch {
      unsubs = []
    }
    return () => unsubs.forEach((u) => u())
  }, [gate, dispatchAlerts])
  // Repeated same-candle trades (the owner, 2026-12-26): 1-4 users
  // repeatedly trading one candle puts a red dot on Dashboard and
  // an alert entry there, updating as it repeats.
  useEffect(() => {
    if (gate !== 'admin') return
    return subscribeAllLiveTrades((trades) => {
      const alerts = detectRepeatedCandleAlerts(trades, serverNowMs())
      const latest =
        alerts.length > 0 ? Math.max(...alerts.map((a) => a.latestTradeMs)) : null
      setLatestBadgeMs((prev) =>
        prev.repeatedTrades === latest ? prev : { ...prev, repeatedTrades: latest },
      )
      dispatchAlerts('repeatedTrades', alerts.map(repeatedTradesAlert))
    })
  }, [gate, dispatchAlerts])
  // Multiple-login flags (more than 4 active devices) also fire a
  // browser notification when a user newly trips the flag.
  useEffect(() => {
    if (gate !== 'admin' || lastRefreshedAt === null) return
    dispatchAlerts(
      'multipleLogin',
      users.filter((u) => u.multipleLogin).map(multipleLoginAlert),
    )
  }, [gate, users, lastRefreshedAt, dispatchAlerts])
  const badgeFor = useCallback(
    (id: AdminSectionId): boolean => {
      if (id === 'dashboard') {
        return (
          hasUnseen(latestBadgeMs.duplicateEmails, seen.duplicateEmails) ||
          hasUnseen(latestBadgeMs.repeatedTrades, seen.repeatedTrades)
        )
      }
      return (
        (id === 'deposits' || id === 'withdrawals' || id === 'support') &&
        hasUnseen(latestBadgeMs[id], seen[id])
      )
    },
    [latestBadgeMs, seen],
  )
  const clearBadge = useCallback(
    (id: AdminSectionId) => {
      const badgeId: BadgeSectionId | null =
        id === 'dashboard'
          ? 'duplicateEmails'
          : id === 'deposits' || id === 'withdrawals' || id === 'support'
            ? id
            : null
      if (badgeId === null) return
      setSeen((prev) => {
        let next = markSeen(
          prev,
          badgeId,
          Math.max(serverNowMs(), latestBadgeMs[badgeId] ?? 0),
        )
        if (id === 'dashboard') {
          next = markSeen(
            next,
            'repeatedTrades',
            Math.max(serverNowMs(), latestBadgeMs.repeatedTrades ?? 0),
          )
        }
        if (uid && next !== prev) saveAdminSeen(uid, next)
        return next
      })
    },
    [latestBadgeMs, uid],
  )
  // Landing directly on a badged section (hash deep-link) is seeing it.
  useEffect(() => {
    if (gate === 'admin') clearBadge(activeSection)
    // Only on section/gate change, not on every latest-item update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gate, activeSection])

  const selectSection = useCallback(
    (id: AdminSectionId) => {
      setActiveSection(id)
      setMobileNavOpen(false)
      window.history.replaceState(null, '', `#${id}`)
      window.scrollTo({ top: 0 })
      clearBadge(id)
    },
    [clearBadge],
  )
  const toggleSidebar = useCallback(() => {
    if (window.innerWidth < 1024) setMobileNavOpen((v) => !v)
    else setSidebarCollapsed((v) => !v)
  }, [])

  if (!authResolved || gate === 'checking') {
    return (
      <div className="mx-auto flex min-h-[60vh] w-full max-w-6xl items-center justify-center px-4 py-10">
        <div className="text-center">
          <p className="text-sm text-slate-400">Checking access…</p>
          {gateDetail ? (
            <p className="mt-2 text-xs font-semibold text-amber-300">{gateDetail}</p>
          ) : checkingSlow ? (
            <p className="mt-2 text-xs text-slate-500">
              Still checking — this can take a while on a slow connection.
            </p>
          ) : null}
          {user?.email ? (
            <p className="mt-2 text-xs text-slate-500">Signed in as {user.email}</p>
          ) : null}
        </div>
      </div>
    )
  }

  if (gate === 'denied' || !user) {
    // Clean admin login page (the owner, 2026-12-27): on the admin URL
    // a signed-out visitor sees only the email + password login —
    // no user-site UI, no sign-up, no access-denied clutter. The
    // denied screen below is only for a signed-in NON-admin.
    if (!user?.email) {
      return (
        <SignIn
          variant="admin"
          onSuccess={() => void checkAgain()}
          onGoSignUp={() => {}}
          onGoHome={() => {}}
        />
      )
    }
    return (
      <div className="mx-auto flex min-h-[60vh] w-full max-w-6xl items-center justify-center px-4 py-10">
        <div className="w-full max-w-md rounded-2xl border border-ink-700 bg-ink-900 p-6 text-center sm:p-8">
          <ShieldAlert className="mx-auto h-10 w-10 text-down" />
          <h1 className="mt-4 text-xl font-bold text-white">Access denied — admin only</h1>
          <p className="mt-2 text-sm text-slate-400">
            This panel is only available to administrators. If you believe you should have
            access, ask an existing admin to grant your account the admin role.
          </p>
          <p className="mt-3 text-xs text-slate-500">
            {user?.email
              ? `Signed in as ${user.email}`
              : 'You are not signed in with an email account (guest session).'}
          </p>
          {gateDetail ? (
            <p className="mt-1 text-xs font-semibold text-amber-300">{gateDetail}</p>
          ) : null}
          {user && !user.uid.startsWith('local-guest-') ? (
            <p className="mt-1 break-all font-mono text-[11px] text-slate-500">
              Account ID: {user.uid}
            </p>
          ) : null}
          <div className="mt-6 flex flex-wrap justify-center gap-2">
            <button
              type="button"
              onClick={() => void checkAgain()}
              className="rounded-xl border border-ink-600 px-4 py-2.5 text-sm font-bold text-slate-200 hover:bg-ink-800"
            >
              Check again
            </button>
            <button
              type="button"
              onClick={onGoSignIn}
              className="rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90"
            >
              Sign in with another account
            </button>
            <button
              type="button"
              onClick={() => void signOut()}
              className="rounded-xl border border-ink-600 px-4 py-2.5 text-sm font-bold text-slate-200 hover:bg-ink-800"
            >
              Sign out
            </button>
          </div>
        </div>
      </div>
    )
  }

  const activeItem =
    ADMIN_NAV.flatMap((g) => g.items).find((i) => i.id === activeSection) ??
    ADMIN_NAV[0].items[0]

  const sectionHeading = (title: string, description: string) => (
    <div>
      <h1 className="text-2xl font-bold text-white sm:text-3xl">{title}</h1>
      <p className="mt-1 text-sm text-slate-400">{description}</p>
    </div>
  )

  return (
    <div className="flex min-h-screen w-full bg-ink-950">
      {/* Mobile drawer backdrop */}
      {mobileNavOpen && (
        <button
          type="button"
          aria-label="Close menu"
          onClick={() => setMobileNavOpen(false)}
          className="fixed inset-0 z-30 bg-black/70 lg:hidden"
        />
      )}

      {/* Left sidebar — every option has its own name; selecting one
          opens only that section. Phone: overlay drawer via the
          3-line (hamburger) button. Desktop: collapsible to icons. */}
      <aside
        className={`fixed inset-y-0 left-0 z-40 flex w-64 max-w-[85vw] shrink-0 flex-col border-r border-ink-700 bg-ink-900 shadow-2xl transition-all duration-200 lg:sticky lg:top-0 lg:h-screen lg:translate-x-0 lg:shadow-none ${
          mobileNavOpen ? 'translate-x-0' : '-translate-x-full'
        } ${sidebarCollapsed ? 'lg:w-[76px]' : 'lg:w-64'}`}
      >
        <div className="flex items-center gap-2.5 border-b border-ink-700 px-4 py-4">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent/15 text-accent">
            <ShieldAlert className="h-5 w-5" />
          </span>
          <span className={`min-w-0 ${sidebarCollapsed ? 'lg:hidden' : ''}`}>
              <span className="block truncate text-sm font-bold text-white">
                CRYPTONIXX
              </span>
              <span className="block text-xs text-slate-400">Admin Panel</span>
          </span>
          <button
            type="button"
            aria-label="Close menu"
            onClick={() => setMobileNavOpen(false)}
            className="ml-auto rounded-lg p-1.5 text-slate-400 hover:bg-ink-800 hover:text-white lg:hidden"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <nav className="flex-1 overflow-y-auto px-3 py-4" aria-label="Admin sections">
          {ADMIN_NAV.map((group) => (
            <div key={group.label} className="mb-5">
              <p className={`px-2 pb-2 text-[11px] font-bold tracking-wider text-slate-500 uppercase ${sidebarCollapsed ? 'lg:hidden' : ''}`}>
                {group.label}
              </p>
              <ul className="space-y-1">
                {group.items.map((item) => {
                  const Icon = item.icon
                  const isActive = item.id === activeSection
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        onClick={() => selectSection(item.id)}
                        aria-current={isActive ? 'page' : undefined}
                        title={item.label}
                        className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-semibold transition-colors ${
                          isActive
                            ? 'bg-accent text-ink-950'
                            : 'text-slate-300 hover:bg-ink-800 hover:text-white'
                        } ${sidebarCollapsed ? 'lg:justify-center lg:px-0' : ''}`}
                      >
                        <span className="relative shrink-0">
                          <Icon className="h-5 w-5" />
                          {badgeFor(item.id) && (
                            <span
                              aria-label="New items"
                              className="absolute -top-1 -right-1 h-2.5 w-2.5 rounded-full bg-down ring-2 ring-ink-900"
                            />
                          )}
                        </span>
                        <span className={sidebarCollapsed ? 'lg:hidden' : ''}>
                          {item.label}
                        </span>
                        {badgeFor(item.id) && (
                          <span
                            className={`ml-auto h-2.5 w-2.5 shrink-0 rounded-full bg-down ${sidebarCollapsed ? 'lg:hidden' : ''}`}
                          />
                        )}
                      </button>
                    </li>
                  )
                })}
              </ul>
            </div>
          ))}
        </nav>

        <div className="space-y-1 border-t border-ink-700 px-3 py-3">
          <button
            type="button"
            onClick={() => void signOut()}
            title="Logout"
            className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-semibold text-slate-300 hover:bg-ink-800 hover:text-white ${sidebarCollapsed ? 'lg:justify-center lg:px-0' : ''}`}
          >
            <LogOut className="h-5 w-5 shrink-0" />
            <span className={sidebarCollapsed ? 'lg:hidden' : ''}>Logout</span>
          </button>
        </div>
      </aside>

      {/* Content — one section at a time */}
      <div className="min-w-0 flex-1">
        <header className="sticky top-0 z-20 flex items-center gap-3 border-b border-ink-700 bg-ink-950/95 px-4 py-3 backdrop-blur sm:px-6">
          <button
            type="button"
            aria-label="Toggle menu"
            onClick={toggleSidebar}
            className="rounded-xl border border-ink-600 p-2 text-slate-200 hover:bg-ink-800"
          >
            <Menu className="h-5 w-5" />
          </button>
          <p className="truncate text-base font-bold text-white">{activeItem.label}</p>
          <div className="ml-auto flex items-center gap-2">
            {/* Install beside the bell, like the user panel: always
                visible on the web, hidden inside the installed app;
                pressing it starts Chrome's install immediately. */}
            <InstallAppButton appName="CRYPTONIXX Admin" className="flex items-center justify-center rounded-xl border border-ink-600 p-2.5 text-slate-200 hover:bg-ink-800" />
            <button
              type="button"
              aria-label={
                notifPermission === 'granted'
                  ? 'Admin notifications on — send a test notification'
                  : 'Enable admin notifications'
              }
              title={
                notifPermission === 'granted'
                  ? 'Admin notifications on'
                  : notifPermission === 'denied'
                    ? 'Admin notifications blocked in browser settings'
                    : 'Enable admin notifications'
              }
              onClick={() => {
                if (notifPermission === 'granted') {
                  void showAdminNotification({
                    id: 'test',
                    kind: 'support',
                    title: 'Admin notifications on',
                    body: 'New deposit, withdraw, support and security alerts will appear here.',
                    hash: '#dashboard',
                    createdMs: null,
                  })
                } else {
                  setNotifPromptDismissed(false)
                  void enableNotifications()
                }
              }}
              className="rounded-xl border border-ink-600 p-2.5 text-slate-200 hover:bg-ink-800"
            >
              {notifPermission === 'granted' ? (
                <BellRing className="h-4 w-4 text-accent" />
              ) : notifPermission === 'denied' || notifPermission === 'unsupported' ? (
                <BellOff className="h-4 w-4 text-slate-500" />
              ) : (
                <Bell className="h-4 w-4" />
              )}
            </button>
            <button
              type="button"
              onClick={() => void refresh()}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
              {loading ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>
        </header>

        <main className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6 sm:py-8">
          {shouldShowPermissionPrompt(notifPermission, notifPromptDismissed) && (
            <div className="mb-6 rounded-2xl border border-accent/40 bg-accent/10 px-4 py-4 sm:px-5">
              <p className="flex items-center gap-2 text-sm font-bold text-white">
                <BellRing className="h-5 w-5 text-accent" />
                Enable admin notifications?
              </p>
              <p className="mt-1 text-sm text-slate-300">
                Allow notifications and this device will alert you for new
                deposit requests, withdraw requests, support messages and
                security alerts — even while this tab is in the background.
                If you do not allow, no notifications will be sent; the red
                dots in the menu still work.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void enableNotifications()}
                  className="rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90"
                >
                  Allow notifications
                </button>
                <button
                  type="button"
                  onClick={() => setNotifPromptDismissed(true)}
                  className="rounded-xl border border-ink-600 px-4 py-2.5 text-sm font-bold text-slate-200 hover:bg-ink-800"
                >
                  Not now
                </button>
              </div>
            </div>
          )}
          {notifPermission === 'denied' && !notifPromptDismissed && (
            <div className="mb-6 rounded-2xl border border-ink-600 bg-ink-900 px-4 py-4 sm:px-5">
              <p className="flex items-center gap-2 text-sm font-bold text-white">
                <BellOff className="h-5 w-5 text-slate-400" />
                Admin notifications are blocked
              </p>
              <p className="mt-1 text-sm text-slate-400">
                This browser is set to block notifications for this site, so
                no admin notifications will arrive here. To turn them on,
                open the browser site settings for cryptonixx.vercel.app, set
                Notifications to Allow, then reload this panel. The red dots
                in the menu still work.
              </p>
              <button
                type="button"
                onClick={() => setNotifPromptDismissed(true)}
                className="mt-3 rounded-xl border border-ink-600 px-4 py-2.5 text-sm font-bold text-slate-200 hover:bg-ink-800"
              >
                Dismiss
              </button>
            </div>
          )}
          {notifPermission === 'unsupported' && !notifPromptDismissed && (
            <div className="mb-6 rounded-2xl border border-ink-600 bg-ink-900 px-4 py-4 sm:px-5">
              <p className="flex items-center gap-2 text-sm font-bold text-white">
                <BellOff className="h-5 w-5 text-slate-400" />
                Notifications are not supported in this browser
              </p>
              <p className="mt-1 text-sm text-slate-400">
                This browser cannot show admin notifications (on iPhone,
                add the site to the Home Screen first). The red dots in the
                menu still work.
              </p>
              <button
                type="button"
                onClick={() => setNotifPromptDismissed(true)}
                className="mt-3 rounded-xl border border-ink-600 px-4 py-2.5 text-sm font-bold text-slate-200 hover:bg-ink-800"
              >
                Dismiss
              </button>
            </div>
          )}
          {!isInstalledApp && !installDismissed && (
            <div className="mb-6 rounded-2xl border border-ink-600 bg-ink-900 px-4 py-4 sm:px-5">
              <p className="flex items-center gap-2 text-sm font-bold text-white">
                <Download className="h-5 w-5 text-accent" />
                Install the CRYPTONIXX Admin app for notifications
              </p>
              <p className="mt-1 text-sm text-slate-400">
                Install CRYPTONIXX Admin as a separate app on this phone and allow
                notifications inside the app — admin alerts (deposit,
                withdraw, support, security) are set up for the app.
                In a plain web tab, notifications arrive while the tab
                is open or in the background.
                {isIosDevice()
                  ? ' On iPhone: tap Share, then Add to Home Screen, open the app, sign in to the Admin Panel and allow notifications.'
                  : installGuidance && !installPrompt
                    ? ` ${installGuidance}`
                    : ''}
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => {
                    void promptInstall().then(async (outcome) => {
                      if (outcome === 'unavailable') {
                        setInstallGuidance(
                          await resolveInstallGuidance('CRYPTONIXX Admin'),
                        )
                      }
                    })
                  }}
                  className="rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90"
                >
                  Install app
                </button>
                <button
                  type="button"
                  onClick={() => setInstallDismissed(true)}
                  className="rounded-xl border border-ink-600 px-4 py-2.5 text-sm font-bold text-slate-200 hover:bg-ink-800"
                >
                  Not now
                </button>
              </div>
            </div>
          )}
          {activeSection === 'dashboard' && (
            <>
              <div>
                <h1 className="text-2xl font-bold text-white sm:text-3xl">Admin Panel</h1>
                <p className="mt-1 text-sm text-slate-400">
                  User management, deposits, presence and admin activity.
                </p>
              </div>

              {error && (
                <p className="mt-4 rounded-xl border border-down/40 bg-down/10 px-4 py-3 text-sm font-semibold text-down">
                  {error}
                </p>
              )}

              <DuplicateEmailAlerts profileEmails={users.map((u) => u.email)} />
              <RepeatedTradeAlerts />
              <GuestCleanupCard adminUid={user.uid} />

              <div className="mt-6">
                {stats ? (
                  <StatCards stats={stats} />
                ) : (
                  <div className="grid grid-cols-3 gap-2 sm:gap-3">
                    {[0, 1, 2].map((i) => (
                      <div key={i} className="h-[92px] animate-pulse rounded-2xl border border-ink-700 bg-ink-900" />
                    ))}
                  </div>
                )}
              </div>

              <div className="mt-8 grid grid-cols-1 gap-6 lg:grid-cols-5">
                <section className="lg:col-span-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <h2 className="text-lg font-bold text-white">
                      Registered Users{' '}
                      <span className="text-sm font-semibold text-slate-400">
                        ({filteredUsers.length} of {users.length})
                      </span>
                    </h2>
                    {lastRefreshedAt && (
                      <span className="text-xs text-slate-500">
                        Updated {new Date(lastRefreshedAt).toLocaleTimeString('en-GB', { hour12: false, timeZone: 'Asia/Dhaka' })}
                      </span>
                    )}
                  </div>
                  <div className="relative mt-3">
                    <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
                    <input
                      type="search"
                      placeholder="Search by name or email…"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      aria-label="Search users by name or email"
                      className={inputClassName}
                    />
                  </div>
                  <div className="mt-3">
                    <UserTable
                      users={filteredUsers}
                      selectedUid={selectedUid}
                      onSelect={(u) => setSelectedUid(u.uid)}
                    />
                  </div>
                  <p className="mt-3 text-xs text-slate-500">
                    Online means the user&apos;s last presence heartbeat was within the last 90
                    seconds. Click a user to adjust their balance.
                  </p>
                </section>

                <section className="lg:col-span-2">
                  <h2 className="text-lg font-bold text-white">User details</h2>
                  <div className="mt-3">
                    {selectedUser?.profileDocMissing ? (
                      <div className="rounded-2xl border border-ink-700 bg-ink-900 px-4 py-6 text-sm text-slate-300">
                        <p className="font-bold text-white">{selectedUser.displayName}</p>
                        <p className="mt-0.5 text-slate-400">{selectedUser.email}</p>
                        <p className="mt-3">
                          <span className="rounded-full bg-up/15 px-2.5 py-1 text-xs font-semibold text-up">Active account</span>
                        </p>
                        <dl className="mt-4 space-y-2">
                          <div className="flex justify-between gap-4"><dt className="text-slate-400">Demo balance</dt><dd className="font-mono font-bold text-white">$10,000.00</dd></div>
                          <div className="flex justify-between gap-4"><dt className="text-slate-400">Live balance</dt><dd className="font-mono font-bold text-white">$0.00</dd></div>
                        </dl>
                        <p className="mt-4 text-slate-400">
                          This account became active as soon as it was created. Its UID and
                          balance controls will appear here after the profile record syncs.
                        </p>
                      </div>
                    ) : selectedUser ? (
                      <UserDetailPanel
                        user={selectedUser}
                        adminUid={user.uid}
                        onClose={() => setSelectedUid(null)}
                        onChanged={() => void refresh()}
                      />
                    ) : (
                      <div className="rounded-2xl border border-dashed border-ink-600 bg-ink-900/60 px-4 py-10 text-center text-sm text-slate-400">
                        Select a user from the list to adjust their balance.
                      </div>
                    )}
                  </div>
                </section>
              </div>
            </>
          )}

          {activeSection === 'candle' && (
            <>
              {sectionHeading('Candle Control', 'Live UP / DOWN totals, running-candle UP / DOWN, last-20-seconds confirm and GAP for any market.')}
              <div className="mt-6"><CandleControls /></div>
            </>
          )}

          {activeSection === 'chart-upload' && (
            <>
              {sectionHeading('Chart Upload', 'Upload a chart picture from the side panel — the market candles will follow that picture. Plus Auto Mode: at any amount, the larger UP/DOWN side loses.')}
              <div className="mt-6"><ChartUploadControls /></div>
            </>
          )}

          {activeSection === 'markets' && (
            <>
              {sectionHeading('Markets', 'Edit payout and trade limits, enable or disable any market. New markets are added from Add & Manage.')}
              <div className="mt-6"><MarketControls view="markets" /></div>
            </>
          )}

          {activeSection === 'auto' && (
            <>
              {sectionHeading('Auto Mode', 'Per-market Auto Mode: the side with more live dollars loses, unless you manually set that candle.')}
              <div className="mt-6"><MarketControls view="auto" /></div>
            </>
          )}

          {activeSection === 'deposits' && (
            <>
              {sectionHeading('Deposit Request', 'Only users who requested a deposit are listed, with the dollar amount they requested. Accept to credit exactly that amount to their Live balance, or reject it.')}
              <div className="mt-6">
                <DepositRequestsControls adminUid={user.uid} onChanged={() => void refresh()} />
              </div>
            </>
          )}

          {activeSection === 'withdrawals' && (
            <>
              {sectionHeading('Withdraw Request', 'Only users who requested a withdrawal are listed, with their name, withdrawal account and dollar amount. Accept to deduct exactly that amount from their Live balance, or reject it.')}
              <div className="mt-6">
                <WithdrawRequestsControls adminUid={user.uid} onChanged={() => void refresh()} />
              </div>
            </>
          )}

          {activeSection === 'payments' && (
            <>
              {sectionHeading('Payment Settings', 'Edit, reorder, enable/disable or delete deposit methods, and set the rate and limits. New methods are added from Add & Manage.')}
              <div className="mt-6"><PaymentSettingsControls /></div>
            </>
          )}

          {activeSection === 'notifications' && (
            <>
              {sectionHeading('Notifications', 'Announcements shown behind the Trade bell. Edit, enable/disable or delete notifications; new ones are added from Add & Manage.')}
              <div className="mt-6"><NotificationControls /></div>
            </>
          )}

          {activeSection === 'support' && (
            <>
              {sectionHeading('Support', 'Messages users sent from Support in the user panel. Reply here — the user sees your reply in their Support panel.')}
              <div className="mt-6"><SupportMessagesControls /></div>
            </>
          )}

          {activeSection === 'indicators' && (
            <>
              {sectionHeading('Indicators', 'Chart indicators for the Trade page — enable, disable or remove the current ones. New indicators are added from Add & Manage; changes apply to every user\u2019s chart live.')}
              <div className="mt-6"><IndicatorControls adminUid={user.uid} /></div>
            </>
          )}



          {activeSection === 'add' && (
            <>
              {sectionHeading('Add & Manage', 'Everything you can add, in one place — market, indicator, deposit option, notification and chart. Each form below is the same one from its own section; nothing works differently here.')}
              <div className="mt-5 flex flex-wrap gap-2">
                {[
                  ['add-market', 'Add Market'],
                  ['add-indicator', 'Add Indicator'],
                  ['add-deposit-option', 'Add Deposit Option'],
                  ['add-notification', 'Add Notification'],
                  ['add-chart', 'Add Chart'],
                ].map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                    className="inline-flex items-center gap-1.5 rounded-full border border-ink-600 px-3.5 py-2 text-sm font-bold text-slate-200 hover:bg-ink-800"
                  >
                    <Plus className="h-4 w-4 text-accent" /> {label}
                  </button>
                ))}
              </div>

              <section id="add-market" className="mt-10 scroll-mt-24">
                <h2 className="flex items-center gap-2 text-lg font-bold text-white"><Store className="h-5 w-5 text-accent" /> Add Market</h2>
                <p className="mt-1 text-sm text-slate-400">Add a new market for every user, or edit payout, trade limits and on/off for the markets below.</p>
                <div className="mt-4"><MarketControls view="markets" showAdd /></div>
              </section>

              <section id="add-indicator" className="mt-12 scroll-mt-24">
                <h2 className="flex items-center gap-2 text-lg font-bold text-white"><Activity className="h-5 w-5 text-accent" /> Add Indicator</h2>
                <p className="mt-1 text-sm text-slate-400">Add a chart indicator — it draws on every user’s Trade chart. Drawing tools (lines, rectangle, text) are already built into the Trade chart for users.</p>
                <div className="mt-4"><IndicatorControls adminUid={user.uid} showAdd /></div>
              </section>

              <section id="add-deposit-option" className="mt-12 scroll-mt-24">
                <h2 className="flex items-center gap-2 text-lg font-bold text-white"><CreditCard className="h-5 w-5 text-accent" /> Add Deposit Option</h2>
                <p className="mt-1 text-sm text-slate-400">Add a deposit method (bKash, Nagad, Binance or any new one), or edit, reorder, enable/disable the methods below.</p>
                <div className="mt-4"><PaymentSettingsControls showAdd /></div>
              </section>

              <section id="add-notification" className="mt-12 scroll-mt-24">
                <h2 className="flex items-center gap-2 text-lg font-bold text-white"><Bell className="h-5 w-5 text-accent" /> Add Notification</h2>
                <p className="mt-1 text-sm text-slate-400">Add an announcement behind the Trade bell, or edit, enable/disable the notifications below.</p>
                <div className="mt-4"><NotificationControls showAdd /></div>
              </section>

              <section id="add-chart" className="mt-12 scroll-mt-24">
                <h2 className="flex items-center gap-2 text-lg font-bold text-white"><Upload className="h-5 w-5 text-accent" /> Add Chart</h2>
                <p className="mt-1 text-sm text-slate-400">Upload a chart picture for a market — its candles will follow that picture on every device, looping after the last candle. CSV/JSON candle data also works.</p>
                <div className="mt-4"><ChartUploadControls showAdd /></div>
              </section>

            </>
          )}

          {activeSection === 'promo' && (
            <>
              {sectionHeading('Promo Code', 'Set the deposit promo code, bonus percent and minimum deposit. A user entering the code and depositing at least the minimum gets that percent as bonus with the deposit.')}
              <div className="mt-6"><PromoCodeControls adminUid={user.uid} /></div>
            </>
          )}

          {activeSection === 'app-download' && (
            <>
              {sectionHeading('App Download', 'Turn the Download option on or off for the user panel and save its download link below. Pressing Download in the user panel opens that link.')}
              <div className="mt-6"><DownloadSettingsControls adminUid={user.uid} /></div>
            </>
          )}

          {activeSection === 'password' && (
            <>
              {sectionHeading('Change Password', 'Change your admin account password. The old password must be correct.')}
              <div className="mt-6"><ChangePasswordControls email={user?.email ?? null} /></div>
            </>
          )}

          {activeSection === 'audit' && (
            <>
              {sectionHeading('Audit Log', 'Every balance adjustment, real-balance change, indicator change and deposit/withdrawal approval/rejection, latest first.')}
              <div className="mt-6"><AuditLog records={audit} /></div>
            </>
          )}
        </main>
      </div>
    </div>
  )
}
