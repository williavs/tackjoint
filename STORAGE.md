# Storage

Recorded choices for the configurable in-browser JSON storage system:

1. **Local-first with optional write-through sync targets (no backend required on GitHub Pages):**
   - Browser storage (`localStorage` + IndexedDB for firmware binaries and directory handles) stays the fast synchronous store so editing never waits on I/O and the static GitHub Pages build works with zero setup.
   - Users can switch storage mode in **Storage & JSON** (reachable from **Your boards** on the start screen and the **Menu** button inside any board) between:
     - **Browser only** (with one-click **Save all boards (.json)** and **Restore backup (.json)**),
     - **Local folder** (File System Access API `showDirectoryPicker`: writes each board as `<slug>--<id>.perfboard.json` directly to a chosen local/Syncthing/git folder on every change, and imports external CLI/git edits via **Sync folder**),
     - **JSON server** (user-configurable REST base URL `GET/PUT/DELETE <url>/<id>.perfboard.json` + `<url>/index.json` with optional access key; HTTPS enforced for public hosts, HTTP permitted on `localhost` or a private network).

2. **Self-contained workspace bundle (`format: "perfboard-workspace", v: 1`):**
   - Exports all stored projects (with embedded base64 firmware via `exportProject`) plus saved Build step progress in one pretty-printed JSON file.
   - Accepted by both **Restore backup** and the existing **Open a file** button; merges by project `id` using `updated` timestamps so newer local work is never silently overwritten by an older backup.

3. **Validated live JSON inspector/editor with Undo integration & secret isolation:**
   - When a board project is open, **Storage & JSON** shows its live `.perfboard.json` with **Copy JSON**, **Format**, and **Apply JSON**.
   - Edits run through `validateProject()` before touching state and commit as a single Undo step (`Ctrl+Z` restores the prior board).
   - Storage configuration (including any server Bearer token) lives under `perfboard3d:storage-config` and is excluded from all exported board and workspace JSON files.
