---
name: Unified DNS
description: Restrained light administration with a charcoal rail and clear operational states.
colors:
  primary: "#147d43"
  primary-hover: "#106b38"
  primary-soft: "#e8f4ed"
  domain-action: "#188848"
  workspace: "#f6f7f8"
  surface: "#ffffff"
  ink: "#141b24"
  muted: "#556171"
  border: "#d6dde5"
  sidebar: "#181f24"
  nav-active: "#1b382b"
  nav-marker: "#25b86b"
  info-surface: "#e9f4fd"
  info-ink: "#174c80"
  error-surface: "#fceeee"
  error-ink: "#892525"
typography:
  display:
    fontFamily: 'Assistant, "Segoe UI", sans-serif'
    fontSize: "41px"
    fontWeight: 700
    lineHeight: "49px"
    letterSpacing: "-0.025em"
  title:
    fontFamily: '"Segoe UI", Tahoma, Arial, sans-serif'
    fontSize: "27px"
    fontWeight: 650
    lineHeight: "34px"
  body:
    fontFamily: '"Segoe UI", Tahoma, Arial, sans-serif'
    fontSize: "18px"
  help:
    fontFamily: '"Segoe UI", Tahoma, Arial, sans-serif'
    fontSize: "16px"
    lineHeight: 1.5
  rule:
    fontFamily: 'Consolas, "Liberation Mono", monospace'
    fontSize: "18px"
    lineHeight: "25px"
rounded:
  field: "4px"
  control: "5px"
  panel: "6px"
  login: "8px"
spacing:
  tight: "8px"
  control-gap: "12px"
  group-gap: "16px"
  panel: "24px"
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.surface}"
    rounded: "{rounded.control}"
    padding: "10px 21px"
  button-primary-hover:
    backgroundColor: "{colors.primary-hover}"
  button-secondary:
    backgroundColor: "{colors.surface}"
    textColor: "#17202a"
    rounded: "{rounded.control}"
    padding: "10px 21px"
  panel:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.panel}"
  rule-editor:
    typography: "{typography.rule}"
    height: "210px"
    rounded: "{rounded.field}"
---

# Design System: Unified DNS

## Overview

**Creative North Star: "The Calm Operating Desk"**

A familiar, calm operating desk: AdGuard Home form clarity meets Northflank service legibility. The user-pinned light Rule UI A is the visual authority, not a decorative analytics dashboard. This document extracts the implemented system; the first-surface composition remains in its surface brief.

A charcoal navigation rail anchors a cool light workspace. White bordered regions, workhorse lettering and restrained green actions keep editing readable. The confirmed single-administrator, many-device/profile model needs no invented account switcher.

**Key Characteristics:**
- Charcoal navigation, light workspace
- Flat bordered form regions
- Restrained green actions and explicit states
- Native controls and readable rule text

## Colors

### Primary
Restrained filtering green identifies primary actions, selection and confirmed healthy state. The domain-helper action has its own slightly brighter implemented green. Pale green marks selected rule scope; navigation uses deep green with a brighter edge marker.

### Neutral
Cool workspace gray, white form surfaces, charcoal navigation, dark ink, muted help and cool borders form the working palette. These roles are normative in the frontmatter; the approved comp's sampled palette is reference evidence, not a replacement for source tokens.

### Semantic
Blue notices communicate runtime or gate information; pale red and deep red identify errors. Unknown engine status remains neutral and textual. Status dots are not chips or standalone health claims.

**The State Truth Rule.** Green is a measured state or an available action, never a substitute for missing backend evidence.

## Typography

**Display Font:** Assistant with Segoe UI and sans-serif fallback. The build replaces the font CSS placeholder using bundled Assistant TTF sources and provenance; no runtime Google Fonts dependency is required. Provider CSS records weights 400, 600 and 700.

**Body Font:** Segoe UI, Tahoma, Arial, sans-serif. Platform fallback means glyph metrics may vary.

**Label/Mono Font:** Consolas, Liberation Mono, monospace for editable rules; preview code uses Consolas/monospace. Do not spread monospace across ordinary administration labels.

The display role applies to the page heading, title to rule sections, body to controls and labels, help to guidance, and rule to literal syntax. Meter headings use a compact 19px hierarchy; values use tabular numerals. Responsive display sizes are documented below rather than treated as a second token source.

## Layout

