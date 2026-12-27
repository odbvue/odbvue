# Table

## Overview

`VOvTable` renders a paged data table with search, filtering, sorting, row actions, table actions, and mobile-friendly item rendering. It delegates fetching to the parent through the `fetch` event and exposes its own `fetch()` helper for imperative reloads.

## Dependencies

- `vue`
- `vuetify`
- `vue-i18n`

## Usage

```vue
<template>
  <v-ov-table :options="options" @fetch="fetch" @action="action" />
</template>

<script setup lang="ts">
import type { OvTableOptions } from '@/components'

const options = ref<OvTableOptions>({
  key: 'name',
  columns: [{ name: 'name' }, { name: 'status' }],
})
</script>
```

## API

### Props

| Prop          | Type             | Default     | Description                                                                           |
| ------------- | ---------------- | ----------- | ------------------------------------------------------------------------------------- |
| `options`     | `OvTableOptions` | required    | Table layout, columns, search, filter, sort, and actions.                             |
| `items`       | `OvTableData[]`  | `[]`        | Optional supplied rows; fetched pages are managed internally.                         |
| `nextCursor`  | `string`         | `undefined` | Optional external continuation override.                                              |
| `loading`     | `boolean`        | `false`     | Optional external loading. Fetch and generated-form submission loading are automatic. |
| `title`       | `string`         | -           | Optional title above the table.                                                       |
| `description` | `string`         | -           | Optional description above the table.                                                 |
| `stateKey`    | `string`         | -           | Optional session preference key; overrides `options.stateKey`.                        |

### Emits

| Event    | Payload                           | Description                                                                              |
| -------- | --------------------------------- | ---------------------------------------------------------------------------------------- |
| `fetch`  | `OvTableFetchRequest`             | Requests a page; call `complete(page)` or `complete(undefined)`.                         |
| `action` | `(name, data, value?, complete?)` | Emitted for table, row, and cell actions. Generated-form submissions provide completion. |

`OvTableFetchRequest` is exported from `@/components` and contains `cursor?`, `limit`,
`search?`, `filter?`, `sort?`, an abort `signal`, and a required
`complete(page?: OvTablePage)` callback. `OvTablePage` is `{ items: OvTableData[], nextCursor?: string }`.
Return the whole page through completion instead of maintaining page state in the parent.

### Action completion

Generated forms own submission loading: fields/actions are disabled and the dialog
cannot be dismissed until the handler calls `complete(result)`. No parent `saving`
ref or `loading` binding is needed for these submissions.

`OvActionResult` and `OvActionComplete` are exported from `@/components`:

```ts
type OvActionResult =
  | { status: 'success'; refetch?: boolean }
  | { status: 'invalid'; errors: OvFormFieldError[] }
  | { status: 'error' }

type OvActionComplete = (result: OvActionResult) => void
```

- `complete({ status: 'success', refetch: true })` closes the dialog and reloads
  the current page from the server. It does not copy the draft into table rows.
- `complete({ status: 'success' })` closes the dialog and copies the submitted
  data into the edited row, if this was a row form.
- `complete({ status: 'invalid', errors })` ends submission, preserves the draft,
  and supplies field errors. Previous field errors clear on the next submission.
- `complete({ status: 'error' })` ends submission and preserves the open draft
  without changing table rows. The handler remains responsible for notifying the user.

Call completion on every outcome. Duplicate callbacks and callbacks after unmount
are ignored; a completed submission cannot affect a later submission.
In development, a form action still pending after 30 seconds logs a warning with
its action name. This is diagnostic only: a slow operation may still complete,
and the form remains busy until its handler calls completion.
Ordinary actions without a generated form do not enter submission loading or
require completion. They can optionally complete with
`{ status: 'success', refetch: true }` to request a reload.

```ts
const result = await ui.action('settings.save', () => saveSetting(submission))
if (!result.ok) return complete({ status: 'error' })
complete({ status: 'success', refetch: true })
ui.success('settings.saved')
```

### Exposed

| Method         | Type                                                         | Description                                                    |
| -------------- | ------------------------------------------------------------ | -------------------------------------------------------------- |
| `fetch()`      | `(action?: 'first' \| 'next' \| 'prev') => Promise<boolean>` | Resolves true only when the requested page succeeds.           |
| `resetState()` | `() => Promise<boolean>`                                     | Restores configured query defaults and fetches the first page. |

