# Design Direction: Smart Irrigation ESP32 Control Studio (v3, Sidebar)

Built with the `dashboard-design` skill. Supersedes the v2 top-navbar "Status board" layout (2026-12-19).

## Design Read

Reading this as: a quiet, precise IoT control studio for one ESP32 irrigation station. Left sidebar navigation,
five views, one question per view. Dial: ENERGY 2 / RHYTHM 2 / MOTION 1. Vanilla HTML + CSS + JS, zero
dependencies, built to `public/` by `npm run build`.

## Shell

- **Desktop (`>= 1024px`)**: permanent left sidebar, 256px wide, collapsible to a 72px icon rail (state kept in
  `localStorage` key `sarden-sidebar`). Content grows with the screen up to 1440px (1680px from 1800px viewport).
- **Sidebar contents, top to bottom**: brand mark + `Smart Irrigation ESP32` + mono `device_id` badge; live
  connection card (dot + `Terhubung / Menunggu ESP32 / Offline` + runtime `Lokal · MQTT` or `Vercel Cloud`);
  vertical nav (`Ringkasan`, `Riwayat`, `Telegram`, `Kalibrasi`, `Database`) with 16px stroke icons, a soft
  accent fill + ring for the active item, and an amber count badge on `Telegram` for pending users; footer with
  the Superadmin session card (`Masuk Superadmin` / `Superadmin · Keluar`) and the Light/Dark switch.
- **Below 1024px**: a compact sticky header (Menu button, current view title, live dot). The sidebar becomes a
  slide-over drawer (`role="dialog"`, `aria-modal`) with a backdrop, a close button, `Escape`, focus moved in on
  open, trapped while open, and returned to the Menu button on close. The page behind is `inert`.
- **Routing**: `#ringkasan`, `#riwayat`, `#telegram`, `#kalibrasi`, `#database` (deep-linkable, back button works).
- Theme and sidebar state are applied by an inline `<head>` script before first paint (no flash).

## One Question Per View

| View      | Question                                       | Answer at first glance                                 | Problem rule -> action beside it                                                                                                                                    |
| :-------- | :--------------------------------------------- | :----------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Ringkasan | Is the soil OK and is the pump safe right now? | Moisture % on a hysteresis bullet meter + pump state   | `safety_locked` -> red banner + `Reset Kunci`; telemetry older than 30 s -> amber `Data tertunda` banner; moisture below `dry_threshold` -> red classification chip |
| Riwayat   | What did the pump do, and how long?            | Event distribution + pump sessions                     | `SAFETY_CUTOFF` rows and share bar in red                                                                                                                           |
| Telegram  | Who can use the bot, who is waiting?           | 4-cell summary + user list, pending first              | Pending users tinted amber with `Setujui` beside them; sidebar badge                                                                                                |
| Kalibrasi | Does the ADC -> % mapping match the sensor?    | Live mapping curve with thresholds and current reading | Hysteresis gap below 5% -> inline error, save blocked                                                                                                               |
| Database  | Is every table there and filling?              | 7 selectable count tiles + 10-row preview              | Engine/connection failure -> one page-level note                                                                                                                    |

## Components

- **Hysteresis bullet meter** (replaces a radial gauge): 0-100% track with three grey-to-tinted ranges
  (`< dry` warm tint, `dry..wet` green tint as the target band, `> wet` accent tint), dark marker ticks at
  `dry_threshold` and `wet_threshold` labelled `ON 40%` / `OFF 55%`, and a needle at the current value. Big number,
  `KERING / OPTIMAL / BASAH` chip, `ADC raw` and the calibration pair in mono underneath.
- **Pump card**: status word (`MATI / MENYALA / TERKUNCI`), a 56-tick run bar against `max_pump_sec`
  (amber after 75%, red when locked), `AUTO / MANUAL` segmented control, `Nyalakan / Matikan`, `Reset Kunci`
  (only when locked) and a folded `Uji Override ADC` section. Controls open the login dialog when not
  authenticated; a 401 drops the session and reopens it.
- **Today strip**: one card divided by hairlines: cycles, pump seconds, average moisture, readings, safety
  cutoffs (red only when > 0).
- **Trend chart**: high-DPI `<canvas>` (`devicePixelRatio`, `ResizeObserver`), 0/25/50/75/100 axis on the right,
  dashed dry/wet lines, faint warm band below `dry_threshold`, accent line 2px with a 16% -> 0% fill, hover and
  keyboard scrub (`ArrowLeft` / `ArrowRight` / `Home` / `End` / `Escape`), dark tooltip, `Min / Rata / Maks` chips.
  `touch-action: pan-y`.
