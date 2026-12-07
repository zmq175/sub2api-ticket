# Design

The ticket center is shown inside sub2api's custom-page frame most of the time, so it is designed
as **one more page of sub2api**: same primary color, radii, cards, tables and dark palette. Read
[PRODUCT.md](PRODUCT.md) for who uses it and why.

## Tokens (`src/styles.css`)

| Token                              | Value                          | Use                                                                                     |
| ---------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------- |
| `primary`                          | `var(--brand, #14b8a6)`        | Buttons, active tab, focus. `--brand` is the operator's theme color (General settings). |
| `primary-hover`                    | primary mixed 15% toward black | Gradient end of `.btn-primary`.                                                         |
| `primary-ink` / `primary-ink-dark` | primary darkened / lightened   | Primary-colored **text** on white / slate, readable for any brand color.                |
| `primary-soft`                     | primary at 9% on white         | Active side-list item, soft badges.                                                     |
| `dark-50…950`                      | Tailwind slate                 | Dark mode surfaces and muted text (sub2api's `dark-*`).                                 |
| `shadow-card`                      | sub2api's card shadow          | `.card`.                                                                                |

Font: the system stack with PingFang SC / Microsoft YaHei, as sub2api uses. No web fonts.

## Components (`src/styles.css`, `src/components`)

- `.card`: rounded-2xl, gray-100 border, card shadow. Never nest cards.
- `.btn-primary` (gradient, one per view), `.btn-secondary` (white, bordered; `.btn-ghost` is an
  alias), `.btn-quiet` (text button: back links), `.btn-danger` (destructive confirmations only),
  `.btn-sm`.
- `.input`, `.label`, `.hint`, `.error-text`.
- `.page-header` / `.page-title` / `.page-description`, or `<PageHeader>`, which also handles the
  host button (below).
- `.badge` (rounded-full) with `StatusBadge` and `PriorityBadge`. `StatusBadge requester` shows
  "waiting on user" as **Your reply needed**.
- `.data-table` for staff tables; users get a two-line list (`TicketTable` without `agent`).
- `<Icon>`: one stroke icon set (24 grid, 1.75 stroke). No emoji or unicode glyphs as icons.

## Shell (`src/App.vue`)

- **Users** have no navigation: their tickets are the whole app.
- **Staff** get one row of underline tabs: My tickets, Queue, Canned replies, Statistics, Settings.
- **Settings** (admins) is a grouped side list: Personal, Settings, Email, Data, Reports. Below
  `md` it becomes a `<select>`.
- **Outside sub2api** (email links, new tab) a slim bar with logo and site name sits on top.

## Embedded rules

- `html.embedded` makes the body transparent so sub2api's frame background shows through.
- sub2api floats an "open in new tab" button over the frame's top-right corner. The first row must
  stay clear of it: `.fab-safe` on the tab row, or `<PageHeader>` when there are no tabs (whole row
  on wide screens, title line only on narrow ones).
- Width comes from the host: no `max-w` container when embedded, `px-4 sm:px-6` gutters.
- Everything works at 390px wide; long tab rows and filters scroll horizontally.
