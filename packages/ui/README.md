# @aboiteau/ui

Aboiteau’s dedicated UI kit: brand assets, semantic design tokens and accessible React components. The settings page and the live `/ui-kit/` gallery consume this same package.

## Use

```tsx
import { Button, Field, FieldLabel, Input } from "@aboiteau/ui"
import "@aboiteau/ui/theme.css"

<Field>
  <FieldLabel htmlFor="repository">Repository URL</FieldLabel>
  <Input id="repository" type="url" />
</Field>
<Button size="touch">Save settings</Button>
```

The host compiles Tailwind v4 and includes this package in its source scan. Aboiteau’s build does this in `web/styles.css`. `data-style="aboiteau"` scopes the theme when embedding alongside other themes. The host serves the assets under `/brand/`; `scripts/build-ui.ts` provides that setup here.

## Non-login secrets

Use `SecretInput` with a labelled field for API keys, authorization codes and vault secrets. It masks the value and asks the browser to disable autocomplete, automatic corrections, capitalization and spell checking. Browser extensions and password managers may override autocomplete. The form owns validation, submission, clearing and storage. Login and reset forms keep their password manager hints.

## Ownership

- `src/components/ui/` contains the complete component set vendored unmodified from CHS UI kit 0.4.0, including React Aria behaviour, the i18n foundation and the optional chart, carousel, drawer and resizer primitives. The registry manifest is `.chs-ui.json`.
- `src/styles/base.css` and `foundation.css` are the shared CHS foundation. Update them from upstream, not by adding Aboiteau-specific rules.
- `src/styles/aboiteau.css` owns Aboiteau’s colours, typography, spacing, control dimensions, borders and slot treatments. Change the theme before changing a primitive.
- `src/components/brand.tsx`, `status.tsx`, `secret-input.tsx` and `src/brand.ts` are Aboiteau compositions. They add brand/display behaviour without replacing control semantics.
- Product layout and API logic stay in `web/`, outside the kit.

There are no behaviour forks in this version. `StatusTone` is exported from the Aboiteau `Status`. The CHS status-badge tone is re-exported as `StatusBadgeTone` to avoid the collision.

## Design the decision

Follow the user's path from entry to a confirmed result or recovery. Identify the choice, the safest useful default and the evidence needed to decide. Show the affected workspace or revision and the consequence beside the action. Reveal detail on demand. Prefer undo where possible. For irreversible changes, name the loss in an `AlertDialog` and give the user a safe way out.

Keep one source of truth on the server for scope, permissions and outcomes. Recheck authority and revision when acting. Expose a stable typed contract so clients can show the same evidence and available actions without rebuilding policy. Distinguish loading, empty, partial, failed and confirmed results. On error, explain what happened, preserve drafts and offer a next step. If a response is lost, check the original request's status before offering a retry.

## Reuse before adding controls

Browse the [component index and usage map](../../docs/design/component-inventory.md), [recommendations by surface](../../docs/design/component-audit.md) and [upstream comparison](../../docs/design/component-upstream.md). After a change to component usage, refresh the index with `node scripts/inventory-ui.mjs --write` from the repository root.

Check [the public exports](src/index.ts), `/ui-kit/` and existing product compositions first. For a missing primitive, check the [upstream CHS registry](https://github.com/chester-hill-solutions/chester-hill-solutions/tree/main/packages/ui-kit) and add supported components through its CLI. Export them from `@aboiteau/ui`. If a reusable pattern is still missing, compose it once in this package. Avoid page-specific copies of the same interaction.

For a unified diff, show the file and compared revisions above the change. Use `<CodeBlock variant="diff" code={patch} />` for the original text, copy feedback and keyboard scrolling. Keep the patch's own hunk coordinates. Label omissions and offer a way to retrieve the complete change when available. Verify long lines on a narrow screen, keyboard focus and recovery when the revision changes.

## Candidates for the CHS UI kit

- Consider a masked secret input alongside `PasswordField` for products accepting provider keys and other non-login secrets. Keep validation and submission in the consuming product. Aboiteau exercises this in Work and Settings.
- The shared save bar could expose its measured height for page scroll padding. Aboiteau currently accounts for wrapping actions and status messages in its own stylesheet. A focused field must stay visible above the bar on narrow screens.

## Brand accents

Colour is an encoding, not a finish. Any surface can opt into a brand accent with `data-accent` and every descendant receives the matching tokens:

```html
<section data-accent="vermilion">…</section>
```

```css
--abo-accent        /* the brand colour, for rules, dots and series */
--abo-accent-strong /* contrast-checked surface for small text */
--abo-accent-ink    /* ink or paper for text on the strong surface */
--abo-accent-soft   /* a tint for quiet backgrounds */
```

Tones: `ultramarine`, `vermilion`, `yellow`, `pink`, `paper`, `ink`. The settings page, onboarding steps, gallery sections and chart series use the same set. Always pair an accent with a written label or number; colour never carries meaning alone. The theme also defines `--chart-1`–`--chart-5` and `--sidebar-*`, so those primitives inherit the palette rather than falling back to black or transparent.

## Visual rules

Use the approved A mark with its wide, uninterrupted diagonal cut. `Logo` uses `currentColor`; keep the two shapes and counter intact. The SVG path source also generates the favicon, so there is one geometry definition.

Ultramarine carries actions and focus. Paper and ink carry reading. Vermilion, yellow and pink are expressive accents; yellow appears as an ink swatch. Keep artwork away from fields and reading. Solid semantic colours and text labels communicate status.

Controls use complete borders, visible focus, and at least 44px targets. Never use a border on only one side: use a full border, surface contrast, spacing or a shadow instead. Status is written out. Forms retain drafts on error. Motion respects reduced-motion preferences.

DM Sans is self-hosted from `@fontsource-variable/dm-sans` under the SIL Open Font License. The build includes its licence. The generated wordmark studies were references; working UI type uses the real font.

## Preview and verify

```sh
bun run dev:ui
# http://127.0.0.1:4173/ui-kit/

bun run typecheck
bun test tests
```

To connect the local settings UI to a running API, start with `ABOITEAU_API_ORIGIN=http://127.0.0.1:8787 bun run dev:ui`. The unconnected preview clearly reports that no API is available; it does not simulate saving.
