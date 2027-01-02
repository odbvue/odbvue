# Preview

`v-ov-preview` displays a Blob in a sandboxed iframe or renders plain text in a
dialog. Fetch and authorize content in the caller, and pass a localized title.

```vue
<v-ov-preview v-model="open" :title="title" :loading="loading" :blob="blob" :text="text" />
```

`modelValue` controls visibility. `loading` shows a progress indicator; `blob`
takes precedence over `text`. The component creates and revokes its object URL
when the Blob changes, the dialog closes, or the component unmounts. Only pass
Blob types that the browser can safely display in a sandboxed iframe.
