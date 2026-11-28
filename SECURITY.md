# Security Policy

HTML Writer is designed to open untrusted or complex HTML documents safely on your desktop without executing page scripts or giving document content access to your system.

## Security Architecture

- **Process & session isolation:** Both the application shell and the document view run with Electron `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, and `webSecurity: true`. The document view runs in a separate, cache-disabled Electron session.
- **No active page content:** Page scripts, inline event handlers, forms, frames, webviews, popups, navigations, and browser permissions are blocked by Content Security Policy (`script-src 'none'`, `form-action 'none'`, `frame-src 'none'`, `sandbox allow-same-origin`) and Electron session handlers.
- **Root-confined local assets:** Documents and local assets are served through a custom `html-writer://` protocol that validates percent-encoding, blocks traversal (`..`), blocks `.html-writer-backups`, resolves canonical real paths (`fs.realpath`), and rejects symlinks escaping the active workspace root.
- **Credential-free remote passive assets:** Remote `https:` images, stylesheets, fonts, and media are stripped of cookies, auth headers, `Origin`, and `Referer` on request, and `Set-Cookie` headers are stripped from responses.
- **Hardened Electron binary:** Packaged builds enable Electron Fuses (`RunAsNode: false`, `EnableNodeOptionsEnvironmentVariable: false`, `EnableNodeCliInspectArguments: false`, `EnableEmbeddedAsarIntegrityValidation: true`, `OnlyLoadAppFromAsar: true`, `GrantFileProtocolExtraPrivileges: false`).
- **Source-safe patching:** Edits are sanitized and applied strictly to verified byte/character ranges in the original HTML file, with revision conflict checks, atomic writes, and automatic pre-save backups.

## Reporting a Vulnerability

If you discover a security issue (such as a sandbox escape, XSS in the application shell, path traversal, or symlink bypass), please **do not** open a public issue with exploit details.

Instead, report it privately using **GitHub Security Advisories**:

- Open a private vulnerability report at `https://github.com/sicxz/html-writer/security/advisories/new`

Please include:
- Steps to reproduce (and a minimal sample HTML/CSS/Markdown fixture if applicable)
- Your OS, architecture, and HTML Writer version
- Expected vs. actual behavior

We will acknowledge reports as quickly as possible and coordinate a fix before public disclosure.
