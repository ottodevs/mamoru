# Component audit

Ticket otto/mamoru#544. Scope: the app (`apps/mamoru-app/src/web`) and the public landing (`ottodevs/mamoru-landing`, read-only here), as of `main` on 4 Dec 2026. Nothing in this change touches an existing component or stylesheet: it adds the kitchen sink route and this document.

- Kitchen sink: `/kitchen` exists on beta only (owner decision 7 Dec 2026): the production build ships no route and no chunk, and the production Worker answers 404 for the path and drops the session field whatever the flag scope. On beta, only for accounts the /ops flag `kitchen_sink` covers (default off, scopable to accounts; the session carries `kitchenSink`); off or signed out, it answers as an unknown page and its code is never fetched (lazy chunk). `/dev/kitchen` stays for the fixtures dev server. It renders the real components with fixture props through its own fixture API and query cache, so no account data appears, under the fixed note "Component catalogue · fixture data". Never a copy.
- Numbers below come from `bun scripts/design/type-census.ts [--colors] --landing <checkout>`. Re-run it after any follow-up to see the change. Sizes are normalised to px at 1rem = 16px.
- The landing's `src/pages/app/*` is a private UI mockup (`/ops/app`), not a public page; it is counted apart so it does not inflate the landing numbers.

## 1. Top 10 inconsistencies