- **OLED mirror**: a 128x64 canvas rendered pixel-for-pixel from `renderOled()` in `src_hardware/main.cpp`
  (header `KELOMPOK 5 - SARDEN`, link code, 2x moisture, classification, ADC, framed bar with dry/wet marks, pump
  line, mode + thresholds + `OVR`). Text is rasterised and thresholded to 1-bit, then scaled with nearest-neighbour
  inside a black bezel. It is reconstructed from telemetry, not streamed from the device; the ThingSpeak code is
  not in telemetry and is shown as `TS:--`.
- **Ranked breakdown**: event type, count, share; 3px track along the row's bottom edge; `SAFETY_CUTOFF` red,
  `PUMP_OFF` green, rest accent.
- **People rows**: letter avatar, name + mono `@username · ID`, role chip, inline actions. Pending rows first.
- **Status chips**: one or two words, tinted token background + token text.

## Tokens (all pairs checked >= 4.5:1, see `## Contrast` below)

| Token                       | Light                     | Dark                            | Use                                        |
| :-------------------------- | :------------------------ | :------------------------------ | :----------------------------------------- |
| `--page`                    | `#F8F8F6`                 | `#0B0B0D`                       | canvas                                     |
| `--side`                    | `#F2F2EF`                 | `#101013`                       | sidebar                                    |
| `--card`                    | `#FFFFFF`                 | `#141417`                       | panels                                     |
| `--soft`                    | `#F1F1EF`                 | `#1C1C20`                       | tracks, hover, segmented                   |
| `--ink`                     | `#17171A`                 | `#F3F3F5`                       | text                                       |
| `--ink-2`                   | `#48484D`                 | `#C4C4CA`                       | secondary text                             |
| `--muted`                   | `#66666D`                 | `#94949E`                       | labels, axes                               |
| `--line` / `--line-2`       | `rgba(0,0,0,.08)` / `.16` | `rgba(255,255,255,.09)` / `.18` | hairlines / inputs                         |
| `--accent`                  | `#3E63DD`                 | `#7B96FF`                       | water, selection, focus, chart             |
| `--accent-btn`              | `#3E63DD`                 | `#3E63DD`                       | filled button bg (white text)              |
| `--up`                      | `#0F7F57`                 | `#34C48B`                       | optimal, healthy                           |
| `--warn` / `--warn-ink`     | `#C98A00` / `#8A5E00`     | `#F6B100` / `#F6B100`           | pending, stale, near cutoff                |
| `--up-ink` / `--accent-ink` | `#0B6A48` / `#3050C8`     | `#34C48B` / `#7B96FF`           | text on up / accent tints (chips, avatars) |
| `--down` / `--down-btn`     | `#C53036` / `#C53036`     | `#FF757A` / `#C53036`           | dry, locked, delete                        |
| `--tip`                     | `#1F2530`                 | `#2A3548`                       | tooltip (white text)                       |

Tints are `color-mix(in srgb, <token> N%, var(--card))`, so they follow the theme.

## Type, Density, Shape

- `Plus Jakarta Sans` 14px base, 13px tables and sub-lines, 12px labels; `IBM Plex Mono` only for ADC values, pins,
  IDs, table names and the OLED. Tabular numerals everywhere.
- Headline number 44px (moisture), KPI values 24px, view title 20px semibold, card titles 14px medium.
- Radius: 16px cards, 10px inner blocks, 8px controls, 999px chips. Hairline borders + 1px shadow; popover shadow
  only on dialogs, drawer and tooltip.
- Icons: hand-drawn 16px SVG, stroke 1.5, `currentColor`.

## Words

- 100% Bahasa Indonesia. No em dash anywhere in the UI; missing values show `–` (en dash).
- Wordless: names, numbers, units, one- or two-word chips, verbs on buttons. Explanations live in `title`
  tooltips and empty states only.

## Motion

- MOTION 1: 160ms colour/transform transitions on nav, drawer (220ms slide), meter needle (300ms ease-out on
  value change only). No count-up on load, nothing loops except the live dot pulse, and
  `prefers-reduced-motion: reduce` turns all of it off.

## Contrast

Checked 2026-12-19 with a one-off Node script (WCAG 2.x relative luminance), both themes, 0 failures below 4.5:1:
ink / ink-2 / muted on page, side, card and soft; white on accent-btn, down-btn and tip; accent, up, down and
warn-ink on card; chip text on its own tint (`up-ink` on up 13-15%, `accent-ink` on accent 11-14%, `down` on down
10-12%, `warn-ink` on warn 18-22%); ink on the active nav fill; ink-2 on the alert tints; muted on the pending row
and the selected database tile.

Light mode needs the darker `--up-ink` / `--accent-ink` for text on tints: `--up` on its 13% tint is only 4.19:1
and `--accent` on its 12% tint is 4.42:1.