### Slots

| Slot          | Scope      | Description                                  |
| ------------- | ---------- | -------------------------------------------- |
| `title`       | -          | Replaces the title block.                    |
| `description` | -          | Replaces the description block.              |
| `expand`      | `{ item }` | Adds an expandable detail row for each item. |

### Table Options

`options` is an `OvTableOptions` object with these main parts:

- `key`: row identity field.
- `stateKey`: optional stable, unique `sessionStorage` key, e.g. `'admin.audit'`.
- `columns`: array of `{ name, key, label, format, actions, actionFormat, maxLength, align }`.
  Each column has a unique `name`; optional `key` selects the row field to display and
  defaults to `name`. This allows multiple columns to display or format the same field.
- `expand`: optional `OvViewOptions` for expandable row details. Item labels are display text,
  so translate them before passing the options. The `expand` slot overrides this view.
- `search`: optional search label, placeholder, and default value.
- `filter`: optional `OvFormOptions` used for the filter dialog. Set `filterUtc: true`
  on individual `datetime` fields to keep local times in the form and chips but
  send UTC ISO strings in `fetch`. Empty values are omitted.
- `sort`: optional sort descriptors with `name`, `label`, and `value`.
- `actions`: table-level actions, including grouped actions.
- `itemsPerPage` / `mobileItemsPerPage`: pagination sizes.
- `canRefresh`: enables the refresh button.
- `alwaysMobile`: forces mobile layout.

### Notes

- Persistence is opt-in via `options.stateKey` (or the `state-key` prop).
  Search text, applied filter values, ordered sort descriptors, and desktop/mobile
  page sizes are saved automatically in `sessionStorage`, surviving navigation
  and reloads in the same browser tab. Empty search and cleared defaults are retained.
- Selected autocomplete titles are also retained for filter chips and reopened
  filter dialogs. Only selected entries are saved, not the picker search results;
  fetch requests continue to use their underlying values.
- Restoration happens before the first fetch, which always requests fresh data
  without a cursor. Rows, cursor history, selection, loading, and errors are never
  persisted. Invalid/outdated state or unavailable storage is logged as a warning;
  the table remains usable with its configured defaults.
- Persistence adds no extra buttons. The exposed `resetState()` method restores
  configured search, filters, sorting, and page sizes, saves those defaults, and
  fetches the first page.
- Use unique keys for distinct tables and per-record tables; avoid storing sensitive
  filter values. Temporary selection dialogs should normally omit `stateKey`.
- Apply commits filter values and requests the first page. Clearing a field or
  removing its chip removes that filter from the next request.
- For date ranges, use the `date` rule on each field and the `date-on-or-after`
  rule on the end field, with `params` set to the start field's name. Validation
  errors appear under the relevant input, and invalid submissions do not fetch.
- On mobile, the table switches to a stacked layout and uses `mobileItemsPerPage` when provided.
- Column and action formatting use `OvFieldFormat` and `OvActionFormat` under the hood.
- Use `format.prependIcon` to show an icon alongside an action's text; `format.icon`
  creates an icon-only action.
- Row and footer actions use Vuetify's default button size; icon-only controls use
  comfortable density so their height matches text actions, with smaller glyphs to
  match labeled action icons. Explicit action formatting and table-level button
  defaults can override button size and density.
- Use an action's `key` to select the row field tested by `format` rules, with a final `{ hidden: true }` fallback to hide nonmatching actions. Use `form` to open an editor initialized from the row. For write-only fields, use a separate field name and call `complete({ status: 'success', refetch: true })` after saving to reload from the server instead of copying submitted values into the table.
- Row expansion appears when `options.expand` or the `expand` slot is provided.
- Expanded view actions use the table's `action` event. For form actions, the third
  argument is the submitted data; otherwise it is the row. Complete form actions as
  usual; `{ status: 'success', refetch: true }` refreshes the table.
