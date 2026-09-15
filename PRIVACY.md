# Privacy

Effective September 12, 2026.

HTML Writer is a local-first desktop application. It has no user account,
telemetry, cloud sync, or automatic-update service. The project does not run a
server that receives your documents.

## Data stored on your computer

HTML Writer reads files and folders you select. It writes edited documents,
exports, converted assets, and PDFs only when you choose a destination or
confirm a save. Before replacing an existing document, it keeps up to ten
pre-save copies under
`<workspace>/.html-writer-backups/<relative-document-path>/`. For a direct-file
workspace, the selected file's parent directory is the workspace.

The app intentionally stores the following in Electron's per-user
application-data directory on your computer:

- recent file and workspace paths in `preferences.json`; and
- custom template packs under `templates/`.

Electron and Chromium can also create ordinary local runtime/profile state in
that directory, including preference and local-state files, caches, networking
state, and browser-storage databases. Some of those files may be empty or may
contain only runtime bookkeeping. HTML Writer does not use them for an account,
telemetry, advertising, or cloud synchronization. Its untrusted-document
session is non-persistent and has its request cache disabled, but the desktop
runtime can still maintain unrelated shell and GPU cache files on the computer.

These files stay local as far as HTML Writer is concerned. If you select a
folder managed by iCloud, OneDrive, Dropbox, another sync service, backup
software, or your employer, that separate service may copy the files under its
own terms.

## Remote assets

An opened document or template can reference passive HTTPS images,
stylesheets, fonts, audio, or video. Loading that content makes a direct request
from your computer to the named remote host. The host can observe the requested
URL, your IP address, a user-agent string, timing, and ordinary network
metadata, and its own privacy policy applies.

HTML Writer permits only credential-free HTTPS `GET` requests for those passive
resource types. Before sending a request, it removes `Cookie`, `Authorization`,
`Proxy-Authorization`, `Origin`, and `Referer` headers. It removes `Set-Cookie`
and `Set-Cookie2` from responses and disables the document session cache.
Scripts, frames, forms, workers, navigation, and active connection requests are
blocked. These controls reduce disclosure, but they cannot hide your IP address
or the URL the document asked to load.

To avoid all asset requests, disconnect from the network before opening the
document or remove its remote references in another trusted tool. HTML Writer
does not currently offer a per-document offline toggle.

## Removing local data

You control the documents, exports, asset folders, and `.html-writer-backups`
directories in your filesystem and can delete them with your operating-system
tools. Recent paths and custom templates can be removed by deleting HTML
Writer's application-data directory after quitting the app:

- macOS: `~/Library/Application Support/HTML Writer/`
- Windows: `%APPDATA%\HTML Writer\`

Deleting that directory clears HTML Writer's preferences, installed custom
templates, and Electron/Chromium runtime profile state; it does not delete
documents, exports, or sibling backup folders. HTML Writer does not currently
provide an in-app clear-all-data command.

Privacy-sensitive bugs should be reported privately using
[SECURITY.md](SECURITY.md). Update this document whenever storage, networking,
telemetry, update behavior, or external services change.
