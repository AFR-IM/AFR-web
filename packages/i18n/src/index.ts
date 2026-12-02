// @afr/i18n — locale catalogs for AFR.IM.
// Single source of localized vocabulary for the web app (apps/web/src/i18n/loader.ts
// imports `catalogs` / `getCatalog` from this module — do not rename exports).
//
// All source code and comments are in English; zh-CN values are Chinese translations
// (UA names, file names like llms.txt, and protocol terms stay in English).
//
// Content sources (spec v1.0):
//   - checks: engine CheckResult ids from packages/afr/src/{l1,l2,l3}.ts, EN = `name` in source
//   - layers: spec §3.1 three-layer model
//   - grades: spec §3.5 (lines 209-217)
//   - strategies: spec §3.2 A1 StrategyTag
//   - categories: the 14 product category slugs
//   - ui: page vocabulary for the site's main pages

export type Locale = 'en' | 'zh-CN';

export interface Catalog {
  ui: Record<string, string>;
  checks: Record<string, string>; // engine check id -> localized name
  layers: Record<string, string>; // 'L1' | 'L2' | 'L3' -> name
  grades: Record<string, { label: string; slogan: string }>;
  strategies: Record<string, { label: string; desc: string; gloss: string }>;
  categories: Record<string, { name: string; blurb: string }>; // 14 slugs
}