- Enable remote sorting only when the fetch handler and endpoint implement the requested ordering.
  name: 'add',
  format: { icon: '$mdiPlus', text: 'Add' },
    form: {
      fields: [
        { type: 'text', name: 'name', label: 'Name' }
      ],
      actions: [{ name: 'add' }, { name: 'cancel' }],
      actionSubmit: 'add',
      actionCancel: 'cancel'
    }
  },
  {
    name: 'export',
    format: { icon: '$mdiDownload', text: 'Export' }
  },
  {
  name: 'bulk-status',
  format: { icon: '$mdiListStatus', text: 'Change Status' },
  form: {
  fields: [
  {
  type: 'select',
  name: 'status',
  label: 'New Status',
  items: ['active', 'blocked'],
  required: true
  }
  ],
  actions: [{ name: 'bulk-status' }, { name: 'cancel' }],
  actionSubmit: 'bulk-status',
  actionCancel: 'cancel'
  }
  }
  ]

````

### Pagination

Tables are paginated with configurable items per page:

```typescript
{
  itemsPerPage: 10     // Items to display per page
}
````

Navigation buttons appear in the table footer:

- **Previous** - Disabled on the first page or while loading
- **Next** - Disabled without a server continuation cursor or while loading
- **Refresh** - Appears when `canRefresh: true`

Existing rows remain mounted during fetches behind a contained table overlay.
An open action dialog owns the save overlay: fields/actions are disabled and the
background table has no additional overlay. Successful action completion explicitly
starts a requested refetch independently of external loading or Vue render timing.
A pending pre-mutation fetch is superseded so it cannot publish stale rows afterward.
A failed refetch retains the last successful page; it does not reopen the saved form
or turn the successful mutation into a failed save.

The fetch handler must call the supplied completion callback exactly once.
Make the HTTP request inside `ui.action()` and return its page, then call
`complete(result.ok ? result.data : undefined)`. Vue event emission does not await
the handler's promise. `complete(page)` publishes rows and continuation together;
`complete(undefined)` leaves the last successful page unchanged.
Forward `signal` to HTTP and check `signal.aborted` before notifications.
Search is trimmed, with blank search represented as `undefined`.
Invalid page sizes, oversized pages, blank or repeated continuation tokens, and
continuation on an empty page are logged as errors and cannot commit navigation.

Cursor history changes only after success. Keep the last successful rows and
continuation on failure so Next/Previous can retry the same request. Navigation
and refresh are blocked while fetching; a first-page request (search, filter,
sort or responsive page-size change) can supersede a pending request. The table
aborts pending signals and settles navigation on supersession and unmount.
Late and duplicate completions are ignored. The table stays independent of
HTTP endpoints and UI notifications.
Changed query parameters reset pagination, including retries after a failed
search, rather than reusing a cursor from the previous query.

### Data Format

Table data is an array of objects where object keys match column `name` properties:

```typescript
type OvTableData = Record<string, unknown>

