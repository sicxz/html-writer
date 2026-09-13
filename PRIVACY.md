# Privacy

Effective September 12, 2026.

HTML Writer is a local-first desktop application. It has no user account,
telemetry, cloud sync, or automatic-update service. The project does not run a
server that receives your documents.

## Data stored on your computer

HTML Writer reads files and folders you select. It writes edited documents,
exports, converted assets, and PDFs only when you choose a destination or
confirm a save. Before replacing an existing document, it keeps up to ten
pre-save copies in a `.html-writer-backups` directory beside that document.

The app also stores the following in Electron's per-user application-data
directory on your computer:

- recent file and workspace paths in `preferences.json`; and
- custom template packs under `templates/`.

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
Writer's application-data directory after quitting the app. HTML Writer does
not currently provide an in-app clear-all-data command.

On Windows, uninstalling the Setup build may leave Squirrel's small
`%LOCALAPPDATA%\HTMLWriter` directory containing `Update.exe` and a `.dead`
tombstone. After HTML Writer and its installer have exited, you can remove that
directory with your normal filesystem tools if it remains.

Privacy-sensitive bugs should be reported privately using
[SECURITY.md](SECURITY.md). Update this document whenever storage, networking,
telemetry, update behavior, or external services change.