1. **Nine button families, one hover.** App: `.act`, `.act.quiet`, `.cta`, `.sign-btn`, `.rep-go`, `.tr-btn`, `.ob-btn`, `.chipbtn`, text buttons (`.kit-band-save`, `.approve-later`), plus `.btn*` that nothing in the app renders. Heights run from about 24 px (`.chipbtn`) to 50 px; font sizes 11, 12, 13, 14 px mono caps and 15.2 px serif; radius 0 everywhere except the unused `.btn` (999 px). Only `.tr-btn` (ink sweeps up from below, 280 ms, icon nudges, presses 2 px), `.rep-go` and `.ob-btn.solid` (a colour change to emerald) have a hover. `.act`, `.cta`, `.sign-btn`, `.chipbtn` have none, so the same black rectangle reacts or not depending on which screen it is on.
2. **The ink-sweep exists once.** `.tr-btn` (Withdraw, Add capital, Example, deposit pointer: 5 uses) is the only button with the upward sweep. The landing has none: `.cta` / `.ob-btn` / `.submit` in `open.astro`, `LegalPage.astro`, `EmailBar.astro`, `deck.astro` swap ink for emerald, mostly instantly (`deck.astro` is the one that transitions, 160 to 300 ms), `deck .cta.ghost` fills ink, `EmailCapture .submit` is emerald with `brightness(1.05)`. Same brand, opposite hover grammar between mamoru.lol and app.mamoru.lol.
3. **Two different things are both called `.cta` and `.ob-btn`.** App `.cta` = 12 px mono caps; landing `.cta` = 15.2 px serif, sentence case. App `.ob-btn` is a byte-for-byte relative of the landing's (serif 15.2 px, ink to emerald) but with 0.8rem padding vs 0.7rem. The app's `Withdraw` and `Back` in `WithdrawReview` are serif sentence case while the neighbouring `.act` buttons are mono caps.
4. **65 distinct font sizes in the app, 14 in the landing's public pages.** In the 9 to 16 px band alone the app has 29 values (9, 9.5, 9.6, 9.92, 10, 10.24, 10.5, 10.56 ... 15.68, 16). Only five or six are intentional; the rest are rem fractions typed by hand (0.62, 0.64, 0.66, 0.68, 0.7, 0.72, 0.74 rem all exist).
5. **Text under 12 px is the norm for labels.** 14 distinct sizes below 12 px, 104 declarations in about 85 CSS rules: the phone tab bar is 10 px, `.kicker` 10.88 px, `ChainBadge` 10.56 px, `.chip` 10.56 px, history tags 9 to 11 px, Working capital kickers 9.5 to 11 px, `.hist-when` / `.hist-steps` 10.5 to 11 px, chart gridlines 10 px, `.tr-ax` 10.5 px. Several are uppercase with wide tracking, the hardest case to read. They stay the same size on a 390 px screen (almost none are scaled up for touch).
6. **Mono caps label: 47 rules, 22 sizes, 15 letter-spacings.** `.kicker`, `.wc-kicker`, `.sign-kicker`, `.tr-lbl`, `.sx-lab`, `.approve-h`, `.rep-lbl`, `.split-caption`, `.rate-label`, `.apr-label` are the same object (small mono uppercase label) written ten times with sizes from 0.64 rem to 0.85 rem and tracking from 0.04 em to 0.2 em.
7. **Four overlay patterns for "more detail".** `Modal` (`.xfer`, centred native dialog), `Sheet` (side sheet that becomes a bottom sheet on a phone), the `.tr-card` popover (absolutely placed beside the Total value; ReportCard, BreakdownCard) and `InfoPopover` (`.info-panel`). Different shadows (`0 14px 34px -18px`, `0 0.4rem 1.2rem`, `0 6px 18px`), different close controls (`.xfer-close`, `.tr-x`, none), different radius/border and different escape/outside-click behaviour. *Update (otto/mamoru#548): `InfoPopover`, the Stats amber note, the rate-sources `<details>` and the chart hover tips are now one `InfoTip` (`components/info-tip.tsx`).*
8. **Colour tokens exist, 29 hex literals ignore them.** The app has 103 hex literals (43 distinct); 29 repeat a token (`#9b2c2c` is written 8 times, the alert token exists). `#c9c1af` (16 uses, the hairline on every top-level surface) has no token. `price-divergence-notice.tsx` and other Tailwind class strings mix `#9b2c2c` inline. Chart categories (`CATS`) and token-mark brand colours live in TSX. The landing names tokens `--ink`, the app `--color-ink`; the landing has no `--color-muted` or alert token, so it writes `#9b2c2c` five times.
9. **Duplicated near-identical components across the two repos and inside the app.** `TokenMark` (app `token-mark.tsx` / landing `TokenMark.astro`), `SiteFooter`, the legal page frame, the brand lockup. Inside the app: three panel variants (`.panel`, `.panel-v2`, `.panel-static`), four segmented controls (`stats.tsx Seg`, `Toggle`, `.tr-tabs`, `.hist-chips`, `.pf-chart .rng`), three chart implementations (`charts.tsx`, `top-row.tsx ValueChart`, `motion.tsx Spark`), three "delta pills" (`.tr-pill`, `.pf-delta`, `.wc-share`).
10. **Motion differs by repo and by file.** App: 27 keyframes, 28 transitions with 15 different durations (120 ms to 600 ms) and 4 easings; reduced motion is handled globally (`styles.css`). Landing: 1 keyframe, 24 transitions with 16 durations (150 ms to 1.8 s), almost all plain `ease`, reduced motion in 7 separate blocks, no global switch. Focus ring is 2 px emerald in 20 app rules and 7 landing rules, but `.sign-btn` uses ink, the landing `x-link` uses 1 px ink.

## 2. Kitchen sink

Open `/kitchen` (flag `kitchen_sink` on) or run `cd apps/mamoru-app && VITE_FIXTURES=1 bunx vite` and open `/dev/kitchen`. Sections: colour tokens (live from `:root`) and off-token literals; typography roles and every declared size; spacing, radius, borders; motion; buttons and links (every family, default / quiet / disabled / busy; hover and press are live on the pointer); marks and small pieces (Brand, TokenMark at four sizes, AddressBlock, Copy, Qr, InfoTip, Modal, toasts); inputs; pills, chips, tags, badges; dialogs and drawers (Sheet, PositionSheet, ApprovalDialog and ApprovalBody in three states, MonadConsentDialog, WithdrawReview, FeedbackForm, ReportCard); bands and notices (SignBanner variants, KitBand, ExampleNotice, OtherChainNotice, StuckNote, DepositFirst, ActionPlan, LeaveMonadFlow, OneApprovalStart, ConnectWallet, HowItWorks); rows and panels (TopRow, Working, IdleNote, History, TransferRow, SplitTable, StatsBody); charts; navigation (TopNav, MainTabs, TabHead, EngineLine, LogOut, BottomBar, SiteFooter). A component that throws renders an error tile instead of taking the page down.

Not on the page, because they are not exported and cannot be reused without a refactor: in `routes/home.tsx` `PositionRow`, `RateSub`, `DownloadMark`, `WithdrawDialog`, `StopDialog`, `StartDialog`, `RenewDialog`, `MonadUpgradeDialog`, `StartRow`, `PlainStartRow`; in `routes/stats.tsx` `Num`, `Lab`, `SplitBar`, `Hero`, `StaleMark`, `Figures`, `Block`, `Seg`, `Toggle`, `AprBlock`. `home.tsx` is 2,118 lines. `RootLayout`'s fixture / beta / ops-view banners are inline in `routes/root.tsx`.

## 3. Per component

"Used in" is import sites outside tests. Findings are only what differs from the rules in section 7.

| Component | Used in | Findings |
|---|---|---|
| `ui.tsx` Brand, Qr, Copy, AddressBlock, BasescanLink, Modal, Waiting (InfoPopover moved to `info-tip.tsx` as `InfoTip`, #548) | home, stats, top-row, nav, leave-monad, add-money, activity-detail, approval-dialog, root | `Copy` is `.chipbtn` 10.88 px, no hover and a 24 px target. `Modal` title is `.title.heavy`, a different style from every `h2` outside dialogs. `BasescanLink` is 24 px. |
| `sign-banner.tsx` | home, one-approval, leave-monad | Its button `.sign-btn` is a 10th button size (48 px, 14 px) with an ink focus ring. Band has a hard 4 px offset shadow, notices elsewhere have none. |
| `top-row.tsx` TopRow, TopActions, BreakdownCard, ValueChart | home, tabs | Holds `.tr-btn` (the only sweep), the 46 px / 34 px / 18 px pill, 104 px figure. Own chart implementation, own tabs (`.tr-tabs`, 12 px), own card (`.tr-card`). Uses hex literals `#e6dfd0`, `#1d1c1a`, `#a9b8ae`, `#d2a9a5`. |
| `tabs.tsx` MainTabs, BottomBar, TabHead, TabSkeleton, EngineLine | home, stats, nav, index | Desktop tab 13 px caps 0.14 em, phone tab 10 px 0.08 em. Skeleton shimmer duplicated in `stats.css` (`sx-shimmer`) and `tabs.css` (`tab-shimmer`). |
| `nav.tsx` TopNav, LogOut | index, stats, support-signin, home, footer-pages, ops-view | `LogOut` is 13 px mono caps with an emerald hover, a pattern none of the buttons use. |
| `charts.tsx` AreaChart, DayChart, Donut | stats, home, report-dialog, top-row | Axis / grid text 10 to 11 px (SVG user units scale with the container). Palette hex in TSX. Third chart implementation beside `ValueChart` and `Spark`. |
| `motion.tsx` TweenUsd, TweenPct, Fig, MaskText, Chevron, Fold, LiveSync, PullToRefresh, Spark | top-row, home | `Fold` is the panel; `.panel`, `.panel-v2`, `.panel-static` override each other. Toggle text 11 px. |
| `toast.tsx` | nav, root, connect-wallet | One variant. Dark band, no radius; fine. Text 15.68 px (a value that exists once). |
| `token-mark.tsx` | asset-picker, home | Duplicated in the landing as `TokenMark.astro`; brand colours as hex literals. |
| `safe-ref.tsx` ChainBadge, SafeRef | transfer-row | Badge 10.56 px caps in Tailwind arbitrary values; `Copy` here is another copy button (`safeRefCopy`). |
| `activity-detail.tsx` Sheet, MoveDetail, OpDetail | home, position-sheet | Second overlay pattern; own close (`.xfer-close` reused), own slide keyframes (`sheet-side`, `sheet-up`). |
| `position-sheet.tsx` | home | Notes and venue 11 px. |
| `approval-dialog.tsx` | home, monad-consent, signature | `.cta` (12 px mono caps) next to `.approve-later` (text button, 14.4 px serif underline). Facts table `dt` 10.88 px caps. |
| `withdraw-review.tsx` | home | Serif sentence-case buttons beside mono caps elsewhere; "Back" is a text link. |
| `feedback-dialog.tsx` | footer-pages, site-footer | `.act` for choices, `.field` textarea; "Back" is a boxed chip button, "Send" is `.act`. |
| `report-dialog.tsx` | home, top-row | `.rep-go` (13 px, 0.2 em, emerald hover) is its own button; date inputs are unstyled browser controls. |
| `monad-consent.tsx` SplitTable | home, money-map | Table headers 10.88 px caps; the same table is used in three dialogs with different cell paddings. |
| `leave-monad.tsx`, `one-approval.tsx` | home | Reuse SignBanner correctly. Inline `.chipbtn` "Later". |
| `other-chain-notice.tsx` | add-money, home | Alert-ink heading and a grey caption at 11 to 12 px; no band, no border: the only notice without a frame. |
| `price-divergence-notice.tsx` | home | Bordered alert box built from inline hex colour mixes, not a shared notice class. |
| `money-map.tsx` StuckNote | transfer-row, home | Inline note, 11.52 px, own colours. |
| `transfer-row.tsx` | home | Row with its own steps list (`TransferSteps`), `.move-steps` in History is the same list again. |
| `deposit-first.tsx`, `example-account.tsx` | home | Use `.tr-btn` for the call to action and `.chipbtn` for the exit; `.df-pointer` re-declares `.tr-btn` sizing. |
| `action-plan.tsx` | home | Progress bar and step list duplicate History's `.hist-steps`. |
| `asset-picker.tsx` | home | The only custom select; `lab.tsx` uses a native `<select>` unstyled. |
| `connect-wallet.tsx` | add-money | `.field` amount input, `.act` / `.chipbtn` buttons; wallet icon 20 px. |
| `site-footer.tsx` KitBand, SiteFooter | stats, footer-pages, home | Footer links are underlined emerald; the landing footer styles its links differently (`.mail`, `.legal a`). |
| `how-it-works.tsx` | footer-pages, site-footer | Numbered list in mono; matches landing copy but not its type. |
| `routes/home.tsx` Working, History, IdleNote, Balance, Indicators | home | 127 KB file: 20 components in one module; every inconsistency above has an instance here. |
| `routes/stats.tsx` | stats | Own `Seg`, `Toggle`, `Block`, `Figures`; the largest sizes (44 to 104 px). |

## 4. App vs landing

| | App | Landing (public pages) |
|---|---|---|
| Tokens | `--color-paper/rice/ink/wash/emerald/stone/muted/alert/alert-ink` (Tailwind `@theme`) | `--paper/rice/ink/wash/emerald/stone` in `:root`; no muted, no alert |
| Background tile | `kami-a-tile` 1024 px | `rice-washi-tile` 256 px |
| Button shape | 0 radius (pill `.btn*` unused) | 0 radius (the mockup `.btn` is a pill) |
| Button type | mono caps 11 to 14 px; serif 15.2 px for `.ob-btn` | serif 15.2 to 16 px, sentence case |
| Button hover | ink sweep on `.tr-btn`; colour swap on 2; none on 4 | colour swap, mostly instant; deck: 160 to 300 ms |
| Press | `.tr-btn` only (2 px) | `open.astro .cta` 1 px then reset to none |
| Focus ring | 2 px emerald, offset 3 (ink on `.sign-btn`) | 2 px emerald, offset 3; 1 px ink on `x-link` |
| Disabled | opacity .45, .5 or .55 | opacity .7 (EmailBar), none elsewhere |
| Headline | fixed px on desktop (44 to 104), overrides on phone | `clamp()` fluid headlines (about 40 declarations) |
| Easing | `ease-out` 18, bezier 5 | `ease` 29 |
| Reduced motion | one global rule | 7 local blocks |
| TokenMark, SiteFooter, legal frame | TSX | duplicate `.astro` |

## 5. Text sizes (every declared size)

Method: `font-size` declarations in the CSS, `text-[..]` and `text-xs..6xl` classes in TSX, inline `fontSize`, SVG `font-size`. A flag marks anything under 12 px. The last numeric column counts declarations that sit inside a `max-width` media query (the value only applies on a phone). Entries with no fixed size (em, `clamp`, `calc`) follow each table.

Reading it: the intentional scale is visible as the heavy rows (12, 13, 14, 16, 20, 24, 32, 44); everything between is drift. Oversized: 54 to 104 px (`.sx-big` 104 px, `.tr-tv .n` 104 px, `.pv-total .sum` 80 px, `.tr-apr .n` 54 px) are desktop values with phone overrides; check each phone override before changing them. 40 to 46 px: `.tab-title h1` 44, `.sx-head h1` 44, `.rate-value` 44.8, `.tr-pill` 46, `.pv-num` 40 to 56.

### app: 420 size declarations, 65 distinct fixed sizes

| px | rem | count | of which only inside a max-width media query | top files |
|---|---|---|---|---|
| 9 ⚠ | 0.563 | 1 | 0 | working-history.css:1 |
| 9.5 ⚠ | 0.594 | 1 | 1 | working-history.css:1 |
| 9.6 ⚠ | 0.6 | 1 | 0 | token-mark.tsx:1 |
| 9.92 ⚠ | 0.62 | 2 | 0 | styles.css:2 |
| 10 ⚠ | 0.625 | 7 | 4 | working-history.css:2, tabs.css:1, styles.css:1 |
| 10.24 ⚠ | 0.64 | 4 | 0 | styles.css:2, stats.css:2 |
| 10.5 ⚠ | 0.656 | 7 | 2 | working-history.css:3, top-row.css:2, styles.css:1 |
| 10.56 ⚠ | 0.66 | 4 | 0 | styles.css:3, safe-ref.tsx:1 |
| 10.88 ⚠ | 0.68 | 13 | 1 | styles.css:9, root.tsx:3, stats.css:1 |
| 11 ⚠ | 0.688 | 28 | 7 | working-history.css:8, styles.css:8, stats.css:4 |
| 11.2 ⚠ | 0.7 | 4 | 0 | styles.css:4 |
| 11.5 ⚠ | 0.719 | 7 | 4 | top-row.css:3, working-history.css:2, deposit-first.css:1 |
| 11.52 ⚠ | 0.72 | 23 | 0 | styles.css:14, transfer-row.tsx:2, stats.css:2 |
| 11.84 ⚠ | 0.74 | 2 | 0 | styles.css:2 |
| 12 | 0.75 | 38 | 3 | styles.css:10, stats.css:10, top-row.css:5 |
| 12.48 | 0.78 | 9 | 0 | styles.css:5, lab.tsx:1, add-money.tsx:1 |
| 12.8 | 0.8 | 16 | 0 | activity-detail.tsx:5, styles.css:4, lab.tsx:2 |
| 13 | 0.813 | 28 | 8 | stats.css:10, styles.css:9, tabs.css:3 |
| 13.12 | 0.82 | 6 | 0 | one-approval.tsx:2, leave-monad.tsx:2, styles.css:1 |
| 13.5 | 0.844 | 2 | 0 | top-row.css:2 |
| 13.6 | 0.85 | 12 | 0 | styles.css:4, home.tsx:4, lab.tsx:1 |
| 14 | 0.875 | 16 | 1 | styles.css:5, tabs.css:2, deposit-first.css:2 |
| 14.08 | 0.88 | 22 | 0 | home.tsx:5, styles.css:4, add-money.tsx:3 |
| 14.4 | 0.9 | 10 | 1 | styles.css:5, other-chain-notice.tsx:2, deposit-first.css:1 |
| 14.72 | 0.92 | 8 | 0 | styles.css:4, connect-wallet.tsx:2, one-approval.tsx:1 |
| 15 | 0.938 | 5 | 1 | styles.css:2, stats.css:2, working-history.css:1 |
| 15.2 | 0.95 | 25 | 1 | styles.css:6, home.tsx:4, deposit-first.css:2 |
| 15.68 | 0.98 | 1 | 0 | toast.tsx:1 |
| 16 | 1 | 12 | 1 | styles.css:5, deposit-first.css:2, stats.css:2 |
| 16.32 | 1.02 | 2 | 0 | lab.tsx:1, ui.tsx:1 |
| 16.8 | 1.05 | 10 | 0 | styles.css:4, home.tsx:2, lab.tsx:1 |
| 17 | 1.063 | 4 | 2 | working-history.css:1, deposit-first.css:1, top-row.css:1 |
| 17.6 | 1.1 | 1 | 0 | stats.css:1 |
| 18 | 1.125 | 4 | 3 | top-row.css:2, working-history.css:1, styles.css:1 |
| 18.4 | 1.15 | 2 | 0 | styles.css:1, ui.tsx:1 |
| 19.2 | 1.2 | 2 | 0 | styles.css:2 |
| 20 | 1.25 | 7 | 2 | styles.css:2, stats.css:2, working-history.css:1 |
| 20.8 | 1.3 | 3 | 3 | styles.css:2, stats.css:1 |
| 21.6 | 1.35 | 3 | 0 | styles.css:3 |
| 22 | 1.375 | 5 | 2 | working-history.css:2, styles.css:2, top-row.css:1 |
| 24 | 1.5 | 4 | 2 | styles.css:2, working-history.css:1, stats.css:1 |
| 26 | 1.625 | 2 | 1 | working-history.css:1, styles.css:1 |
| 26.4 | 1.65 | 2 | 0 | styles.css:2 |
| 28 | 1.75 | 3 | 0 | working-history.css:2, styles.css:1 |
| 28.8 | 1.8 | 1 | 1 | stats.css:1 |
| 29.6 | 1.85 | 1 | 0 | styles.css:1 |
| 30 | 1.875 | 3 | 0 | styles.css:1, stats.css:1, top-row.css:1 |
| 30.4 | 1.9 | 1 | 0 | stats.css:1 |
| 32 | 2 | 6 | 3 | styles.css:2, tabs.css:1, lab.tsx:1 |
| 33.6 | 2.1 | 1 | 1 | styles.css:1 |
| 34 | 2.125 | 4 | 2 | styles.css:2, stats.css:1, top-row.css:1 |
| 35.2 | 2.2 | 1 | 0 | stats.css:1 |
| 36 | 2.25 | 2 | 2 | styles.css:1, stats.css:1 |
| 38 | 2.375 | 1 | 0 | styles.css:1 |
| 40 | 2.5 | 3 | 2 | top-row.css:2, stats.css:1 |
| 44 | 2.75 | 4 | 1 | stats.css:3, tabs.css:1 |
| 44.8 | 2.8 | 1 | 0 | styles.css:1 |
| 46 | 2.875 | 1 | 0 | top-row.css:1 |
| 54 | 3.375 | 1 | 0 | top-row.css:1 |
| 56 | 3.5 | 1 | 0 | stats.css:1 |
| 60 | 3.75 | 2 | 2 | stats.css:2 |
| 64 | 4 | 1 | 0 | stats.css:1 |
| 72 | 4.5 | 1 | 1 | top-row.css:1 |
| 80 | 5 | 1 | 0 | stats.css:1 |
| 104 | 6.5 | 2 | 0 | stats.css:1, top-row.css:1 |

No fixed size (em, %, clamp, calc, var):
- `inherit` × 4
- `clamp(3.1rem, 13vw, 5.4rem)` × 1
- `0.32em` × 1
- `0.85em` × 1
- `clamp(1.55rem, 6vw, 2.1rem)` × 1
- `0.62em` × 1
- `0.55em` × 1
- `0.75em` × 1
- `.78em` × 1
- `clamp(2rem, 4.2vw, 3.25rem)` × 1

### landing (public pages and components): 101 size declarations, 14 distinct fixed sizes

| px | rem | count | of which only inside a max-width media query | top files |
|---|---|---|---|---|
| 10 ⚠ | 0.625 | 2 | 0 | WorksStory.astro:2 |
| 11.2 ⚠ | 0.7 | 2 | 0 | deck.astro:1, Countdown.astro:1 |
| 11.52 ⚠ | 0.72 | 4 | 0 | deck.astro:3, SiteFooter.astro:1 |
| 11.84 ⚠ | 0.74 | 1 | 0 | deck.astro:1 |
| 12 | 0.75 | 9 | 0 | deck.astro:3, WorksStory.astro:2, open.astro:1 |
| 12.8 | 0.8 | 7 | 0 | open.astro:2, deck.astro:1, EmailBar.astro:1 |
| 13.6 | 0.85 | 3 | 0 | open.astro:1, deck.astro:1, EmailCapture.astro:1 |
| 14.4 | 0.9 | 2 | 0 | EmailBar.astro:1, EmailCapture.astro:1 |
| 15.2 | 0.95 | 11 | 0 | open.astro:4, EmailBar.astro:2, index.astro:1 |
| 16 | 1 | 7 | 2 | open.astro:2, FlowStory.astro:2, deck.astro:1 |
| 16.8 | 1.05 | 9 | 0 | open.astro:4, LegalPage.astro:2, deck.astro:1 |
| 18 | 1.125 | 1 | 0 | open.astro:1 |
| 19.2 | 1.2 | 1 | 0 | LegalPage.astro:1 |
| 20.8 | 1.3 | 1 | 0 | LegalPage.astro:1 |

No fixed size (em, %, clamp, calc, var):
- `clamp(2.4rem, 8vw, 5.2rem)` × 2
- `clamp(1.05rem, 2vw, 1.3rem)` × 2
- `clamp(1.8rem, 4vw, 2.7rem)` × 2
- `clamp(1.5rem, 2.6vw, 1.9rem)` × 1
- `clamp(1.25rem, 2vw, 1.55rem)` × 1
- `clamp(1.15rem, 2vw, 1.35rem)` × 1
- `clamp(1.55rem, 3vw, 2.1rem)` × 1
- `clamp(1.15rem, 2vw, 1.55rem)` × 1
- `clamp(2.2rem, min(9vh, 11vw), 6.2rem)` × 1
- `clamp(1.05rem, 2.1vw, 1.35rem)` × 1
- `clamp(1.15rem, 3.2vh, 1.65rem)` × 1
- `clamp(2rem, min(8vh, 12vw), 3.6rem)` × 1
- `clamp(16px, 1.12vw, 26px)` × 1
- `clamp(2.2rem, 5vw, 3.8rem)` × 1
- `clamp(1.1rem, 2vw, 1.4rem)` × 1
- `clamp(1.05rem, 1.7vw, 1.3rem)` × 1
- `clamp(4rem, 13vw, 10rem)` × 1
- `0.2em` × 1
- `clamp(0.7rem, 1vw, 0.85rem)` × 1
- `clamp(1.4rem, 2.8vw, 2.3rem)` × 1
- `clamp(2.2rem, 5.6vw, 4.6rem)` × 1
- `clamp(0.95rem, 1.3vw, 1.05rem)` × 1
- `clamp(1.4rem, 2.5vw, 2.1rem)` × 1
- `clamp(0.95rem, 1.35vw, 1.1rem)` × 1
- `clamp(1.1rem, 1.8vw, 1.4rem)` × 1
- `clamp(0.98rem, 1.5vw, 1.15rem)` × 1
- `clamp(2rem, 5vw, 3.6rem)` × 1
- `clamp(3.2rem, 9vw, 6.5rem)` × 1
- `clamp(1rem, 1.6vw, 1.15rem)` × 1
- `clamp(1.1rem, 1.9vw, 1.3rem)` × 1
- `clamp(1.4rem, 4vw, 1.85rem)` × 1
- `clamp(2rem, 5vw, 2.75rem)` × 1
- `calc(56 / 19.2 * 1cqw)` × 1
- `calc(64 / 19.2 * 1cqw)` × 1
- `max(1.05rem, calc(28 / 19.2 * 1cqw))` × 1
- `calc(66 / 14.08 * 1cqw)` × 1
- `1em` × 1
- `clamp(1.05rem, 1.6vw, 1.25rem)` × 1

### landing (private mockup pages/app): 48 size declarations, 18 distinct fixed sizes

| px | rem | count | of which only inside a max-width media query | top files |
|---|---|---|---|---|
| 10.88 ⚠ | 0.68 | 4 | 0 | dashboard.astro:4 |
| 11.2 ⚠ | 0.7 | 3 | 0 | onboarding.astro:2, index.astro:1 |
| 11.52 ⚠ | 0.72 | 1 | 0 | onboarding.astro:1 |
| 12 | 0.75 | 4 | 0 | dashboard.astro:2, onboarding.astro:1, index.astro:1 |
| 12.48 | 0.78 | 4 | 0 | dashboard.astro:2, onboarding.astro:1, index.astro:1 |
| 12.8 | 0.8 | 3 | 0 | dashboard.astro:2, onboarding.astro:1 |
| 13.6 | 0.85 | 7 | 0 | dashboard.astro:4, index.astro:2, onboarding.astro:1 |
| 13.76 | 0.86 | 1 | 0 | dashboard.astro:1 |
| 14.08 | 0.88 | 5 | 0 | dashboard.astro:5 |
| 14.72 | 0.92 | 1 | 0 | dashboard.astro:1 |
| 15.68 | 0.98 | 1 | 0 | index.astro:1 |
| 16 | 1 | 1 | 0 | dashboard.astro:1 |
| 16.8 | 1.05 | 1 | 0 | dashboard.astro:1 |
| 17.6 | 1.1 | 1 | 0 | dashboard.astro:1 |
| 18.4 | 1.15 | 1 | 0 | dashboard.astro:1 |
| 19.2 | 1.2 | 1 | 0 | dashboard.astro:1 |
| 21.6 | 1.35 | 1 | 0 | dashboard.astro:1 |
| 29.6 | 1.85 | 1 | 0 | dashboard.astro:1 |

No fixed size (em, %, clamp, calc, var):
- `clamp(3.4rem, 9vw, 5.4rem)` × 1
- `0.32em` × 1
- `clamp(2rem, 5vw, 3rem)` × 1
- `clamp(1.15rem, 2vw, 1.55rem)` × 1
- `clamp(2rem, 6vw, 3.2rem)` × 1
- `clamp(1rem, 2.2vw, 1.15rem)` × 1
- `clamp(1.25rem, 3vw, 1.6rem)` × 1

## 6. Colours

Generated with `--colors`. "token" means the literal repeats a value that already has a token.

### app colours: 103 hex literals, 43 distinct, 29 of them repeat a token

| hex | token | count | files |
|---|---|---|---|
| `#c9c1af` | none | 16 | working-history.css, tabs.css, styles.css, stats.css |
| `#ffffff` | none | 14 | token-mark.tsx |
| `#9b2c2c` | alert | 8 | styles.css, home.tsx, price-divergence-notice.tsx, top-row.tsx |
| `#2f5d50` | emerald | 5 | styles.css, charts.tsx, stats.css |
| `#f4f0e6` | paper | 4 | styles.css, top-row.tsx, stats.css |
| `#8a8578` | stone | 4 | styles.css, top-row.tsx, charts.tsx |
| `#f8f5ef` | rice | 3 | styles.css, charts.tsx |
| `#f5e8cc` | none | 3 | styles.css, stats.css |
| `#a9b8ae` | none | 2 | working-history.css, top-row.css |
| `#0f0f0e` | ink | 2 | styles.css, top-row.tsx |
| `#6c6859` | none | 2 | styles.css |
| `#8a5a14` | none | 2 | styles.css, stats.css |
| `#b7a27a` | none | 2 | styles.css |
| `#0052ff` | none | 2 | safe-ref.tsx, token-mark.tsx |
| `#836ef9` | none | 2 | safe-ref.tsx, token-mark.tsx |
| `#2775ca` | none | 2 | token-mark.tsx |
| `#f6f3ec` | none | 2 | report.css, top-row.css |
| `#e6dfd0` | none | 2 | top-row.css |
| `#000000` | none | 2 | top-row.css |
| `#d9d2c3` | wash | 1 | styles.css |
| `#5e5a52` | muted | 1 | styles.css |
| `#6b1f1f` | alert-ink | 1 | styles.css |
| `#3d6b8a` | none | 1 | styles.css |
| `#96641a` | none | 1 | styles.css |
| `#d8b77a` | none | 1 | styles.css |

### landing colours: 36 hex literals, 15 distinct, 17 of them repeat a token

| hex | token | count | files |
|---|---|---|---|
| `#ffffff` | none | 8 | TokenMark.astro |
| `#f1eee5` | none | 5 | open.astro, deck.astro, FlowStory.astro |
| `#9b2c2c` | alert | 5 | dashboard.astro, deck.astro |
| `#0f0f0e` | ink | 2 | open.astro, global.css |
| `#0e1b2e` | none | 2 | open.astro, WorksStory.astro |
| `#2f5d50` | emerald | 2 | open.astro, global.css |
| `#8a8578` | stone | 2 | open.astro, global.css |
| `#6b1f1f` | alert-ink | 2 | dashboard.astro |
| `#f8f5ef` | rice | 2 | global.css, Base.astro |
| `#8c3b2e` | none | 1 | deck.astro |
| `#f4f0e6` | paper | 1 | global.css |
| `#d9d2c3` | wash | 1 | global.css |
| `#2775ca` | none | 1 | TokenMark.astro |
| `#627eea` | none | 1 | TokenMark.astro |
| `#f09242` | none | 1 | TokenMark.astro |


## 7. Proposed rules

Intent: fewer values, one grammar, no new visual language. Everything below is already present in the product; the rules pick one of the existing values.

**Type scale** (px at 16 px root; use rem): 11 (tab-bar labels and chart ticks only), 12, 13, 14, 16, 18, 22, 28, 36, 44, display (the Total value and Stats heroes, `clamp()`). Floor: 12 px for any text a reader must read; 11 px only for chart ticks and the phone tab bar; never below 11. Uppercase tracked labels are 12 px minimum, tracking 0.12 em (one value; 0.16 em for the 12 px kicker only). Body serif 16 px, UI mono 13 px, secondary 14 px. Tokens: `--text-2xs` to `--text-display` in `@theme`, no `text-[0.68rem]` arbitrary values.

**Label.** One `.label` class (mono, 12 px, caps, 0.12 em) replaces the ten kicker/label rules.

**Spacing and radius.** 4 px grid: 4, 8, 12, 16, 24, 32, 48. Radius 0 for rectangles; 999 only for pills, chips and round icon buttons. Drop 2, 3, 4, 14, 40 px radii.

**Buttons.** One `.button` with four variants and three sizes:
- Variants: `primary` (ink), `secondary` (paper with ink border), `quiet` (wash border), `text` (underlined). Disabled: opacity 0.45, no hover.
- Sizes: `sm` 32 px (replaces `.chipbtn`), `md` 44 px (default; `.act`, `.cta`, `.ob-btn`, `.rep-go`), `lg` 48 px (`.sign-btn`, `.tr-btn`). A touch target is never below 44 px on a phone: `sm` is desktop only or pads its hit area.
- Type: mono 13 px caps 0.12 em in the app; landing keeps serif sentence case only until it adopts the app button (see follow-ups).
- Hover: the ink sweep of `.tr-btn` on every `primary` and `secondary` at `md` and `lg` (280 ms, `cubic-bezier(.22,1,.36,1)`); `text` and `sm` change colour to emerald in 150 ms. Press: translate 2 px. Focus: 2 px emerald ring, offset 3 px, everywhere (including `.sign-btn`). All of it under the existing global reduced-motion rule.
- Landing: the same class and the same sweep, so mamoru.lol and app.mamoru.lol react alike.

**Motion.** Durations 120 (press), 160 (colour), 280 (sweep, sheet), 460 (chart draw, number tween): four values. Easings: `ease-out` for enter, `cubic-bezier(.22,1,.36,1)` for emphasis; no bare `ease`. Reduced motion: one global rule in both repos.

**Overlays.** Two patterns only: `Modal` (centre; sheet on a phone) for anything with an action, and `Popover` (anchored; `InfoTip`, `.tr-card`) for read-only detail. One shadow, one close control (`.xfer-close`), Escape and outside click everywhere.

**Colour.** Add `--color-line` (#c9c1af), `--color-surface-raised` (#f6f3ec) and the sand `#e6dfd0` as tokens; replace the 29 repeated literals by tokens. Chart categories move to `@theme` variables. The landing imports the same token names.

**Notice.** One `.notice` (border, optional tint, kicker label) with `alert` and `sand` variants; `SignBanner`, `PriceDivergenceNotice`, `OtherChainNotice`, `KitBand` and `ExampleNotice` use it.

## 8. Follow-up changes

UI is paused for two to three weeks except bugs; these are for after the pause, in this order. Each ships behind an /ops flag that defaults off, per the repo rule, because each changes UI.

1. Tokens first, no visible change: add `--color-line` and the others, and `--text-*`; replace repeated hex literals. Verify with the census script (hex count down, tokens up).
2. Floor at 12 px: raise every size under 12 px except chart ticks and the tab bar, starting with `.kicker`, `ChainBadge`, `.chip`, `.hist-tag`, `.wc-kicker`, `.chipbtn`. Check history rows and the Working capital columns at 390 px.
3. One `.label` class replacing the ten mono-caps label rules.
4. One `.button` family: migrate `.act`, `.cta`, `.chipbtn`, `.ob-btn`, `.sign-btn`, `.rep-go`, `.tr-btn` in that order; delete `.btn*` (no use in the app). Check `data-testid` and the e2e tests per screen.
5. Add the hover and press to buttons that have none, using the sweep.
6. Landing: replace `.cta` / `.ob-btn` / `.submit` with the shared button CSS; ship the same sweep. Needs a PR in `ottodevs/mamoru-landing`; share the CSS by copying one file, no package.
7. Merge the three panel variants (`.panel`, `.panel-v2`, `.panel-static`) and the four segmented controls into one `Seg`.
8. Merge the overlay patterns as in section 7; unify shadows and the close control.
9. Split `routes/home.tsx` and `routes/stats.tsx` so their local components are exported (and appear in the kitchen sink).
10. Dedupe `TokenMark`, `SiteFooter` and the legal frame between the repos (one source, copied at build time, or a small shared package).
11. Charts: one implementation behind `AreaChart`; make `ValueChart` and `Spark` use it.
12. Keep the kitchen sink current: any new component or variant lands with its specimen; the type census runs in CI as a report, not a gate.

Not covered: copy, i18n, and the screen-level behaviour covered by #44 (microinteractions, optimistic UI).