const data: OvTableData[] = [
  {
    name: 'John Doe',
    email: 'john@example.com',
    phone: '+1-555-0123',
    status: 'active',
  },
  {
    name: 'Jane Smith',
    email: 'jane@example.com',
    phone: '+1-555-0456',
    status: 'inactive',
  },
]
```

### Responsive Behavior

**Desktop Layout:**

- Standard HTML table display
- All columns visible horizontally (scrollable)
- Header row with column titles
- Search, filter, sort controls in secondary header rows

**Mobile Layout (automatic):**

- Card-style display (one row per item)
- Column name as left column, value as right column
- Stacked layout for easier viewing on small screens
- All features (search, filter, sort) remain accessible

### Cell Value Truncation

Long cell values can be truncated with a detail view button:

```typescript
{
  name: 'description',
  maxLength: 100    // Show max 100 chars, add detail button
}
```

When user clicks the "..." detail button, a modal opens showing the full value in a textarea.

Special handling:

- `maxLength: 0` - Always show detail button with full content
- `maxLength` not set - Use table-level `maxLength` (default: 32767, i.e., no truncation)

### Format Rules

Cells can apply conditional formatting using validation rules (see [Form documentation](./form.md#validation-rules) for available rule types):

```typescript
format: [
  {
    rules: { type: 'greater-than', params: 100 },
    color: 'success',
    text: 'High',
  },
  {
    rules: { type: 'less-than', params: 10 },
    color: 'error',
    text: 'Low',
  },
  { color: 'warning' }, // Default fallback
]
```

### Action Handling

**Row Actions:**
Events with actionName, full data array, and the specific row data.

```typescript
@action="(name, data, row) => {
  if (name === 'edit') {
    // Edit row - form data submitted in event
  } else if (name === 'delete') {
    // Delete row
  }
}"
```

**Table Actions:**
Events with actionName, full data array, and form submission data.

```typescript
@action="(name, data, formData) => {
  if (name === 'add') {
    // Add new row - formData contains new row data
  } else if (name === 'bulk-status') {
    // Bulk operation - formData contains operation parameters
  }
}"
```

**Action Key:**
Use the `key` property to extract a specific field value for the action:

```typescript
{
  name: 'delete',
  key: 'id',              // Pass item.id instead of entire item
  format: { icon: '$mdiDelete' }
}
```

## Styling

The table uses Vuetify defaults provider for consistent styling.

## Fetch Event Details

The `fetch` event provides all necessary parameters for server-side data handling:

| Parameter | Type            | Example                                                     |
| --------- | --------------- | ----------------------------------------------------------- |
| `data`    | `OvTableData[]` | Current page data                                           |
| `offset`  | `number`        | `0` for first page, `10` for second (with itemsPerPage: 10) |
| `limit`   | `number`        | `11` (itemsPerPage + 1 to detect more pages)                |
| `search`  | `string`        | `"search term"` or `""`                                     |
| `filter`  | `OvFilterValue` | `{ status: ['active', 'blocked'], phone: ['5551234'] }`     |
| `sort`    | `string`        | `"name,status-desc"` or `""`                                |

### Filter Object Format

Filters are passed as an object where each key is a field name and the value is always an array of strings:

```typescript
type OvFilterValue = Record<string, string[]>

// Examples:
{ status: ['active'] }
{ status: ['active', 'blocked'], phone: ['5551234'] }
{ email: ['user@example.com'] }
```

**Note:** Filter values are always arrays, even when filtering by a single value. This provides consistent handling across the API.

### Sort String Format

Sort order respected with optional `-` prefix for descending:

```
name,status            // name asc, then status asc
name,-status           // name asc, then status desc
-name,status,-id       // Combined ascending and descending
```

## Notes

- Column widths are automatically calculated; use CSS classes for custom sizing
- Search is case-insensitive full-text search across all columns
- Filter values are case-insensitive partial matches by default
- Sort preserves the order of columns in the sort array (first sort is primary)
- Mobile layout automatically activates below Vuetify's `md` breakpoint
- Actions on cells show in the cell content area; table actions appear in footer
- Detail view modal appears for truncated cells and opens readonly textarea
- Filter state persists until cleared; sort state is shown as chips
- Refresh button only appears when `canRefresh: true` and data is loaded
- All labels, placeholders, and action text respect the `t` translation function
- A contained loading overlay and inert table controls prevent interaction during fetches
- The `fetch` method can be called manually via template ref to refresh data

## Composables

### useTableFetch

Encapsulates server-side data fetching for tables with search, filtering, and sorting.

```typescript
const {
  loading,
  data,
  fetch: fetchSettings,
} = useTableFetch({
  endpoint: 'adm/settings/',
  responseKey: 'settings',
})
```

**Options:**

- `endpoint` (string, required): API endpoint for fetching data
- `responseKey` (string, required): Key in response containing data array
- `filter` (OvFilterValue, optional): Pre-applied filters
- `search` (string, optional): Pre-applied search term

**Returns:** `{ loading, data, fetch }`

### Simple mutations

For a simple update, call HTTP directly and use `ui.action` for loading and error feedback:

```typescript
const http = useHttp()
const ui = useUi()

async function updateSetting(id: string, value: string) {
  await ui.action('settings.update', async () => {
    await http.putOrThrow(`/settings/${encodeURIComponent(id)}`, { value })
    ui.success('settings.updated')
  })
}
```

`putOrThrow` throws on HTTP failure; `ui.action` reports the error and releases loading.
Use `ui.loading.run` instead if the caller needs the error to propagate.