const en: Catalog = {
  ui: {
    // Global chrome / nav (Base.astro + P1-P7)
    siteName: 'AFR.IM — AI Friendliness Directory',
    tagline: 'Objective AI-friendliness ratings for every website.',
    navHome: 'Home',
    navCategories: 'Categories',
    navMethod: 'Method',
    navSubmit: 'Submit',
    navBot: 'For Bots',
    navAbout: 'About',
    navCharity: 'Charity',
    navPro: 'AFR Pro',
    searchPlaceholder: 'Search a domain…',
    searchNavLabel: 'Site search',
    skipToContent: 'Skip to main content',
    searchEmpty: 'No site matches that search.',
    searchNoResults: 'No results for “{q}”',
    searchPopular: 'Popular categories',
    searchSubmitHint: 'Not found? Submit it for scanning.',
    themeToggle: 'Toggle theme',
    brandHomeLabel: 'AFR.IM home',
    mainNavLabel: 'Main navigation',
    menuLabel: 'Menu',
    footerBadgeLabel: 'AFR.IM AFR rating',
    footerNavLabel: 'Footer navigation',
    footerPledge: 'Scores cannot be bought: payments never affect ratings.',
    footerRights: '© 2026 AFR.IM · All rights reserved.',

    // P1 home
    heroSlogan: 'See how friendly each website is to AI.',
    heroSub: 'AFR rates open web signals anyone can reproduce — facts and evidence, not opinions.',
    distributionTitle: 'AI openness distribution',
    leaderboardTitle: 'Top rated',
    latestTitle: 'Recently added',
    viewAll: 'View all',
    categoriesTitle: 'Browse by category',
    siteCount: '{n} sites',
    filteredCount: '{n} of {m} sites',
    avgScore: 'avg score',
    searchTitle: 'Search',
    sortBy: 'Sort by',
    visit: 'Visit',
    submitFlow: 'How it works',
    submitInvalid: 'Please enter a valid domain, e.g. example.com',
    submitConfirm:
      '{domain} is ready for the scan queue. The scanner will publish its AFR report once the queue runs.',
    submitAfterTitle: 'What happens next',
    submitAfterBody:
      'Your domain is queued, scanned against public signals only, then scored 0–100 and published with its full evidence chain. Nothing is hidden behind a login and scores cannot be bought.',
    submitPoliteNote:
      'Scanning is polite and transparent: the bot identifies itself and honors your robots.txt.',
    emptyCategory: 'No sites in this category yet.',
    pendingBadge: 'Pending',
    pendingNotice:
      'Not ratable — neither the homepage nor robots.txt could be read, so no evidence exists to score. Excluded from rankings until a rescan succeeds.',

    // P1 home — "How we rate" explainer (short labels; body paragraphs stay page content)
    explainerTitle: 'How we rate',
    explainerScoreTitle: 'What the score measures',
    explainerFriendlyTitle: 'What makes a site AI-friendly',
    explore: 'Explore',
    docsLabel: 'API documentation',
    dataUpdated: 'Directory data last updated',

    // P1 home — "Platform numbers" block: every figure ships with a one-line
    // plain-language口径 note, and traffic lives in its own card (red line:
    // traffic never sits next to a score, so it cannot read as a ranking input)
    platformTitle: 'Platform numbers',
    platformDirTitle: 'Directory data',
    platformTrafficTitle: 'Traffic',
    pfEvidence: 'Evidence-chain entries',
    pfEvidenceNote: 'Stored checks with their raw source — the proof behind every score.',
    pfScans: 'Scans run',
    pfScansNote: 'Automated passes over public signals since launch.',
    pfListed: 'Sites listed',
    pfListedNote: 'Domains in the directory, rated or still waiting to be rated.',
    pfRated: 'Sites rated',
    pfRatedNote: 'Sites with a score and a grade — the ones you can compare.',
    pfBadges: 'Badges embedded (7 days)',
    pfBadgesNote: 'Sites showing their AFR badge on their own pages.',
    pfVisits: 'Visits',
    pfVisitsNote: 'Detail pages plus home, category and search — one count per browser, per page, per day.',
    pfTrafficNote: 'Traffic measures this site only. It never enters a score or a ranking.',
    totalViews: 'visits',
    statsAsOf: 'stats as of',

    // P2 category/listing page
    sortScore: 'Score',
    sortRank: 'Rank',
    sortNew: 'Newest',
    sortRelevance: 'Relevance',
    sortAZ: 'Domain A–Z',
    filterGrade: 'Grade',
    filterLang: 'Language',
    filterTag: 'Tag',
    filterCategory: 'Category',
    clearFilters: 'Clear filters',
    loading: 'Loading…',
    loadMore: 'Load more',
    // incremental list pagination (category + search "Show more")
    loadMoreDone: 'All {n} shown',
    loadMoreProgress: 'Showing {n} of {t}',
    loadMoreError: "Couldn't load more — check your connection and try again.",
    // Search page — "not collected yet" scan flow
    scanHeading: 'Not collected yet',
    scanDesc:
      'We have not scanned this site yet. Start a scan now — the report usually lands in about 3 minutes and appears right here.',
    scanBtn: 'Scan it now (~3 min)',
    scanBusy: 'Starting the scan…',
    scanQueued: 'Queued — about {eta} left. We check for the report every 10 seconds.',
    scanPolling: 'Scanning… about {eta} left.',
    scanStill: 'Still scanning — we keep checking every 10 seconds.',
    scanTimeout:
      'The report has not landed yet — the scan may still be running. Try again in a few minutes.',
    scanRate: 'Too many requests — retry in {eta}.',
    scanError: 'Could not start the scan — please try again.',
    scanNet: 'Connection problem — the request never reached the server.',
    scanResultOpen: 'Open full report',

    // Shared card/detail vocabulary
    score: 'Score',
    grade: 'Grade',
    strategy: 'Strategy',
    evidence: 'Evidence',
    sponsored: 'Sponsored',
    notFound: 'Site not found.',
    notFoundCta: 'Submit it for scanning',
    // 404 fallback page (SSR — src/pages/404.astro)
    pageNotFound: 'Page not found',
    pageNotFoundDesc:
      'The page you are looking for does not exist, has been moved, or the address is wrong. Try a search, or head back to the home page.',
    nfLinksLabel: 'Quick links',

    // P3 detail page
    reportTitle: 'AFR report',
    evidenceTitle: 'Evidence chain',
    statementTitle: "Owner's statement",
    // detail page — explainability (method links, status legend, mobile tabs)
    siteTools: 'Site tools',
    crumbSite: 'site',
    sectionsLabel: 'Report sections',
    statusLegend: 'Status legend',
    dotPass: 'Pass',
    dotPartial: 'Partial',
    dotFail: 'Fail',
    dotUnknown: 'Unknown',
    layersLinkTitle: 'How each layer is scored — see Method',
    gradesLinkTitle: 'What the grades mean — see Method',
    statementEmpty: 'The owner has not left a statement yet.',
    verifiedOwner: 'Verified owner',
    scanTime: 'Scanned',
    addedOn: 'Added',
    historyTitle: 'Score history',
    rescan: 'Re-scan',
    rescanQueued: 'Re-scan queued — check back later.',
    // detail page — real re-scan flow (POST /api/v1/rescan + polling)
    rescanQueuedEta: 'queued · ~{n} min',
    rescanPolling: 'watching for the new report…',
    rescanUpdated: 'updated ✓ — refreshing…',
    rescanTimeout: 'still queued — refresh this page in a few minutes',
    rescanThrottle:
      'One re-scan per 30 minutes — it protects the free scanning budget. Next re-scan in {t}.',
    rescanUnknown: 'This site is not in the directory yet.',
    rescanError: 'Could not reach the server — try again.',
    rescanQuota: 'Daily scan write quota exhausted — restores at 00:00 UTC.',
    badgeEmbed: 'Embed badge',
    badgeTitle: 'Get your badge',
    copyHtml: 'Copy HTML embed',
    copyMarkdown: 'Copy Markdown',
    copy: 'Copy',
    copied: 'Copied',
    statusPending: 'Pending scan',
    statusDeclined: 'Scan declined',
    // detail page — views counter, owner verification, claim form, evidence microcopy
    viewsLabel: 'Views',
    verifyTitle: 'Are you the owner?',
    verifyDesc:
      'Verify that you control this domain to publish a statement and manage this report.',
    verifyCta: 'Verify this site',
    verifyBusy: 'Starting…',
    verifyMethods: 'Verification method',
    verifyFileTab: 'File (recommended)',
    verifyMetaTab: 'Meta',
    verifyDnsTab: 'DNS',
    verifyFileUrl: 'File URL',
    verifyFileContent: 'File content',
    verifyMetaTag: 'Meta tag',
    verifyDnsName: 'Record name',
    verifyDnsValue: 'Record value',
    verifyDnsType: 'Record type',
    verifyPlace: 'Place this on your site, then run the check.',
    verifyRunCheck: 'Run check',
    verifyChecking: 'Checking…',
    verifyOk: 'Verified ✓',
    verifyOkNote: 'You can now publish a statement below.',
    verifyFailTitle: 'Not verified yet',
    verifyRetryNote: 'Fix what failed, then run the check again.',
    verifyRate: 'Too many attempts — try again in {t}.',
    verifyError: 'Could not reach the server — try again.',
    verifyMethodFile: 'File',
    verifyMethodMeta: 'Meta',
    verifyMethodDns: 'DNS',
    claimFormTitle: 'Publish a statement',
    claimLabel: 'Your statement',
    claimPlaceholder: 'Answer your score in up to 200 characters (600 with Pro)…',
    claimSubmit: 'Submit statement',
    claimBusy: 'Submitting…',
    claimDone: 'Submitted — it will be published after a quick review.',
    claimNotVerified: 'Verify your site first, then publish your statement.',
    claimInvalid: 'Please write a statement.',
    claimError: 'Could not submit — try again.',
    claimHint: 'Verified owners can publish up to 200 characters here — 600 with Pro.',
    evidencePrinciple: 'No evidence, no points: every awarded point above links to its raw source.',
    checksLabel: 'checks',
    evidenceNone: 'No evidence recorded for this row.',
    sourceLabel: 'source',
    checkIdLabel: 'check id',
    historyEmpty: 'No scans yet.',
    historyFirstScan: 'First scan',
    historyBuildsNote: 'History builds after each rescan.',
    outOf100: 'out of 100',

    // P4 submit page
    submitTitle: 'Submit a site',
    submitStep1: 'Enter a registered domain — it joins the scan queue',
    submitStep2: 'The scanner collects public signals',
    submitStep3: 'The AFR score and report go live',
    submitDomainLabel: 'Domain',
    submitCta: 'Submit domain',
    submitDisclaimer:
      'Registered domains only; 5 submissions per IP per day. Listed domains open their detail page.',
    // submit page — real POST /api/v1/submissions flow
    submitNoteLabel: 'Note (optional)',
    submitNotePlaceholder: 'Anything the scanner should know?',
    submitBusy: 'Submitting…',
    submitQueued: 'Queued: {domain} — scanning starts immediately, searchable in about {eta}.',
    submitQueuedDeferred:
      '{domain} is queued, but auto-dispatch is unavailable right now — the next daily scan (02:00 UTC) will collect it.',
    submitExists: '{domain} is already listed — open its detail page.',
    submitSubdomain:
      'Only registered domains are accepted (example.com) — subdomains like blog.example.com are not.',
    submitRateLimited: 'Submission limit reached from this network — try again later.',
    submitError: 'Could not reach the server — please try again.',
    submitWriteLimit:
      'The submission database is out of daily write capacity — it resets at 00:00 UTC (08:00 Beijing). Please try again after that.',
    submitStandardsTitle: 'Inclusion standards',
    submitStandardRegistered:
      'Registered domains only — example.com qualifies; subdomains like blog.example.com are rejected.',
    submitStandardReachable:
      'Publicly reachable — the scanner must read your homepage or robots.txt; otherwise the site is listed as Pending (not ranked) until a rescan succeeds.',
    submitStandardAutomatic:
      'Fully automatic — submission triggers the scan immediately: only public signals are collected, there is no manual review and no upfront verification, and scores cannot be bought.',
    submitStandardVerify:
      'Verification (file / DNS / meta) is an optional step after listing — it claims the site and unlocks the Verified badge.',
    submitTimelineTitle: 'How long does inclusion take?',
    submitTimelineBody:
      'Submitting dispatches the scan queue right away: about 3 minutes to scan, then about 5 minutes to rebuild and publish — typically searchable within 10 minutes. If auto-dispatch is unavailable, the next daily scan (02:00 UTC) picks it up. Each IP may submit 5 registered domains per day.',

    // human check (Cloudflare Turnstile) — submit form + search-scan form
    turnstileLabel: 'Human verification',
    turnstileHint: 'A quick check that you are human — required before submitting.',
    turnstileRequired: 'Please complete the human verification, then try again.',
    turnstileFailed: 'Human verification failed — please try again.',
    turnstileUnavailable: 'The human check could not be loaded — check your connection and try again.',
    turnstileVerifying: 'Verifying…',
    turnstileRetry: 'Retry',

    // owner mailbox self-service (site detail page) — score-change notices
    ownerMailTitle: 'Owner notifications',
    ownerMailDesc:
      'Register the mailbox that should receive score-change notices for this site. The address is stored encrypted and never shown in full.',
    ownerMailEmailLabel: 'Your email address',
    ownerMailStart: 'Start verification',
    ownerMailBusy: 'Starting…',
    ownerMailPublishTitle: 'Publish the challenge on your domain',
    ownerMailPublishDesc:
      'One method is enough — AFR reads the challenge from your domain itself.',
    ownerMailChallengeLabel: 'Challenge',
    ownerMailExpires: 'The challenge is valid for 24 hours.',
    ownerMailDnsType: 'Record type',
    ownerMailDnsName: 'Record name',
    ownerMailDnsValue: 'Record value',
    ownerMailFileUrl: 'File URL',
    ownerMailFileContent: 'File content',
    ownerMailMetaName: 'Meta tag name',
    ownerMailMetaContent: 'Meta tag content',
    ownerMailMetaTag: 'Meta tag',
    ownerMailCheck: 'I published it — check now',
    ownerMailChecking: 'Checking…',
    ownerMailChangeEmail: 'Use another email',
    // replacing the mailbox of a confirmed domain (POST /api/v1/owners/email/change)
    ownerMailChangeTitle: 'Change the mailbox',
    ownerMailChangeDesc:
      'Your current address and management token stay active until you confirm the new address. Your notification preference is kept.',
    ownerMailChangeLabel: 'New email address',
    ownerMailChangeSubmit: 'Change the mailbox',
    ownerMailChangeBusy: 'Changing…',
    ownerMailChangeDone:
      'Confirmation mail sent to the new address. Open the link and select Confirm email to save your new management token. The old token stops working after confirmation.',
    ownerMailErrSameEmail: 'This is already the registered mailbox.',
    ownerMailChecklistTitle: 'What AFR saw on your domain',
    ownerMailSentTitle: 'Confirmation mail sent',
    ownerMailSentBody:
      'Open the link in the mail and select Confirm email. The page saves your management token in the browser where you confirm.',
    ownerMailErrDelivery: 'The confirmation email could not be sent. Try again later.',
    ownerMailTokenLabel: 'Management token',
    ownerMailTokenHelp:
      'The management token is shown only once. Save it securely, then paste it here to manage the mailbox on this or another device.',
    ownerMailTokenUse: 'Use this token',
    ownerMailTokenSaved: 'Management token saved in this browser.',
    ownerMailTokenInvalid: 'This management token is not valid — confirm the mailbox again.',
    ownerMailVerifiedTitle: 'Notifications are on',
    ownerMailMaskedLabel: 'Registered mailbox',
    ownerMailNotifyLabel: 'Email me when the AFR score changes',
    ownerMailNotifySaved: 'Notification preference saved.',
    ownerMailSignOut: 'Sign out / register again',
    ownerMailSignedOut: 'Signed out — the token was removed from this browser.',
    ownerMailRestoreTitle: 'I saved my management token',
    ownerMailRate: 'Too many attempts — try again in {t}.',
    ownerMailError: 'Could not reach the server — try again.',
    ownerMailErrInvalidEmail: 'Please enter a valid email address.',
    ownerMailErrInvalidDomain: 'This domain cannot be registered.',
    ownerMailErrInvalidChallenge: 'This challenge is missing or malformed.',
    ownerMailErrChallengeNotFound: 'Unknown or already used challenge — start a new one.',
    ownerMailErrChallengeMismatch: 'This challenge belongs to another address — start a new one.',
    ownerMailErrDomainControl:
      'AFR does not see the challenge on your domain yet — publish it and try again.',
    ownerMailErrUnknownDomain: 'This domain is not listed in AFR yet.',
    ownerMailErrMailboxVerified: 'This domain already has a confirmed mailbox.',
    ownerMailErrRateLimited: 'Too many attempts — try again later.',
    ownerMailErrUnauthorized: 'The management token is not valid — confirm the mailbox again.',
    ownerMailErrTurnstile: 'Human verification failed — please try again.',
    ownerMailErrTurnstileRequired: 'Please complete the human verification, then try again.',
    ownerMailErrTurnstileUnavailable:
      'The human check could not be loaded — check your connection and try again.',
    ownerMailErrNotConfigured: 'The owner-mail feature is not configured on this deployment.',
    ownerMailLostToken: 'I lost my management token',
    ownerMailRecoverDesc:
      'Publish the challenge on your domain again and AFR emails a recovery link to the confirmed address. The old token stops working once you select Recover token on the page.',
    ownerMailRecoverStart: 'Start recovery',
    ownerMailRecoverSentTitle: 'Recovery mail sent',
    ownerMailRecoverSentBody:
      'Open the link in the mail and select Recover token. The page saves your new management token in the browser where you recover it.',
    ownerMailRecoverTokenLabel: 'Token from the recovery mail',
    ownerMailRecoverTokenUse: 'Redeem this token',
    ownerMailRecoverTokenSaved: 'The new management token is saved in this browser.',
    ownerMailErrRecoveryUnavailable:
      'This domain has no confirmed mailbox, or the address does not match the registered one.',
    ownerMailErrRecoveryToken:
      'This recovery token is invalid or already used — request a new one.',
    ownerMailDeleteTitle: 'Unregister the mailbox',
    ownerMailDeleteDesc:
      'Removes the registered mailbox and stops the score-change mails. The score history stays — it is AFR’s own record.',
    ownerMailDeleteConfirm: 'Delete the mailbox',
    ownerMailDeleteBusy: 'Deleting…',
    ownerMailDeleteDone:
      'The mailbox was deleted — this browser no longer holds a management token.',

    // Owner email links
    ownerEmailLinkConfirm: 'Confirm email',
    ownerEmailLinkRecover: 'Recover token',
    ownerEmailLinkConfirmHelp: 'Select Confirm email to verify the mailbox and save your management token in this browser.',
    ownerEmailLinkRecoverHelp: 'Select Recover token to replace your management token. The previous token stops working immediately.',
    ownerEmailLinkEnableScript: 'Enable JavaScript and reopen the original email link to continue.',
    ownerEmailLinkInvalid: 'This link is incomplete, expired, or already used. Open the original email link or request a new one from your owner panel.',
    ownerEmailLinkWorking: 'Checking your link…',
    ownerEmailLinkFailed: 'We could not complete your request. Try again.',
    ownerEmailLinkConfirmed: 'Email confirmed for',
    ownerEmailLinkRecovered: 'Management token recovered for',
    ownerEmailLinkStorageUnavailable: 'This browser could not save your management token. Copy it before leaving this page, then paste it in the owner panel.',
    ownerEmailLinkCopyManually: 'Token selected. Copy it using your device’s copy command.',
    ownerEmailLinkOpenPanel: 'Open owner panel',

    // owner data-API plan (OwnerApi.astro)
    ownerApiTitle: 'Data API',
    ownerApiDesc: 'The paid machine-API quota for this site: $29 for 30 days of 10,000 requests a day (300,000 a month) instead of the free 100 a day. It buys quota only — no Pro perk, never a score.',
    ownerApiLockedDesc: 'Confirm your owner mailbox above first — only a confirmed owner can buy the plan.',
    ownerApiManageCta: 'Manage owner mailbox',
    ownerApiLoading: 'Reading your plan status…',
    ownerApiInactiveDesc: 'No data-API plan is active for this site yet.',
    ownerApiActiveDesc: 'The data-API plan is active: your key runs on the paid budget until the term ends.',
    ownerApiActiveTitle: 'Plan active',
    ownerApiExpiresLabel: 'Valid until',
    ownerApiTermLabel: 'Term',
    ownerApiDays: '{n} days',
    ownerApiPriceTerm: '/ 30 days',
    ownerApiPriceAsset: 'USDC · Base chain',
    ownerApiPriceNote: 'One term, paid on-chain. There is no auto-renewal — the panel asks again before the next term. Free quota (100 requests a day) stays for sites that never buy.',
    ownerApiQuotaLabel: 'Budget',
    ownerApiQuotaDay: 'today',
    ownerApiQuotaMonth: 'this month',
    ownerApiQuotaUsed: '{used} / {limit} used',
    ownerApiQuotaUnknown: 'counters unreadable',
    ownerApiBuy: 'Buy the plan',
    ownerApiRenew: 'Renew the plan',
    ownerApiBuying: 'Creating the order…',
    ownerApiOrderTitle: 'Payment link',
    ownerApiOrderHint: 'Pay with the AIPAY wallet or an on-chain transfer on Base. The link is valid for 15 minutes.',
    ownerApiCheckoutLabel: 'Checkout link',
    ownerApiCancel: 'Cancel this order',
    ownerApiCancelling: 'Cancelling…',
    ownerApiCancelled: 'The order was cancelled.',
    ownerApiCancelFailed: 'This order is already paid — it cannot be cancelled.',
    ownerApiPolling: 'Waiting for the payment…',
    ownerApiPaid: 'The plan is active — the payment landed.',
    ownerApiTimeout: 'The payment window closed before the order was paid. Create a new order if you still want the plan.',
    ownerApiKeyCta: 'Issue your API key in the key section →',
    ownerApiRefresh: 'Refresh',
    ownerApiPledge: 'Payment never changes a score, a grade or a ranking position.',
    ownerApiErrUnauthorized: 'The management token is not valid — confirm your owner mailbox again.',
    ownerApiMsgLocked: 'Confirm your owner mailbox above — then the plan can be bought here.',
    ownerApiErrUnknownDomain: 'This domain is not listed in AFR yet.',
    ownerApiErrOrderPending: 'There is already an open plan order for this site — finish or cancel it first.',
    ownerApiErrNotConfigured: 'Payments are not configured on this deployment yet.',
    ownerApiErrUnavailable: 'The payment provider did not answer — try again in a moment.',
    ownerApiErrQuota: 'The quota is exhausted — try again later.',
    ownerApiErrNotFound: 'That order no longer exists.',
    ownerApiErrInvalidDomain: 'This domain is not valid.',
    ownerApiErrInvalidJson: 'The request was malformed.',
    ownerApiErrKeysUnavailable: 'API keys are not available on this deployment.',
    ownerApiError: 'Could not reach the server — try again.',

    // P5 method page
    methodTitle: 'The AFR standard',
    methodIntro: 'AFR scores every site 0–100 across three layers: reachability, legibility, actionability.',
    engineVersion: 'Engine version',
    recomputeTitle: 'Recompute any score yourself',
    neutralityStatement: 'Paying never changes a score.',
    methodRelease: 'Scoring release notes',
    methodLicense: 'AFR v1.0 published under CC BY 4.0.',

    // P6 badge page
    badgeAntiForgery: 'Official badges always load from AFR.IM — click one to verify it.',
    // detail/badge page — embed card note
    badgeEmbedNote:
      'Official badges are only served from AFR.IM — clicking one opens this site’s report.',

    // P7 about / bot / offline
    aboutTitle: 'About AFR',
    botTitle: 'Bot etiquette',
    offlineTitle: 'You are offline',
    offlineHint: 'Showing the last synced directory data.',
    // P7 offline card — sync details
    backToDirectory: 'Back to the directory',
    lastSync: 'Last sync',
    cachedSites: 'Cached sites',
    offlineBackWait:
      'The directory page is not cached on this device yet — reconnect and try again.',

    // PWA install prompt (InstallBanner.astro)
    installPrompt: 'Install AFR for faster browsing and offline access.',
    installCta: 'Install',
    installLater: 'Later',
    installDismiss: 'Dismiss the install prompt',

    // SW update toast (SwUpdateToast.astro)
    swUpdateToast: 'New version active — refresh to see it',
    swUpdateAction: 'Refresh',
    swUpdateDismiss: 'Dismiss the update notice',
  },

  // Engine check ids (packages/afr/src/l1.ts, l2.ts, l3.ts) — EN values = `name` in source
  checks: {
    'l1.robots.ai-policy': 'robots.txt AI crawler policy (14 UA families)',
    'l1.no-tech-wall': 'No technical wall for transparent AI UA',
    'l1.basic-availability': 'Basic availability',
    'l2.llms-family': 'llms.txt family',
    'l2.structured-data': 'Structured data (JSON-LD)',
    'l2.semantic-html': 'Semantic HTML',
    'l2.sitemap': 'Sitemap',
    'l2.content-signals': 'Content signals',
    'l3.public-api': 'Public API',
    'l3.agent-instructions': 'Agent instructions',
    'l3.mcp': 'MCP interface',
    'l3.site-ai-features': 'In-site AI features',
  },

  // Spec §3.1 three-layer model (weights 35 / 40 / 25)
  layers: {
    L1: 'Reachability',
    L2: 'Legibility',
    L3: 'Actionability',
  },

  // Spec §3.5 (lines 209-217)
  grades: {
    A: { label: 'AI-Open', slogan: 'Fully open' },
    B: { label: 'AI-Friendly', slogan: 'Friendly' },
    C: { label: 'AI-Neutral', slogan: 'Neutral' },
    D: { label: 'AI-Restricted', slogan: 'Restricted' },
    F: { label: 'AI-Closed', slogan: 'Closed' },
  },

  // Spec §3.2 A1 StrategyTag — shown alongside the grade, never used to shame.
  // `gloss` is a short native-language hint appended to the canonical English
  // label on non-English pages (empty in en → the label renders alone).
  strategies: {
    'AI-Open': {
      label: 'AI-Open',
      desc: 'Allows every AI crawler: search, hybrid, and training.',
      gloss: '',
    },
    'Middle-Path': {
      label: 'Middle-Path',
      desc: 'Allows search-type crawlers, blocks training crawlers.',
      gloss: '',
    },
    'Training-Open': {
      label: 'Training-Open',
      desc: 'Allows training crawlers while restricting search-type crawlers.',
      gloss: '',
    },
    'AI-Closed': {
      label: 'AI-Closed',
      desc: 'Blocks all AI crawlers site-wide.',
      gloss: '',
    },
    Unconfigured: {
      label: 'Unconfigured',
      desc: 'No AI-specific rules in robots.txt; protocol defaults apply.',
      gloss: '',
    },
  },

  // Spec §7.1 (lines 418-425) — 14 slugs
  categories: {
    'dev-tools': {
      name: 'Developer Tools',
      blurb: 'SDKs, CLIs, and platforms for builders.',
    },
    'ai-tools': {
      name: 'AI Applications & Assistants',
      blurb: 'Assistants, agents, and generative apps.',
    },
    news: {
      name: 'News & Media',
      blurb: 'Reporting and headlines from around the world.',
    },
    ecommerce: {
      name: 'E-commerce',
      blurb: 'Online stores and marketplaces.',
    },
    education: {
      name: 'Education',
      blurb: 'Courses, schools, and learning resources.',
    },
    finance: {
      name: 'Finance',
      blurb: 'Banking, markets, and financial data.',
    },
    social: {
      name: 'Social & Communities',
      blurb: 'Forums, networks, and communities.',
    },
    entertainment: {
      name: 'Entertainment',
      blurb: 'Streaming, games, and fun.',
    },
    health: {
      name: 'Health',
      blurb: 'Medical information and wellness services.',
    },
    travel: {
      name: 'Travel',
      blurb: 'Trips, bookings, and guides.',
    },
    government: {
      name: 'Government & Public',
      blurb: 'Public services and civic information.',
    },
    reference: {
      name: 'Reference & Knowledge',
      blurb: 'Encyclopedias, data, and lookup tools.',
    },
    docs: {
      name: 'Open Docs',
      blurb: 'Publicly accessible documentation and specs.',
    },
    other: {
      name: 'Other',
      blurb: 'Everything that fits nowhere else.',
    },
  },
};