Desktop uses a fixed left rail occupying 17.210% and a fluid main region with 23px top, 29px right, 11px bottom and 36px left padding. Large regions follow a roughly 19px vertical separation, not an invented universal spacing scale. The engine bar and preview are two columns; profile editing uses a 28% selection column and flexible form.

At 1000–1400px the rail becomes 220px, main horizontal padding 26px, base type 16px and heading 36px. At 999px and below the rail becomes a static top region with horizontal navigation; account decoration disappears, main padding becomes 22px, and heading 32px. At 600px and below the heading becomes 29px, main padding 18px 14px, engine statuses stack, profile/system/preview grids become one column, and D1 accounting becomes two columns. Rule footer actions retain three columns with compact labels. Form controls and guidance reflow rather than reproduce desktop geometry.

## Elevation & Depth

No box shadows are defined. Depth comes from dark navigation, the light workspace, white surfaces, subtle tinted notice/footer fields and one-pixel borders. Focus is an outline, not ambient shadow.

**The Flat Desk Rule.** Separate regions with borders and tonal fields, not decorative elevation.

## Shapes

Mostly rectangular controls have gently softened corners. Fields, controls, panels and login use the frontmatter radius roles. Dots alone are circular. Icons are outlined inline SVG, normally 24px with 1.8 stroke width; do not introduce an icon font or illustrative hero asset.

## Components

### Buttons
Quiet secondary white buttons precede decisive green actions. Standard buttons have 49px minimum height, a cool one-pixel border and the documented padding/radius. Hover adjusts fill/border; primary hover deepens green. Disabled buttons are visibly gray with a not-allowed cursor. Global keyboard focus is a 3px green outline with 3px offset. Mobile toolbar controls become 42px minimum height, rule footer actions 43px; these are observed values, not a claim that every control is 44px tall.

### Cards / Containers
White bordered regions organize work without ornamental shadows. Rule content uses 20px 24px 25px padding; the rule footer uses a pale field and top divider. Preview and view panels use 24px padding before responsive reductions.

### Inputs / Fields
Native text/password inputs, textareas, select/multiple-select, checkboxes and progress are preserved. Editable rule text sits beside an aria-hidden line-number gutter; it is not a custom code-editor runtime. Read-only DoH values use a pale field. Native selection UI differs by platform: service guidance explicitly distinguishes phone pickers and desktop Ctrl/Command selection. No physical-phone certification is implied.

### Navigation
Desktop destinations use a dark rail, SVG outline icons, readable labels and a green active edge. The current destination is exposed through aria-current. Mobile destinations become a horizontal top row with the active edge below. A skip link appears on focus.

### Scope Tabs and Preview
Three scope buttons retain a pale selected fill and lower green indicator. ArrowLeft/Right wrap; Home/End move to edges. Roving tabindex, aria-selected and panel association stay synchronized while draft text is preserved. The shared panel remains a real textarea workflow. A visible preview reveals over 0.16s using cubic-bezier(.16,1,.3,1), opacity and clipping; reduced-motion disables this animation.

### Operational State
Save, preview and apply are separate visible operations, not a claim of atomic two-engine sync. Apply depends on an approved preview and server write gate; restore has its own gate. Token entry is a native password field, held in tab memory, cleared on lock/reload rather than persisted. Generated device DoH URLs are read-only. Cloudflare is management-only; D1 values describe the latest request, with unknown values kept unknown. These semantic constraints govern labels and states, not production readiness.

## Do's and Don'ts

### Do:
- **Do** preserve native input, select, checkbox and textarea behavior.
- **Do** pair status color with explicit text and preserve unknown states.
- **Do** retain visible keyboard focus, scope-tab navigation and reduced-motion behavior.
- **Do** distinguish saved drafts, previewed changes and applied state.

### Don't:
- **Don't** imply Cloudflare forwards, caches or logs DNS queries.
- **Don't** present ClientID as authentication or offer per-device upstream bypass.
- **Don't** label request metadata as account-wide remaining quota.
- **Don't** imply production-write or restore gates are enabled, or claim physical-phone certification from viewport captures.

Extraction: cloudflare/ui/app.css, index.html, app.js and fonts/provider.css; visual authority: .impeccable/mocks/rules-a-v2.png and .impeccable/surfaces/cloudflare-ui-index-html.md. Finish evidence is recorded in .impeccable/review/finish-review.md and finish-verdict.md. The latter resolves two specific fixes; it is not deployment or production gate approval.