const zhCN: Catalog = {
  ui: {
    // Global chrome / nav (Base.astro + P1-P7)
    siteName: 'AFR.IM — AI 友好度导航',
    tagline: '每个网站的客观 AI 友好度评级。',
    navHome: '首页',
    navCategories: '分类',
    navMethod: '方法',
    navSubmit: '提交',
    navBot: '爬虫礼仪',
    navAbout: '关于',
    navCharity: '公益',
    navPro: 'AFR Pro',
    searchPlaceholder: '搜索域名…',
    searchNavLabel: '站点搜索',
    skipToContent: '跳到主内容',
    searchEmpty: '没有匹配的站点。',
    searchNoResults: '没有找到『{q}』的结果',
    searchPopular: '热门分类',
    searchSubmitHint: '没找到？提交它进入扫描。',
    themeToggle: '切换主题',
    brandHomeLabel: 'AFR.IM 首页',
    mainNavLabel: '主导航',
    menuLabel: '菜单',
    footerBadgeLabel: 'AFR.IM AFR 评级',
    footerNavLabel: '页脚导航',
    footerPledge: '付费不能改分：评分永远不受付费影响。',
    footerRights: '© 2026 AFR.IM · 保留所有权利。',

    // P1 home
    heroSlogan: '看看每个网站，对 AI 有多友好。',
    heroSub: 'AFR 只测人人可复现的公开信号——讲证据，不讲观点。',
    distributionTitle: '全网 AI 开放度分布',
    leaderboardTitle: 'Top 榜单',
    latestTitle: '最新收录',
    viewAll: '查看全部',
    categoriesTitle: '按分类浏览',
    siteCount: '{n} 个站点',
    filteredCount: '筛选后 {n} / 共 {m} 个站点',
    avgScore: '平均分',
    searchTitle: '搜索',
    sortBy: '排序',
    visit: '访问',
    submitFlow: '流程说明',
    submitInvalid: '请输入有效域名，例如 example.com',
    submitConfirm: '{domain} 已准备好进入扫描队列。扫描队列运行后将发布它的 AFR 报告。',
    submitAfterTitle: '接下来会发生什么',
    submitAfterBody:
      '域名入队后，我们只采集公开信号进行扫描，随后给出 0–100 分并连同完整证据链一起发布。全程无需登录，付费不能改分。',
    submitPoliteNote: '扫描公开且克制：爬虫会表明身份，并遵守你的 robots.txt。',
    emptyCategory: '该分类还没有收录站点。',
    pendingBadge: '待评定',
    pendingNotice: '不可评——首页与 robots.txt 均无法读取，没有可计分的证据链，暂不参与排行，待重扫成功后自动更新。',

    // P1 home — "How we rate" explainer (short labels; body paragraphs stay page content)
    explainerTitle: '我们如何评级',
    explainerScoreTitle: '分数测什么',
    explainerFriendlyTitle: '什么让一个网站 AI 友好',
    explore: '继续了解',
    docsLabel: 'API 文档',
    dataUpdated: '目录数据最后更新于',

    // P1 home — 「平台数据」区块：每个数字都配一句大白话口径，流量单独成卡
    // （红线：流量不与分数并列，避免被读成排名输入）
    platformTitle: '平台数据',
    platformDirTitle: '目录数据',
    platformTrafficTitle: '流量数据',
    pfEvidence: '证据链条目',
    pfEvidenceNote: '每条检查都带原始来源——分数背后的证据。',
    pfScans: '累计扫描',
    pfScansNote: '上线以来对公开信号的自动扫描次数。',
    pfListed: '收录站点',
    pfListedNote: '目录中的域名，含已评级与待评级。',
    pfRated: '已评级站点',
    pfRatedNote: '已有分数与等级、可直接对比的站点。',
    pfBadges: '徽章嵌入（7 日）',
    pfBadgesNote: '在自己页面上展示 AFR 徽章的站点。',
    pfVisits: '访问量',
    pfVisitsNote: '详情页加首页、分类与搜索——每个浏览器对每个页面每天计一次。',
    pfTrafficNote: '流量只统计本站，不参与任何评分或排名。',
    totalViews: '访问量',
    statsAsOf: '统计截至',

    // P2 category/listing page
    sortScore: '分数',
    sortRank: '排名',
    sortNew: '最新',
    sortRelevance: '相关性',
    sortAZ: '域名 A–Z',
    filterGrade: '等级',
    filterLang: '语言',
    filterTag: '标签',
    filterCategory: '分类',
    clearFilters: '清除筛选',
    loading: '加载中…',
    loadMore: '加载更多',
    // incremental list pagination (category + search "Show more")
    loadMoreDone: '已显示全部 {n} 个',
    loadMoreProgress: '已显示 {n} / {t}',
    loadMoreError: '无法加载更多——请检查网络后重试。',
    // Search page — "not collected yet" scan flow
    scanHeading: '尚未收录',
    scanDesc: '我们还没有扫描过这个站点。现在开始扫描——报告通常约 3 分钟后生成，并直接显示在这里。',
    scanBtn: '立即扫描（约 3 分钟）',
    scanBusy: '正在启动扫描…',
    scanQueued: '已入队——预计还需 {eta}。我们每 10 秒查询一次报告。',
    scanPolling: '扫描中……预计还需 {eta}。',
    scanStill: '仍在扫描——我们每 10 秒继续查询一次。',
    scanTimeout: '报告尚未生成——扫描可能仍在进行。请几分钟后再试。',
    scanRate: '请求过于频繁——请在 {eta} 后重试。',
    scanError: '无法启动扫描——请重试。',
    scanNet: '网络异常——请求未能送达服务器。',
    scanResultOpen: '查看完整报告',

    // Shared card/detail vocabulary
    score: '分数',
    grade: '等级',
    strategy: '策略',
    evidence: '证据',
    sponsored: '赞助',
    notFound: '未找到该站点。',
    notFoundCta: '提交扫描',
    // 404 兜底页（SSR — src/pages/404.astro）
    pageNotFound: '页面不存在',
    pageNotFoundDesc:
      '你访问的页面不存在、已被移动，或地址有误。可以搜索一下，或返回首页。',
    nfLinksLabel: '快捷入口',

    // P3 detail page
    reportTitle: 'AFR 检测报告',
    evidenceTitle: '证据链',
    statementTitle: '站方声明',
    // detail page — explainability (method links, status legend, mobile tabs)
    siteTools: '站点工具',
    crumbSite: '站点',
    sectionsLabel: '报告分区',
    statusLegend: '状态图例',
    dotPass: '通过',
    dotPartial: '部分',
    dotFail: '未通过',
    dotUnknown: '未知',
    layersLinkTitle: '各层如何计分——见方法页',
    gradesLinkTitle: '等级含义——见方法页',
    statementEmpty: '站方还没有留下声明。',
    verifiedOwner: '已验证站方',
    scanTime: '扫描时间',
    addedOn: '收录时间',
    historyTitle: '评分历史',
    rescan: '重新检测',
    rescanQueued: '重扫已排队——请稍后查看。',
    // detail page — real re-scan flow (POST /api/v1/rescan + polling)
    rescanQueuedEta: '已入队 · 约 {n} 分钟',
    rescanPolling: '正在等待新报告……',
    rescanUpdated: '已更新 ✓ ——正在刷新……',
    rescanTimeout: '仍在队列——请几分钟后刷新本页',
    rescanThrottle: '每 30 分钟可重扫一次——保护免费扫描额度。{t} 后可再次重扫。',
    rescanUnknown: '该站点尚未收录。',
    rescanError: '无法连接服务器——请重试。',
    rescanQuota: '今日扫描写入额度已用尽——UTC 00:00 恢复。',
    badgeEmbed: '嵌入徽章',
    badgeTitle: '获取徽章',
    copyHtml: '复制 HTML 嵌入',
    copyMarkdown: '复制 Markdown',
    copy: '复制',
    copied: '已复制',
    statusPending: '待扫描',
    statusDeclined: '婉拒扫描',
    // detail page — views counter, owner verification, claim form, evidence microcopy
    viewsLabel: '浏览',
    verifyTitle: '你是站方吗？',
    verifyDesc: '验证你对该域名的控制权，即可发布声明并管理本报告。',
    verifyCta: '验证此站点',
    verifyBusy: '正在发起验证……',
    verifyMethods: '验证方式',
    verifyFileTab: '文件（推荐）',
    verifyMetaTab: 'Meta 标签',
    verifyDnsTab: 'DNS 记录',
    verifyFileUrl: '文件地址',
    verifyFileContent: '文件内容',
    verifyMetaTag: 'Meta 标签',
    verifyDnsName: '记录名',
    verifyDnsValue: '记录值',
    verifyDnsType: '记录类型',
    verifyPlace: '将它放到你的站点上，然后运行检查。',
    verifyRunCheck: '运行检查',
    verifyChecking: '检查中……',
    verifyOk: '已验证 ✓',
    verifyOkNote: '现在可以在下方发布声明。',
    verifyFailTitle: '尚未通过验证',
    verifyRetryNote: '修正未通过的项后可再次运行检查。',
    verifyRate: '尝试过于频繁——请在 {t} 后重试。',
    verifyError: '无法连接服务器——请重试。',
    verifyMethodFile: '文件',
    verifyMethodMeta: 'Meta',
    verifyMethodDns: 'DNS',
    claimFormTitle: '发布声明',
    claimLabel: '你的声明',
    claimPlaceholder: '用 200 字以内回应你的评分（Pro 600 字）……',
    claimSubmit: '提交声明',
    claimBusy: '提交中……',
    claimDone: '已提交——经快速审核后发布。',
    claimNotVerified: '请先验证站点，再发布声明。',
    claimInvalid: '请填写声明。',
    claimError: '无法提交——请重试。',
    claimHint: '已验证站方可在此发布 200 字以内的声明（Pro 600 字）。',
    evidencePrinciple: '无证据不给分：上方每个得分点都可展开查看原始证据。',
    checksLabel: '项检查',
    evidenceNone: '本行暂无证据记录。',
    sourceLabel: '来源',
    checkIdLabel: '检查项 id',
    historyEmpty: '暂无扫描记录。',
    historyFirstScan: '首次扫描',
    historyBuildsNote: '每次重新扫描后历史会继续累积。',
    outOf100: '满分 100',

    // P4 submit page
    submitTitle: '提交站点',
    submitStep1: '输入注册域名——进入扫描队列',
    submitStep2: '扫描器收集公开信号',
    submitStep3: 'AFR 评分与报告上线',
    submitDomainLabel: '域名',
    submitCta: '提交域名',
    submitDisclaimer: '只接受注册域名；每 IP 每日 5 次。已收录域名将直接打开详情页。',
    // submit page — real POST /api/v1/submissions flow
    submitNoteLabel: '备注（可选）',
    submitNotePlaceholder: '有什么需要扫描器了解的信息？',
    submitBusy: '提交中…',
    submitQueued: '已入队：{domain}——扫描立即开始，约 {eta} 后可搜索。',
    submitQueuedDeferred: '{domain} 已入队，但自动触发暂不可用——将由次日 02:00 UTC 的每日扫描收录。',
    submitExists: '{domain} 已收录——打开详情页。',
    submitSubdomain: '只接受注册域名（example.com）——blog.example.com 这类子域名不接受。',
    submitRateLimited: '该网络的提交次数已达上限——请稍后再试。',
    submitError: '无法连接服务器——请重试。',
    submitWriteLimit: '提交数据库今日写入额度已用尽——00:00 UTC（北京时间 08:00）重置，请到时再提交。',
    submitStandardsTitle: '收录标准',
    submitStandardRegistered: '只接受注册域名——example.com 可以，blog.example.com 这类子域名拒绝。',
    submitStandardReachable:
      '可公开访问——扫描器需能读取首页或 robots.txt；否则先以 Pending 收录（不进排行），修复后重扫自动更新。',
    submitStandardAutomatic:
      '全自动——提交即触发扫描，只采集公开信号：无人工审核、无需事先验证、付费不能改分。',
    submitStandardVerify: '验证（文件 / DNS / 元数据三法）是收录后的可选步骤——用于认领站点与解锁 Verified 徽章。',
    submitTimelineTitle: '多久收录？',
    submitTimelineBody:
      '提交后立即触发扫描队列：扫描约 3 分钟，随后重建发布约 5 分钟——通常 10 分钟内即可搜索到。若自动触发暂不可用，最迟由次日 02:00 UTC 的每日扫描收录。每个 IP 每日限提交 5 个注册域名。',

    // human check (Cloudflare Turnstile) — submit form + search-scan form
    turnstileLabel: '人机验证',
    turnstileHint: '快速确认你是真人——提交前需要完成。',
    turnstileRequired: '请先完成人机验证，然后重试。',
    turnstileFailed: '人机验证失败——请重试。',
    turnstileUnavailable: '人机验证组件加载失败——请检查网络后重试。',
    turnstileVerifying: '验证中……',
    turnstileRetry: '重试',

    // owner mailbox self-service (site detail page) — score-change notices
    ownerMailTitle: '站主通知',
    ownerMailDesc: '登记接收本站评分变化通知的邮箱。地址加密存储，且永不完整显示。',
    ownerMailEmailLabel: '你的邮箱地址',
    ownerMailStart: '开始验证',
    ownerMailBusy: '正在开始…',
    ownerMailPublishTitle: '在你的域名上发布挑战码',
    ownerMailPublishDesc: '三种方式任选其一即可——AFR 会亲自到你的域名上读取挑战码。',
    ownerMailChallengeLabel: '挑战码',
    ownerMailExpires: '挑战码 24 小时内有效。',
    ownerMailDnsType: '记录类型',
    ownerMailDnsName: '记录名称',
    ownerMailDnsValue: '记录值',
    ownerMailFileUrl: '文件地址',
    ownerMailFileContent: '文件内容',
    ownerMailMetaName: 'Meta 标签名',
    ownerMailMetaContent: 'Meta 标签内容',
    ownerMailMetaTag: 'Meta 标签',
    ownerMailCheck: '我已发布，立即检查',
    ownerMailChecking: '正在检查…',
    ownerMailChangeEmail: '换个邮箱',
    // 更换已确认域名的邮箱（POST /api/v1/owners/email/change）
    ownerMailChangeTitle: '更换邮箱',
    ownerMailChangeDesc: '确认新地址前，当前邮箱和管理令牌仍然有效。通知偏好会保留。',
    ownerMailChangeLabel: '新的邮箱地址',
    ownerMailChangeSubmit: '确认更换',
    ownerMailChangeBusy: '正在更换…',
    ownerMailChangeDone: '确认信已发往新邮箱。打开链接并点击「确认邮箱」即可保存新的管理令牌，旧令牌随即失效。',
    ownerMailErrSameEmail: '这已经是当前登记的邮箱。',
    ownerMailChecklistTitle: 'AFR 在你的域名上看到的情况',
    ownerMailSentTitle: '确认信已寄出',
    ownerMailSentBody: '打开邮件中的链接并点击「确认邮箱」。管理令牌会保存在你完成确认的浏览器中。',
    ownerMailErrDelivery: '确认信未能发送，请稍后重试。',
    ownerMailTokenLabel: '管理令牌',
    ownerMailTokenHelp:
      '管理令牌只显示一次、只存在本机浏览器；换浏览器或清缓存即失效。可在此粘贴，在别的设备上恢复邮箱管理。',
    ownerMailTokenUse: '使用该令牌',
    ownerMailTokenSaved: '管理令牌已保存在本机浏览器。',
    ownerMailTokenInvalid: '该管理令牌无效——请重新确认邮箱。',
    ownerMailVerifiedTitle: '通知已开启',
    ownerMailMaskedLabel: '已登记邮箱',
    ownerMailNotifyLabel: 'AFR 分数变化时给我发邮件',
    ownerMailNotifySaved: '通知偏好已保存。',
    ownerMailSignOut: '退出 / 重新登记',
    ownerMailSignedOut: '已退出——令牌已从本机浏览器移除。',
    ownerMailRestoreTitle: '我保存的管理令牌',
    ownerMailRate: '尝试次数过多——请在 {t} 后重试。',
    ownerMailError: '无法连接服务器——请重试。',
    ownerMailErrInvalidEmail: '请输入有效的邮箱地址。',
    ownerMailErrInvalidDomain: '该域名无法登记。',
    ownerMailErrInvalidChallenge: '挑战码缺失或格式错误。',
    ownerMailErrChallengeNotFound: '挑战码未知或已被使用——请重新开始。',
    ownerMailErrChallengeMismatch: '该挑战码属于另一个邮箱——请重新开始。',
    ownerMailErrDomainControl: 'AFR 还没在你的域名上看到挑战码——发布后再试。',
    ownerMailErrUnknownDomain: '该域名尚未被 AFR 收录。',
    ownerMailErrMailboxVerified: '该域名已有确认过的邮箱。',
    ownerMailErrRateLimited: '尝试次数过多——请稍后再试。',
    ownerMailErrUnauthorized: '管理令牌无效——请重新确认邮箱。',
    ownerMailErrTurnstile: '人机验证失败——请重试。',
    ownerMailErrTurnstileRequired: '请先完成人机验证，然后重试。',
    ownerMailErrTurnstileUnavailable: '人机验证组件加载失败——请检查网络后重试。',
    ownerMailErrNotConfigured: '当前部署未配置站主邮箱功能。',
    ownerMailLostToken: '我弄丢了管理令牌',
    ownerMailRecoverDesc:
      '在你的域名上重新发布挑战码后，AFR 会把找回链接寄到已确认的邮箱。在链接页面点击「找回令牌」后，旧令牌立即失效。',
    ownerMailRecoverStart: '开始找回',
    ownerMailRecoverSentTitle: '找回信已寄出',
    ownerMailRecoverSentBody:
      '打开邮件中的链接并点击「找回令牌」。新管理令牌会保存在你完成找回的浏览器中。',
    ownerMailRecoverTokenLabel: '找回信里的令牌',
    ownerMailRecoverTokenUse: '兑换该令牌',
    ownerMailRecoverTokenSaved: '新的管理令牌已保存在本机浏览器。',
    ownerMailErrRecoveryUnavailable: '该域名没有已确认的邮箱，或你输入的邮箱与登记的不一致。',
    ownerMailErrRecoveryToken: '该找回令牌无效或已被使用——请重新申请。',
    ownerMailDeleteTitle: '注销本站邮箱',
    ownerMailDeleteDesc: '删除已登记的邮箱并停止评分变化通知。评分记录会保留——那是 AFR 自己的记录。',
    ownerMailDeleteConfirm: '确认注销邮箱',
    ownerMailDeleteBusy: '正在删除…',
    ownerMailDeleteDone: '邮箱已注销——本机浏览器不再持有管理令牌。',

    // 站主邮件链接
    ownerEmailLinkConfirm: '确认邮箱',
    ownerEmailLinkRecover: '找回令牌',
    ownerEmailLinkConfirmHelp: '点击「确认邮箱」完成验证，并将管理令牌保存在当前浏览器。',
    ownerEmailLinkRecoverHelp: '点击「找回令牌」以更换管理令牌，旧令牌将立即失效。',
    ownerEmailLinkEnableScript: '请启用 JavaScript，然后重新打开邮件中的原始链接。',
    ownerEmailLinkInvalid: '此链接不完整、已过期或已使用。请打开邮件中的原始链接，或在站主面板申请新链接。',
    ownerEmailLinkWorking: '正在验证链接…',
    ownerEmailLinkFailed: '暂时无法完成请求，请重试。',
    ownerEmailLinkConfirmed: '已确认站主邮箱',
    ownerEmailLinkRecovered: '已找回管理令牌',
    ownerEmailLinkStorageUnavailable: '当前浏览器无法保存管理令牌。请在离开本页前复制令牌，再粘贴到站主面板。',
    ownerEmailLinkCopyManually: '已选中令牌，请用设备的复制功能复制。',
    ownerEmailLinkOpenPanel: '打开站主面板',

    // owner data-API plan (OwnerApi.astro)
    ownerApiTitle: '数据 API',
    ownerApiDesc: '本站的机器 API 付费配额：$29 / 30 天，每天 10,000 次、每月 300,000 次（免费档为每天 100 次）。它只买配额——不含任何 Pro 权益，更不影响评分。',
    ownerApiLockedDesc: '请先在上方确认站主邮箱——只有确认过的站主才能购买。',
    ownerApiManageCta: '管理站主邮箱',
    ownerApiLoading: '正在读取你的套餐状态…',
    ownerApiInactiveDesc: '本站还没有开通数据 API 套餐。',
    ownerApiActiveDesc: '数据 API 套餐已生效：在到期前，你的 key 使用付费配额。',
    ownerApiActiveTitle: '套餐已生效',
    ownerApiExpiresLabel: '有效期至',
    ownerApiTermLabel: '期限',
    ownerApiDays: '{n} 天',
    ownerApiPriceTerm: '/ 30 天',
    ownerApiPriceAsset: 'USDC · Base 链',
    ownerApiPriceNote: '一次买断，链上支付。没有自动续费——下一期之前面板会再问一次。不购买的站点始终保留免费配额（每天 100 次）。',
    ownerApiQuotaLabel: '配额',
    ownerApiQuotaDay: '今日',
    ownerApiQuotaMonth: '本月',
    ownerApiQuotaUsed: '已用 {used} / {limit}',
    ownerApiQuotaUnknown: '计数暂不可读',
    ownerApiBuy: '购买套餐',
    ownerApiRenew: '续期套餐',
    ownerApiBuying: '正在创建订单…',
    ownerApiOrderTitle: '付款链接',
    ownerApiOrderHint: '用 AIPAY 钱包或在 Base 链上转账支付。链接 15 分钟内有效。',
    ownerApiCheckoutLabel: '付款链接',
    ownerApiCancel: '取消这笔订单',
    ownerApiCancelling: '正在取消…',
    ownerApiCancelled: '订单已取消。',
    ownerApiCancelFailed: '该订单已付款，无法取消。',
    ownerApiPolling: '等待付款中…',
    ownerApiPaid: '套餐已生效——付款已到账。',
    ownerApiTimeout: '付款窗口已结束，订单仍未支付。如果仍要购买，请重新下单。',
    ownerApiKeyCta: '到密钥区块领取你的 API 密钥 →',
    ownerApiRefresh: '刷新',
    ownerApiPledge: '付费永远不改变评分、等级或排名位置。',
    ownerApiErrUnauthorized: '管理令牌无效——请重新确认站主邮箱。',
    ownerApiMsgLocked: '请先在上方确认站主邮箱——之后就能在这里购买套餐。',
    ownerApiErrUnknownDomain: '该域名尚未被 AFR 收录。',
    ownerApiErrOrderPending: '该站点已有一笔未完成的套餐订单——请先完成或取消它。',
    ownerApiErrNotConfigured: '当前部署尚未开通收款。',
    ownerApiErrUnavailable: '支付服务没有响应——请稍后重试。',
    ownerApiErrQuota: '配额已用尽——请稍后再试。',
    ownerApiErrNotFound: '该订单不存在。',
    ownerApiErrInvalidDomain: '该域名无效。',
    ownerApiErrInvalidJson: '请求格式有误。',
    ownerApiErrKeysUnavailable: '当前部署暂不可用 API 密钥。',
    ownerApiError: '无法连接服务器——请重试。',

    // P5 method page
    methodTitle: 'AFR 标准',
    methodIntro: 'AFR 按三层给每个网站 0–100 分：可达、可懂、可交互。',
    engineVersion: '引擎版本',
    recomputeTitle: '自己复算任何评分',
    neutralityStatement: '付费不能改分。',
    methodRelease: '评分规则发布说明',
    methodLicense: 'AFR v1.0 以 CC BY 4.0 发布。',

    // P6 badge page
    badgeAntiForgery: '官方徽章一律从 AFR.IM 引用——点击徽章即可验真。',
    // detail/badge page — embed card note
    badgeEmbedNote: '官方徽章只从 AFR.IM 提供——点击徽章即可回到本站报告页验真。',

    // P7 about / bot / offline
    aboutTitle: '关于 AFR',
    botTitle: '爬虫礼仪',
    offlineTitle: '当前离线',
    offlineHint: '显示上次同步的目录数据。',
    // P7 offline card — sync details
    backToDirectory: '返回目录',
    lastSync: '上次同步',
    cachedSites: '已缓存站点',
    offlineBackWait: '目录页尚未缓存到本设备——恢复网络后即可返回。',

    // PWA 安装引导（InstallBanner.astro）
    installPrompt: '安装 AFR，浏览更快，离线也能看。',
    installCta: '安装',
    installLater: '稍后再说',
    installDismiss: '关闭安装提示',

    // SW 更新提示（SwUpdateToast.astro）
    swUpdateToast: '新版本已生效，刷新查看最新内容',
    swUpdateAction: '刷新',
    swUpdateDismiss: '关闭更新提示',
  },

  // Engine check ids (packages/afr/src/l1.ts, l2.ts, l3.ts) — ZH = faithful translation,
  // UA names / file names / protocol terms stay in English
  checks: {
    'l1.robots.ai-policy': 'robots.txt AI 爬虫政策（14 个 UA 家族）',
    'l1.no-tech-wall': '透明 AI UA 无技术墙',
    'l1.basic-availability': '基础可用性',
    'l2.llms-family': 'llms.txt 家族',
    'l2.structured-data': '结构化数据（JSON-LD）',
    'l2.semantic-html': '语义化 HTML',
    'l2.sitemap': 'Sitemap 站地图',
    'l2.content-signals': '内容信号',
    'l3.public-api': '公开 API',
    'l3.agent-instructions': 'Agent 指令',
    'l3.mcp': 'MCP 接口',
    'l3.site-ai-features': '站内 AI 功能',
  },

  // Spec §3.1 three-layer model (权重 35 / 40 / 25)
  layers: {
    L1: '可达层',
    L2: '可懂层',
    L3: '可交互层',
  },

  // Spec §3.5 (lines 209-217)
  grades: {
    A: { label: 'AI-Open', slogan: '全开放' },
    B: { label: 'AI-Friendly', slogan: '友好' },
    C: { label: 'AI-Neutral', slogan: '中性' },
    D: { label: 'AI-Restricted', slogan: '受限' },
    F: { label: 'AI-Closed', slogan: '封闭' },
  },

  // Spec §3.2 A1 StrategyTag — the canonical English tag stays (spec §3.2);
  // the zh gloss keeps a Chinese page from showing a wall of English words.
  strategies: {
    'AI-Open': {
      label: 'AI-Open',
      desc: '允许全部 AI 爬虫：搜索型、混合型与训练型。',
      gloss: '全开放',
    },
    'Middle-Path': {
      label: 'Middle-Path',
      desc: '放行搜索型爬虫，拦截训练型爬虫。',
      gloss: '中间路线',
    },
    'Training-Open': {
      label: 'Training-Open',
      desc: '开放训练型爬虫，同时限制搜索型爬虫。',
      gloss: '训练开放',
    },
    'AI-Closed': {
      label: 'AI-Closed',
      desc: '全站封锁所有 AI 爬虫。',
      gloss: '全封锁',
    },
    Unconfigured: {
      label: 'Unconfigured',
      desc: 'robots.txt 无任何 AI 相关规则，按协议缺省语义处理。',
      gloss: '未配置',
    },
  },

  // Spec §7.1 (lines 418-425) — 14 slugs
  categories: {
    'dev-tools': {
      name: '开发者工具',
      blurb: '面向开发者的 SDK、CLI 与平台。',
    },
    'ai-tools': {
      name: 'AI 应用与助手',
      blurb: '助手、智能体与生成式应用。',
    },
    news: {
      name: '新闻媒体',
      blurb: '全球报道与新闻头条。',
    },
    ecommerce: {
      name: '电商购物',
      blurb: '在线商店与交易平台。',
    },
    education: {
      name: '教育学习',
      blurb: '课程、学校与学习资源。',
    },
    finance: {
      name: '金融财经',
      blurb: '银行、市场与金融数据。',
    },
    social: {
      name: '社交社区',
      blurb: '论坛、网络与社区。',
    },
    entertainment: {
      name: '娱乐',
      blurb: '流媒体、游戏与休闲娱乐。',
    },
    health: {
      name: '医疗健康',
      blurb: '医疗信息与健康服务。',
    },
    travel: {
      name: '旅行出行',
      blurb: '行程、预订与旅行指南。',
    },
    government: {
      name: '政府公共',
      blurb: '公共服务与政务信息。',
    },
    reference: {
      name: '参考知识',
      blurb: '百科、数据与查询工具。',
    },
    docs: {
      name: '开放文档',
      blurb: '公开可访问的文档与规范。',
    },
    other: {
      name: '其他',
      blurb: '不归属以上分类的内容。',
    },
  },
};

export const catalogs: Record<Locale, Catalog> = {
  en,
  'zh-CN': zhCN,
};

/** Resolve a catalog by locale string; anything unsupported falls back to en. */
export function getCatalog(locale?: string): Catalog {
  if (locale && Object.hasOwn(catalogs, locale)) return catalogs[locale as Locale]!;
  return catalogs.en;
}

/** Visual strategy-tag label: the canonical spec §3.2 English name, plus the
 *  locale's short gloss when one is set (zh pages) so a Chinese page never
 *  renders a wall of English tags. aria-labels keep the raw `label` — the
 *  gloss is a visual aid only. */
export function strategyDisplayLabel(catalog: Catalog, tag: string): string {
  const entry = catalog.strategies[tag];
  if (!entry) return tag;
  return entry.gloss ? `${entry.label} · ${entry.gloss}` : entry.label;
}
